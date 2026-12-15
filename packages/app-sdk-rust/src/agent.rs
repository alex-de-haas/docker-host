use crate::{
    checked, endpoint, field, invalid_response, read_json, Client, Error, Result, MAX_JSON, TIMEOUT,
};
use reqwest::{header, Method, Response, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(super) fn reference(p: &Value) -> Result<Value> {
    let mut result = json!({
        "appId":field(p,"appId")?,
        "installationId":field(p,"installationId")?,
        "key":field(p,"key")?
    });
    if !p["implementationId"].is_null() {
        result["implementationId"] = field(p, "implementationId")?.into();
    }
    Ok(result)
}

fn segment(id: &str) -> Result<&str> {
    if !(1..=256).contains(&id.len())
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
    {
        return Err(Error::http(400, "invalid_id"));
    }
    Ok(id)
}

fn is_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

const OUTPUT_MAX_BYTES: usize = 32 * 1024 * 1024;

fn output_path(run_id: &str, output_id: &str, sha256: &str) -> Result<String> {
    if !is_uuid(run_id)
        || !is_uuid(output_id)
        || output_id.bytes().any(|b| b.is_ascii_uppercase())
        || sha256.len() != 64
        || !sha256
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(Error::http(400, "invalid_output"));
    }
    Ok(format!("/runs/{run_id}/outputs/{output_id}"))
}

