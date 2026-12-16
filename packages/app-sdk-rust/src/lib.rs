#![doc = include_str!("../README.md")]

mod agent;

pub use agent::Agent;
use reqwest::{header, redirect, Response, Url};
use serde_json::{json, Value};
use std::{env, fmt, sync::Arc, time::Duration};

const MAX_JSON: usize = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(15);
type Result<T> = std::result::Result<T, Error>;

/// HTTP failures expose only the status and protocol code, never the request or raw response.
#[derive(Debug)]
pub struct Error {
    status: Option<u16>,
    code: String,
}

impl Error {
    fn new(code: &str) -> Self {
        Self {
            status: None,
            code: code.into(),
        }
    }

    fn http(status: u16, code: &str) -> Self {
        Self {
            status: Some(status),
            code: code.into(),
        }
    }

    pub fn status(&self) -> Option<u16> {
        self.status
    }
    pub fn code(&self) -> &str {
        &self.code
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(status) = self.status {
            write!(f, "HTTP {status} ")?;
        }
        f.write_str(&self.code)
    }
}

impl std::error::Error for Error {}

impl From<reqwest::Error> for Error {
    fn from(error: reqwest::Error) -> Self {
        Self::new(if error.is_timeout() {
            "request_timeout"
        } else {
            "transport_error"
        })
    }
}

fn invalid_response() -> Error {
    Error::new("response_invalid")
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(invalid_response)
}

fn endpoint(base: &str) -> Result<Url> {
    let url = Url::parse(base).map_err(|_| Error::new("invalid_endpoint"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Error::new("invalid_endpoint"));
    }
    Ok(url)
}

async fn read_json(mut response: Response) -> Result<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > MAX_JSON - bytes.len() {
            return Err(Error::new("response_too_large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| invalid_response())?;
    if !body.is_object() {
        return Err(invalid_response());
    }
    Ok(body)
}

async fn checked(response: Response) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let body = read_json(response).await.unwrap_or_default();
    let code = body["error"]["code"]
        .as_str()
        .or_else(|| body["code"].as_str())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 80
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        })
        .unwrap_or("request_failed");
    Err(Error::http(status.as_u16(), code))
}

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    origin: Url,
    app: String,
    service: Arc<str>,
    docker: bool,
}

enum Scope<'a> {
    Auth,
    Service,
    User(&'a str),
}

impl Client {
    /// Read the runtime-injected configuration once. Reuse this client across users.
    pub fn from_env() -> Result<Self> {
        let read = |key| env::var(key).map_err(|_| Error::new("configuration_missing"));
        let mut client = Self::new(
            &read("HOSTY_CORE_ORIGIN")?,
            &read("HOSTY_APP_ID")?,
            &read("HOSTY_APP_SERVICE_TOKEN")?,
        )?;
        client.docker = env::var("HOSTY_RUNTIME_TYPE").as_deref() == Ok("docker");
        Ok(client)
    }

    /// The origin and service token must come from trusted backend configuration.
    pub fn new(origin: &str, app: &str, service: &str) -> Result<Self> {
        let origin = endpoint(origin)?;
        if origin.path() != "/"
            || app.trim().is_empty()
            || matches!(app, "." | "..")
            || service.trim().is_empty()
        {
            return Err(Error::new("configuration_invalid"));
        }
        let http = reqwest::Client::builder()
            .redirect(redirect::Policy::none())
            .connect_timeout(TIMEOUT)
            .read_timeout(Duration::from_secs(90))
            .no_proxy()
            .build()?;
        Ok(Self {
            http,
            origin,
            app: app.into(),
            service: service.into(),
            docker: false,
        })
    }

    async fn core(&self, route: &str, scope: Scope<'_>, body: Option<Value>) -> Result<Value> {
        self.core_request(route, scope, body, &[]).await
    }