// A receipt uses the Agent v2 sequence format, which includes zero.
fn is_sequence(value: &str) -> bool {
    (1..=40).contains(&value.len())
        && (value == "0" || !value.starts_with('0'))
        && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn query(key: &str, cursor: Option<&str>) -> Result<String> {
    let Some(value) = cursor else {
        return Ok(String::new());
    };
    if value.is_empty() || value.len() > 2048 {
        return Err(Error::http(400, "invalid_cursor"));
    }
    let mut url = Url::parse("http://localhost").expect("fixed URL");
    url.query_pairs_mut().append_pair(key, value);
    Ok(format!("?{}", url.query().unwrap_or_default()))
}

/// One actor and one exact provider installation. Do not share across users.
#[derive(Clone)]
pub struct Agent {
    client: Client,
    grant: Arc<str>,
    provider: Value,
}

impl Agent {
    pub(super) fn new(client: Client, grant: &str, provider: &Value) -> Result<Self> {
        if grant.trim().is_empty() {
            return Err(Error::http(401, "actor_required"));
        }
        let provider =
            reference(provider).map_err(|_| Error::http(400, "provider_selection_required"))?;
        Ok(Self {
            client,
            grant: grant.into(),
            provider,
        })
    }

    fn binding(&self, auth: &Value) -> Result<Url> {
        if reference(&auth["provider"])? != self.provider {
            return Err(Error::http(409, "provider_changed"));
        }
        let expires = OffsetDateTime::parse(field(auth, "expiresAt")?, &Rfc3339)
            .map_err(|_| invalid_response())?;
        if expires <= OffsetDateTime::now_utc() {
            return Err(Error::new("authorization_expired"));
        }
        let mut base = endpoint(field(auth, "baseUrl")?)?;
        if self.client.docker
            && matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        {
            base.set_host(Some("host.docker.internal"))
                .map_err(|_| invalid_response())?;
        }
        Ok(base)
    }

    // Hash precisely the bytes sent to the provider. Only the digest and authority metadata
    // are sent to Core. An expired operation token may be refreshed once for the same bytes.
    async fn request(
        &self,
        op: &str,
        method: Method,
        path: String,
        mut metadata: Value,
        body: Option<&Value>,
    ) -> Result<Response> {
        let bytes = body
            .map(serde_json::to_vec)
            .transpose()
            .map_err(|_| Error::http(400, "invalid_input"))?
            .unwrap_or_default();
        if bytes.len() > MAX_JSON {
            return Err(Error::http(413, "payload_budget"));
        }
        metadata["provider"] = self.provider.clone();
        metadata["operation"] = op.into();
        metadata["method"] = method.as_str().into();
        metadata["path"] = path.as_str().into();
        metadata["bodyHash"] = format!("{:x}", Sha256::digest(&bytes)).into();
        let stream = op == "runs.events";
        for attempt in 0..=1 {
            let auth = self
                .client
                .core(
                    "agent/authorize",
                    crate::Scope::User(&self.grant),
                    Some(metadata.clone()),
                )
                .await?;
            let base = self.binding(&auth)?;
            let url = format!("{}{}", base.as_str().trim_end_matches('/'), path);
            let mut request = self
                .client
                .http
                .request(method.clone(), url)
                .bearer_auth(field(&auth, "token")?)
                .header(header::CACHE_CONTROL, "no-store")
                .header(
                    header::ACCEPT,
                    match op {
                        "runs.events" => "text/event-stream",
                        "runs.outputs.read" => "application/octet-stream",
                        _ => "application/json",
                    },
                );
            if !auth["admissionRef"].is_null() {
                request = request.header("X-Hosty-Agent-Admission", field(&auth, "admissionRef")?);
            }
            if body.is_some() {
                request = request
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(bytes.clone());
            }
            if !stream {
                request = request.timeout(TIMEOUT);
            }
            let response = request.send().await?;
            if attempt == 0 && response.status() == 401 {
                continue;
            }
            return checked(response).await;
        }
        unreachable!("second attempt always returns")
    }

    async fn json(
        &self,
        op: &str,
        method: Method,
        path: String,
        metadata: Value,
        body: Option<&Value>,
    ) -> Result<Value> {
        let control_id = match op {
            "runs.cancel" | "runs.control" | "runs.respond" => Some(
                body.and_then(|input| input["requestId"].as_str())
                    .filter(|id| is_uuid(id))
                    .ok_or_else(|| Error::http(400, "invalid_input"))?,
            ),
            _ => None,
        };
        let response = self
            .request(op, method, path, metadata.clone(), body)
            .await?;
        let data = read_json(response).await?;
        if let Some(request_id) = control_id {
            self.check_ref(&data["run"], &metadata["runId"])?;
            if field(&data, "requestId")? != request_id
                || !is_sequence(field(&data, "revision")?)
                || !matches!(
                    field(&data, "state")?,
                    "accepted" | "applied" | "rejected" | "superseded" | "unknown"
                )
            {
                return Err(invalid_response());
            }
        }
        match op {
            "sessions.create" | "sessions.read" => {
                self.check_ref(&data["ref"], &metadata["sessionId"])?
            }
            "runs.start" | "runs.read" => {
                self.check_ref(&data["ref"], &metadata["runId"])?;
                if op == "runs.start" && data["sessionId"] != metadata["sessionId"] {
                    return Err(invalid_response());
                }
            }
            "capabilities" if data["version"] != 2 => return Err(invalid_response()),
            "connections.list" if !data["connections"].is_array() => return Err(invalid_response()),
            "connections.models" if !data["models"].is_array() => return Err(invalid_response()),
            _ => {}
        }
        Ok(data)
    }

    fn check_ref(&self, r: &Value, id: &Value) -> Result<()> {
        if r["id"] != *id || reference(&r["provider"])? != self.provider {
            return Err(invalid_response());
        }
        Ok(())
    }

    pub async fn capabilities(&self) -> Result<Value> {
        self.json(
            "capabilities",
            Method::GET,
            "/capabilities".into(),
            json!({}),
            None,
        )
        .await
    }

    pub async fn connections(&self, cursor: Option<&str>) -> Result<Value> {
        self.json(
            "connections.list",
            Method::GET,
            format!("/connections{}", query("cursor", cursor)?),
            json!({}),
            None,
        )
        .await
    }

    pub async fn models(&self, connection_id: &str) -> Result<Value> {
        self.json(
            "connections.models",
            Method::GET,
            format!("/connections/{}/models", segment(connection_id)?),
            json!({}),
            None,
        )
        .await
    }

    pub async fn create_session(&self, session_id: &str, body: &Value) -> Result<Value> {
        self.json(
            "sessions.create",
            Method::PUT,
            format!("/sessions/{}", segment(session_id)?),
            json!({"sessionId":session_id}),
            Some(body),
        )
        .await
    }

    pub async fn session(&self, session_id: &str) -> Result<Value> {
        self.json(
            "sessions.read",
            Method::GET,
            format!("/sessions/{}", segment(session_id)?),
            json!({"sessionId":session_id}),
            None,
        )
        .await
    }

    /// Use a fresh run UUID on each turn. The body specifies continuation "start" or "resume".
    pub async fn start_run(&self, session_id: &str, run_id: &str, body: &Value) -> Result<Value> {
        let mut metadata = json!({"sessionId":session_id,"runId":run_id,
            "ceiling":{"configurationRevision":body["configurationRevision"]}});
        for key in ["mcp", "resources"] {
            if let Some(value) = body.get(key) {
                metadata["ceiling"][key] = value.clone();
            }
        }
        if let Some(resources) = body.get("resources") {
            metadata["resources"] = resources.clone();
        }
        self.json(
            "runs.start",
            Method::PUT,
            format!(
                "/sessions/{}/runs/{}",
                segment(session_id)?,
                segment(run_id)?
            ),
            metadata,
            Some(body),
        )
        .await
    }

    pub async fn run(&self, run_id: &str) -> Result<Value> {
        self.json(
            "runs.read",
            Method::GET,
            format!("/runs/{}", segment(run_id)?),
            json!({"runId":run_id}),
            None,
        )
        .await
    }

    /// Fetch one ready output using its snapshot metadata. No acknowledgement is sent.
    pub async fn output(
        &self,
        run_id: &str,
        output_id: &str,
        size_bytes: usize,
        sha256: &str,
    ) -> Result<Vec<u8>> {
        if size_bytes > OUTPUT_MAX_BYTES {
            return Err(Error::http(413, "payload_budget"));
        }
        let mut response = self
            .request(
                "runs.outputs.read",
                Method::GET,
                output_path(run_id, output_id, sha256)?,
                json!({"runId":run_id}),
                None,
            )
            .await?;
        let mime = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .unwrap_or_default();
        if response.status() != 200
            || !mime.trim().eq_ignore_ascii_case("application/octet-stream")
            || response
                .content_length()
                .is_some_and(|n| n != size_bytes as u64)
        {
            return Err(invalid_response());
        }
        let mut bytes = Vec::with_capacity(size_bytes);
        while let Some(chunk) = response.chunk().await? {
            if chunk.len() > size_bytes - bytes.len() {
                return Err(invalid_response());
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.len() != size_bytes || format!("{:x}", Sha256::digest(&bytes)) != sha256 {
            return Err(invalid_response());
        }
        Ok(bytes)
    }

    /// Release the temporary provider copy only after committing the verified bytes locally.
    pub async fn ack_output(&self, run_id: &str, output_id: &str, sha256: &str) -> Result<()> {
        let path = output_path(run_id, output_id, sha256)?;
        let receipt = self
            .json(
                "runs.outputs.ack",
                Method::PUT,
                format!("{path}/ack"),
                json!({"runId":run_id}),
                Some(&json!({"sha256":sha256})),
            )
            .await?;
        if receipt["acknowledged"] != true {
            return Err(invalid_response());
        }
        Ok(())
    }

    pub async fn cancel(&self, run_id: &str, body: &Value) -> Result<Value> {
        let mut metadata = json!({"runId":run_id});
        if let Some(session) = body.pointer("/fenceIfNotAdmitted/sessionId") {
            metadata["sessionId"] = session.clone();
        }
        self.json(
            "runs.cancel",
            Method::PUT,
            format!("/runs/{}/stop", segment(run_id)?),
            metadata,
            Some(body),
        )
        .await
    }

    pub async fn respond(&self, run_id: &str, body: &Value) -> Result<Value> {
        self.json(
            "runs.respond",
            Method::POST,
            format!("/runs/{}/responses", segment(run_id)?),
            json!({"runId":run_id}),
            Some(body),
        )
        .await
    }

    pub async fn control(&self, run_id: &str, body: &Value) -> Result<Value> {
        self.json(
            "runs.control",
            Method::POST,
            format!("/runs/{}/controls", segment(run_id)?),
            json!({"runId":run_id}),
            Some(body),
        )
        .await
    }

    /// Raw SSE. The consumer handles bounded frame parsing, checkpointing and gap recovery.
    pub async fn events(&self, run_id: &str, cursor: Option<&str>) -> Result<Response> {
        let response = self
            .request(
                "runs.events",
                Method::GET,
                format!(
                    "/runs/{}/events{}",
                    segment(run_id)?,
                    query("after", cursor)?
                ),
                json!({"runId":run_id}),
                None,
            )
            .await?;
        if !response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("text/event-stream"))
        {
            return Err(invalid_response());
        }
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_docker_rewrites_provider_loopback_hosts() {
        let provider = json!({"appId":"vendor","installationId":"installed","key":"agent"});
        let mut binding = json!({"provider":provider,"expiresAt":"2099-01-01T00:00:00Z"});
        let mut client = Client::new("http://core.test", "consumer", "service").unwrap();
        let local = client.agent("grant", &provider).unwrap();
        client.docker = true;
        let docker = client.agent("grant", &provider).unwrap();
        for host in ["localhost", "127.0.0.1", "[::1]", "vendor.test"] {
            let url = format!("http://{host}:4567/v2");
            binding["baseUrl"] = url.clone().into();
            assert_eq!(local.binding(&binding).unwrap().as_str(), url);
            assert_eq!(
                docker.binding(&binding).unwrap().as_str(),
                if host == "vendor.test" {
                    &url
                } else {
                    "http://host.docker.internal:4567/v2"
                }
            );
        }
    }
}