    async fn core_request(
        &self,
        route: &str,
        scope: Scope<'_>,
        body: Option<Value>,
        query: &[(&str, &str)],
    ) -> Result<Value> {
        let mut url = self.origin.clone();
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| Error::new("invalid_endpoint"))?;
        if !matches!(scope, Scope::Auth) {
            segments.extend(["api", "internal", "apps", &self.app]);
        } else {
            segments.extend(["api", "auth", "apps"]);
        }
        segments.extend(route.split('/'));
        drop(segments);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        let mut request = match body {
            Some(data) => self.http.post(url).json(&data),
            None => self.http.get(url),
        };
        if let Scope::User(token) = scope {
            if token.trim().is_empty() {
                return Err(Error::http(401, "actor_required"));
            }
            request = request.header("X-Hosty-User-Token", token);
        }
        let response = request
            .timeout(TIMEOUT)
            .bearer_auth(&*self.service)
            .header(header::CACHE_CONTROL, "no-store")
            .send()
            .await?;
        read_json(checked(response).await?).await
    }

    /// Fetch the advertised login protocol without sending service or user credentials.
    pub async fn protocol(&self) -> Result<Value> {
        let mut url = self.origin.clone();
        url.set_path("/api/auth/apps/protocol");
        let response = self
            .http
            .get(url)
            .header(header::CACHE_CONTROL, "no-store")
            .timeout(TIMEOUT)
            .send()
            .await?;
        read_json(checked(response).await?).await
    }

    /// Exchange a one-use app code and the corresponding PKCE verifier.
    pub async fn exchange(&self, code: &str, code_verifier: &str) -> Result<Value> {
        if code.trim().is_empty()
            || !(43..=128).contains(&code_verifier.len())
            || !code_verifier
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.~".contains(&c))
        {
            return Err(Error::http(400, "app_auth_proof_required"));
        }
        let value = self
            .core(
                "token",
                Scope::Auth,
                Some(json!({"code":code, "codeVerifier":code_verifier})),
            )
            .await?;
        field(&value, "accessToken")?;
        Ok(value)
    }

    /// Return the current app identity, including userId and hostRole. Never cache a failure.
    pub async fn revalidate(&self, grant: &str) -> Result<Value> {
        if grant.trim().is_empty() {
            return Err(Error::http(401, "actor_required"));
        }
        let identity = self
            .core(
                "revalidate",
                Scope::Auth,
                Some(json!({"accessToken": grant})),
            )
            .await?;
        if identity["active"] != true {
            return Err(Error::http(401, "inactive_grant"));
        }
        if field(&identity, "appId")? != self.app {
            return Err(Error::http(403, "token_app_mismatch"));
        }
        field(&identity, "userId")?;
        field(&identity, "hostRole")?;
        Ok(identity)
    }

    /// Ask Core to identify the installed host for an embedded panel.
    /// Compare userId to the local actor before returning metadata to the browser.
    pub async fn ui_bootstrap(&self, grant: &str, parent_origin: &str) -> Result<Value> {
        let valid = |s: &str| {
            Url::parse(s).is_ok_and(|url| {
                matches!(url.scheme(), "http" | "https") && url.origin().ascii_serialization() == s
            })
        };
        if !valid(parent_origin) {
            return Err(Error::http(400, "invalid_parent_origin"));
        }
        let data = self
            .core_request(
                "ui/bootstrap",
                Scope::User(grant),
                None,
                &[("parentOrigin", parent_origin)],
            )
            .await?;
        if data["version"] != 1 || !valid(field(&data, "coreOrigin")?) {
            return Err(invalid_response());
        }
        field(&data, "userId")?;
        field(&data["app"], "installationId")?;
        field(&data["peer"], "appId")?;
        field(&data["peer"], "installationId")?;
        if field(&data["app"], "appId")? != self.app
            || !data["peer"]["origins"]
                .as_array()
                .is_some_and(|origins| origins.iter().any(|o| o == parent_origin))
        {
            return Err(Error::http(403, "untrusted_parent"));
        }
        Ok(data)
    }

    /// Validate an incoming Assistant v1 request for this app's declared key.
    /// Enforce local role policy and bind records to both the user and calling installation.
    pub async fn verify_assistant(&self, token: &str, key: &str) -> Result<Value> {
        if token.trim().is_empty() || token.len() > 8192 {
            return Err(Error::http(401, "token_invalid"));
        }
        if key.trim().is_empty() {
            return Err(Error::http(400, "provider_key_required"));
        }
        let identity = self
            .core(
                "provider/introspect",
                Scope::Service,
                Some(json!({"token":token, "kind":"assistant", "key":key})),
            )
            .await?;
        if identity["kind"] != "assistant" || identity["key"] != key {
            return Err(Error::http(403, "provider_mismatch"));
        }
        for name in ["callerAppId", "callerInstallation", "userId", "hostRole"] {
            field(&identity, name)?;
        }
        Ok(identity)
    }

    /// Read installed app metadata using the app's own apps.read permission.
    pub async fn app_directory(&self) -> Result<Value> {
        let directory = self.core("app-directory", Scope::Service, None).await?;
        for entry in directory["apps"].as_array().ok_or_else(invalid_response)? {
            field(entry, "id")?;
        }
        Ok(directory)
    }

    /// Return installed v2 entries. Core checks the app's permission for this directory.
    /// Revalidate the user before exposing selections and keep transport URLs server-side.
    pub async fn providers(&self, grant: &str) -> Result<Vec<Value>> {
        let response = self
            .core_request(
                "providers/agent",
                Scope::User(grant),
                None,
                &[("named", "true")],
            )
            .await?;
        let entries = response["providers"]
            .as_array()
            .ok_or_else(invalid_response)?;
        Ok(entries
            .iter()
            .filter(|p| p["version"] == 2 && agent::reference(p).is_ok())
            .cloned()
            .collect())
    }

    /// Accept a discovery entry or its saved installation-qualified reference.
    pub fn agent(&self, grant: &str, provider: &Value) -> Result<Agent> {
        Agent::new(self.clone(), grant, provider)
    }
}
