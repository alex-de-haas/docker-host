use hosty_app::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use wiremock::{
    matchers::{body_json, header, method, path, query_param},
    Mock, MockServer, Request, ResponseTemplate,
};

const SESSION: &str = "c1be6314-98de-451c-b92b-b65adbf1c74a";
const RUN: &str = "d24ad336-56ba-43b1-a043-6710d49cdcef";
const REQUEST: &str = "1771901c-7341-4181-8c63-760115e77a2a";

fn header_missing(name: &'static str) -> impl Fn(&Request) -> bool {
    move |request| !request.headers.contains_key(name)
}

fn client(core: &MockServer) -> Client {
    Client::new(&core.uri(), "consumer.sample", "service").unwrap()
}
fn provider() -> Value {
    json!({"appId":"third.party","installationId":"installation","key":"my-agent","implementationId":"v2"})
}
fn grant(base: &str) -> Value {
    json!({"provider":provider(),"baseUrl":format!("{base}/api/agent"),"token":"scoped",
        "expiresAt":"2099-12-01T10:00:00.0000000+00:00","admissionRef":"admission"})
}
fn auth() -> wiremock::MockBuilder {
    Mock::given(method("POST"))
        .and(path("/api/internal/apps/consumer.sample/agent/authorize"))
        .and(header("Authorization", "Bearer service"))
        .and(header("X-Hosty-User-Token", "actor"))
}
fn op(verb: &str, route: &str) -> wiremock::MockBuilder {
    Mock::given(method(verb))
        .and(path(format!("/api/agent{route}")))
        .and(header("Authorization", "Bearer scoped"))
        .and(header("X-Hosty-Agent-Admission", "admission"))
        .and(header_missing("X-Hosty-User-Token"))
}

#[tokio::test]
async fn embedded_panel_binds_the_exact_origin_to_verified_identities() {
    let core = MockServer::start().await;
    let app = client(&core);
    let parent = "https://shell.example:9000";
    for bad in [
        "null",
        "file://host",
        "http://user@host",
        "https://shell.example/",
        "http://test?x=y",
    ] {
        assert_eq!(
            app.ui_bootstrap("actor", bad).await.unwrap_err().status(),
            Some(400)
        );
    }
    let data = json!({"version":1,"userId":"owner","coreOrigin":"http://core.example",
        "app":{"appId":"consumer.sample","installationId":"self"},
        "peer":{"appId":"shell","installationId":"parent","origins":[parent]}});
    for token in ["actor", "different-parent", "different-app", "incomplete"] {
        let mut reply = data.clone();
        match token {
            "different-parent" => reply["peer"]["origins"] = json!(["https://shell.example"]),
            "different-app" => reply["app"]["appId"] = json!("other"),
            "incomplete" => reply["peer"]["installationId"] = Value::Null,
            _ => {}
        }
        Mock::given(method("GET"))
            .and(path("/api/internal/apps/consumer.sample/ui/bootstrap"))
            .and(header("Authorization", "Bearer service"))
            .and(header("X-Hosty-User-Token", token))
            .and(query_param("parentOrigin", parent))
            .respond_with(ResponseTemplate::new(200).set_body_json(reply))
            .expect(1)
            .mount(&core)
            .await;
        let result = app.ui_bootstrap(token, parent).await;
        if token == "actor" {
            assert_eq!(result.unwrap(), data)
        } else {
            assert!(result.is_err())
        }
    }
}

#[tokio::test]
async fn assistant_identity_and_directory_use_service_authority_only() {
    let core = MockServer::start().await;
    let app = client(&core);
    let identity = json!({"userId":"alice","hostRole":"host.admin","callerAppId":"shell",
        "callerInstallation":"installation","kind":"assistant","key":"chat"});
    let directory = json!({"apps":[{"id":"sample.app"}]});
    for (verb, route, body) in [
        ("POST", "provider/introspect", &identity),
        ("GET", "app-directory", &directory),
    ] {
        let mut mock = Mock::given(method(verb))
            .and(path(format!("/api/internal/apps/consumer.sample/{route}")))
            .and(header("Authorization", "Bearer service"))
            .and(header_missing("X-Hosty-User-Token"));
        if verb == "POST" {
            mock = mock.and(body_json(
                json!({"token":"invocation","kind":"assistant","key":"chat"}),
            ));
        }
        mock.respond_with(ResponseTemplate::new(200).set_body_json(body))
            .expect(1)
            .mount(&core)
            .await;
    }
    assert_eq!(
        app.verify_assistant("invocation", "chat").await.unwrap(),
        identity
    );
    assert_eq!(app.app_directory().await.unwrap(), directory);
}

#[tokio::test]
async fn refuses_mismatched_or_incomplete_assistant_identity() {
    let core = MockServer::start().await;
    let app = client(&core);
    assert!(app.verify_assistant("", "chat").await.is_err());
    assert!(app.verify_assistant("token", " ").await.is_err());
    for (key, value) in [
        ("kind", "tts"),
        ("key", "another"),
        ("userId", ""),
        ("callerAppId", ""),
        ("callerInstallation", " "),
        ("hostRole", ""),
    ] {
        let mut identity = json!({"userId":"alice","hostRole":"host.admin","callerAppId":"shell",
            "callerInstallation":"installation","kind":"assistant","key":"chat"});
        identity[key] = json!(value);
        Mock::given(method("POST"))
            .and(body_json(
                json!({"token":key,"kind":"assistant","key":"chat"}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(identity))
            .expect(1)
            .mount(&core)
            .await;
        assert!(app.verify_assistant(key, "chat").await.is_err());
    }
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"apps":[{}]})))
        .expect(1)
        .mount(&core)
        .await;
    assert!(app.app_directory().await.is_err());
}

#[tokio::test]
async fn verifies_pkce_and_current_identity_without_sending_credentials_to_discovery() {
    let core = MockServer::start().await;
    let app = client(&core);
    let verifier = "x".repeat(43);
    Mock::given(method("GET"))
        .and(path("/api/auth/apps/protocol"))
        .and(header_missing("Authorization"))
        .and(header_missing("X-Hosty-User-Token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"version":2})))
        .expect(1)
        .mount(&core)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/auth/apps/token"))
        .and(header("Authorization", "Bearer service"))
        .and(body_json(json!({"code":"one-use","codeVerifier":verifier})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"accessToken":"actor"})))
        .expect(1)
        .mount(&core)
        .await;
    assert_eq!(app.protocol().await.unwrap()["version"], 2);
    assert_eq!(
        app.exchange("one-use", "bad").await.unwrap_err().status(),
        Some(400)
    );
    assert_eq!(
        app.exchange("one-use", &verifier).await.unwrap()["accessToken"],
        "actor"
    );

    for (token, active, target) in [
        ("actor", true, "consumer.sample"),
        ("stale", false, "consumer.sample"),
        ("other", true, "other.app"),
    ] {
        Mock::given(method("POST"))
            .and(path("/api/auth/apps/revalidate"))
            .and(header("Authorization", "Bearer service"))
            .and(body_json(json!({"accessToken":token})))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({"active":active,"appId":target,"userId":"subject","hostRole":"admin"}),
            ))
            .expect(1)
            .mount(&core)
            .await;
    }
    let identity = app.revalidate("actor").await.unwrap();
    assert_eq!(identity["userId"], "subject");
    assert_eq!(identity["hostRole"], "admin");
    assert_eq!(
        app.revalidate("stale").await.unwrap_err().status(),
        Some(401)
    );
    assert_eq!(
        app.revalidate("other").await.unwrap_err().status(),
        Some(403)
    );
}

#[tokio::test]
async fn lists_only_qualified_agent_v2_entries_and_routes_catalogs() {
    let core = MockServer::start().await;
    let backend = MockServer::start().await;
    let mut entry = provider();
    entry["version"] = 2.into();
    entry["available"] = true.into();
    Mock::given(method("GET"))
        .and(path("/api/internal/apps/consumer.sample/providers/agent"))
        .and(query_param("named", "true"))
        .and(header("Authorization", "Bearer service"))
        .and(header("X-Hosty-User-Token", "actor"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"providers":[entry,provider(),{"version":2}]})),
        )
        .expect(1)
        .mount(&core)
        .await;
    let app = client(&core);
    let found = app.providers("actor").await.unwrap();
    assert_eq!(found, vec![entry]);
    let agent = app.agent("actor", &found[0]).unwrap();
    let binding = grant(&backend.uri());
    auth()
        .respond_with(move |request: &Request| {
            let metadata: Value = request.body_json().unwrap();
            assert_eq!(metadata["provider"], provider());
            assert_eq!(metadata["bodyHash"], format!("{:x}", Sha256::digest([])));
            assert_eq!(metadata["method"], "GET");
            ResponseTemplate::new(200).set_body_json(&binding)
        })
        .expect(3)
        .mount(&core)
        .await;
    op("GET", "/connections")
        .and(query_param("cursor", "a&b=c"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"connections":[{"id":"model_vendor","ready":true}],"nextCursor":null}),
        ))
        .expect(1)
        .mount(&backend)
        .await;
    op("GET", "/connections/model_vendor/models")
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"models":[{"id":"model"}]})))
        .expect(1)
        .mount(&backend)
        .await;
    op("GET", "/capabilities")
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"version":2})))
        .expect(1)
        .mount(&backend)
        .await;
    agent.capabilities().await.unwrap();
    assert_eq!(
        agent.connections(Some("a&b=c")).await.unwrap()["connections"][0]["id"],
        "model_vendor"
    );
    assert_eq!(
        agent.models("model_vendor").await.unwrap()["models"][0]["id"],
        "model"
    );
    assert_eq!(
        agent.models("../redirect").await.unwrap_err().code(),
        "invalid_id"
    );
}

#[tokio::test]
async fn output_verifies_bytes_before_separate_durable_ack() {
    let core = MockServer::start().await;
    let backend = MockServer::start().await;
    let agent = client(&core).agent("actor", &provider()).unwrap();
    let bytes = vec![0xA5; 1_048_577];
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let route = format!("/runs/{RUN}/outputs/{REQUEST}");
    let receipt = json!({"sha256":digest});

    auth()
        .respond_with(ResponseTemplate::new(200).set_body_json(grant(&backend.uri())))
        .expect(4)
        .mount(&core)
        .await;
    op("GET", &route)
        .and(header("accept", "application/octet-stream"))
        .respond_with(
            ResponseTemplate::new(200).set_body_raw(bytes.clone(), "application/octet-stream"),
        )
        .expect(3)
        .mount(&backend)
        .await;
    op("PUT", &format!("{route}/ack"))
        .and(body_json(receipt.clone()))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"acknowledged":true})))
        .expect(1)
        .mount(&backend)
        .await;

    assert!(agent.output(RUN, "../file", 1, &digest).await.is_err());
    assert!(agent.output(RUN, REQUEST, 33 << 20, &digest).await.is_err());
    assert!(agent.ack_output(RUN, REQUEST, "bad").await.is_err());
    assert!(agent.output(RUN, REQUEST, 2, &digest).await.is_err());
    assert!(agent
        .output(RUN, REQUEST, bytes.len(), &"a".repeat(64))
        .await
        .is_err());
    assert_eq!(
        agent
            .output(RUN, REQUEST, bytes.len(), &digest)
            .await
            .unwrap(),
        bytes
    );
    agent.ack_output(RUN, REQUEST, &digest).await.unwrap();
    let approvals = core.received_requests().await.unwrap();
    let read: Value = approvals[2].body_json().unwrap();
    assert_eq!(read["runId"], RUN);
    assert_eq!(read["operation"], "runs.outputs.read");
    assert_eq!(read["path"], route);
    let ack: Value = approvals[3].body_json().unwrap();
    assert_eq!(ack["operation"], "runs.outputs.ack");
    assert_eq!(ack["path"], format!("{route}/ack"));
    assert_eq!(
        ack["bodyHash"],
        format!("{:x}", Sha256::digest(receipt.to_string()))
    );
}

#[tokio::test]
async fn authorizes_exact_bytes_and_paths_for_sessions_runs_stream_and_cancel() {
    let core = MockServer::start().await;
    let backend = MockServer::start().await;
    let agent = client(&core).agent("actor", &provider()).unwrap();
    auth()
        .respond_with(ResponseTemplate::new(200).set_body_json(grant(&backend.uri())))
        .expect(6)
        .mount(&core)
        .await;
    let session = json!({"ref":{"id":SESSION,"provider":provider()},"revision":"1","configurationRevision":"1"});
    let run = json!({"ref":{"id":RUN,"provider":provider()},"sessionId":SESSION,"state":"running"});
    for (verb, route, response) in [
        ("PUT", format!("/sessions/{SESSION}"), session.clone()),
        ("GET", format!("/sessions/{SESSION}"), session),
        (
            "PUT",
            format!("/sessions/{SESSION}/runs/{RUN}"),
            run.clone(),
        ),
        ("GET", format!("/runs/{RUN}"), run),
        (
            "PUT",
            format!("/runs/{RUN}/stop"),
            json!({"run":{"id":RUN,"provider":provider()},"requestId":REQUEST,"state":"accepted","revision":"0"}),
        ),
    ] {
        op(verb, &route)
            .respond_with(ResponseTemplate::new(200).set_body_json(response))
            .expect(1)
            .mount(&backend)
            .await;
    }
    op("GET", &format!("/runs/{RUN}/events"))
        .and(query_param("after", "42"))
        .and(header("Accept", "text/event-stream"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_raw("id: 43\ndata: {}\n\n", "text/event-stream; charset=utf-8"),
        )
        .expect(1)
        .mount(&backend)
        .await;
    agent
        .create_session(
            SESSION,
            &json!({"configuration":{"connection":{"id":"a","revision":"3"}}}),
        )
        .await
        .unwrap();
    agent.session(SESSION).await.unwrap();
    let body = json!({"expectedSessionRevision":"1","configurationRevision":"1","continuation":"resume",
        "input":{"text":"Привет"},"mcp":{"targets":[{"target":{"kind":"core"}}]}});
    agent.start_run(SESSION, RUN, &body).await.unwrap();
    agent.run(RUN).await.unwrap();
    let sse = agent.events(RUN, Some("42")).await.unwrap();
    assert_eq!(sse.text().await.unwrap(), "id: 43\ndata: {}\n\n");
    agent
        .cancel(RUN, &json!({"requestId":REQUEST}))
        .await
        .unwrap();

    let approvals = core.received_requests().await.unwrap();
    let operations = backend.received_requests().await.unwrap();
    let names = [
        "sessions.create",
        "sessions.read",
        "runs.start",
        "runs.read",
        "runs.events",
        "runs.cancel",
    ];
    for ((a, p), name) in approvals.iter().zip(&operations).zip(names) {
        let meta: Value = a.body_json().unwrap();
        assert_eq!(meta["operation"], name);
        assert_eq!(meta["method"], p.method.as_str());
        assert_eq!(
            meta["path"],
            format!(
                "{}{}",
                p.url.path().strip_prefix("/api/agent").unwrap(),
                p.url.query().map(|q| format!("?{q}")).unwrap_or_default()
            )
        );
        assert_eq!(meta["bodyHash"], format!("{:x}", Sha256::digest(&p.body)));
        assert!(meta.get("input").is_none());
        if name == "runs.start" {
            assert_eq!(meta["sessionId"], SESSION);
            assert_eq!(meta["runId"], RUN);
            assert_eq!(
                meta["ceiling"],
                json!({"configurationRevision":"1","mcp":body["mcp"]})
            );
            assert_eq!(p.body_json::<Value>().unwrap(), body);
        }
    }
}

#[tokio::test]
async fn requires_valid_control_ids_and_matching_receipts() {
    let core = MockServer::start().await;
    let backend = MockServer::start().await;
    let agent = client(&core).agent("actor", &provider()).unwrap();
    for input in [
        json!({}),
        json!({"requestId":null}),
        json!({"requestId":"invalid"}),
    ] {
        let error = agent.cancel(RUN, &input).await.unwrap_err();
        assert_eq!(error.status(), Some(400));
        assert_eq!(error.code(), "invalid_input");
    }
    assert!(core.received_requests().await.unwrap().is_empty());

    auth()
        .respond_with(ResponseTemplate::new(200).set_body_json(grant(&backend.uri())))
        .mount(&core)
        .await;
    let body = json!({"requestId":REQUEST});
    for (key, value) in [
        ("requestId", Value::Null),
        ("requestId", json!(SESSION)),
        ("state", Value::Null),
        ("state", json!("cancelled")),
        ("revision", Value::Null),
        ("revision", json!(1)),
        ("revision", json!("01")),
        ("revision", json!("-1")),
        ("revision", json!("9".repeat(41))),
    ] {
        let mut receipt = json!({
            "run":{"id":RUN,"provider":provider()},"requestId":REQUEST,
            "state":"applied","revision":"1"
        });
        receipt[key] = value;
        let _response = op("PUT", &format!("/runs/{RUN}/stop"))
            .respond_with(ResponseTemplate::new(200).set_body_json(receipt))
            .expect(1)
            .mount_as_scoped(&backend)
            .await;
        assert_eq!(
            agent.cancel(RUN, &body).await.unwrap_err().code(),
            "response_invalid",
            "{key}"
        );
    }
}

#[tokio::test]
async fn rejects_expired_or_replaced_bindings_before_contacting_provider() {
    let backend = MockServer::start().await;
    for key in ["expiresAt", "provider", "baseUrl"] {
        let core = MockServer::start().await;
        let mut bad = grant(&backend.uri());
        match key {
            "provider" => bad[key]["installationId"] = "another".into(),
            "expiresAt" => bad[key] = "2000-01-01T00:00:00Z".into(),
            _ => bad[key] = format!("{}/?unexpected", backend.uri()).into(),
        }
        auth()
            .respond_with(ResponseTemplate::new(200).set_body_json(bad))
            .expect(1)
            .mount(&core)
            .await;
        assert!(client(&core)
            .agent("actor", &provider())
            .unwrap()
            .capabilities()
            .await
            .is_err());
    }
    assert!(backend.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn forbids_redirects_and_limits_untrusted_data() {
    let core = MockServer::start().await;
    let backend = MockServer::start().await;
    auth()
        .respond_with(ResponseTemplate::new(200).set_body_json(grant(&backend.uri())))
        .expect(3)
        .mount(&core)
        .await;
    let agent = client(&core).agent("actor", &provider()).unwrap();
    op("GET", "/capabilities")
        .respond_with(ResponseTemplate::new(307).insert_header("Location", core.uri()))
        .expect(1)
        .mount(&backend)
        .await;
    op("GET", "/connections")
        .respond_with(
            ResponseTemplate::new(403)
                .set_body_json(json!({"error":{"code":"permission_denied","message":"private"}})),
        )
        .expect(1)
        .mount(&backend)
        .await;
    op("GET", "/connections/a/models")
        .respond_with(ResponseTemplate::new(200).set_body_string("x".repeat(1024 * 1024 + 1)))
        .expect(1)
        .mount(&backend)
        .await;
    assert_eq!(agent.capabilities().await.unwrap_err().status(), Some(307));
    let err = agent.connections(None).await.unwrap_err();
    assert_eq!(err.status(), Some(403));
    assert_eq!(err.code(), "permission_denied");
    assert!(!format!("{err:?}").contains("private"));
    assert_eq!(
        agent.models("a").await.unwrap_err().code(),
        "response_too_large"
    );
    assert_eq!(
        agent
            .create_session(SESSION, &json!({"message":"x".repeat(1024*1024)}))
            .await
            .unwrap_err()
            .status(),
        Some(413)
    );
    assert_eq!(core.received_requests().await.unwrap().len(), 3);
}

#[tokio::test]
async fn refreshes_only_an_expired_operation_token_once() {
    let core = MockServer::start().await;
    let backend = MockServer::start().await;
    auth()
        .respond_with(ResponseTemplate::new(200).set_body_json(grant(&backend.uri())))
        .expect(2)
        .mount(&core)
        .await;
    op("GET", "/capabilities")
        .respond_with(
            ResponseTemplate::new(401).set_body_json(json!({"error":{"code":"token_expired"}})),
        )
        .expect(2)
        .mount(&backend)
        .await;
    let error = client(&core)
        .agent("actor", &provider())
        .unwrap()
        .capabilities()
        .await
        .unwrap_err();
    assert_eq!(error.code(), "token_expired");
    let requests = core.received_requests().await.unwrap();
    assert_eq!(requests[0].body, requests[1].body);
}

#[tokio::test]
async fn rejects_another_runs_response() {
    let core = MockServer::start().await;
    let backend = MockServer::start().await;
    let agent = client(&core).agent("actor", &provider()).unwrap();
    auth()
        .respond_with(ResponseTemplate::new(200).set_body_json(grant(&backend.uri())))
        .expect(1)
        .mount(&core)
        .await;
    op("GET", &format!("/runs/{RUN}"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ref":{"id":REQUEST,"provider":provider()},"sessionId":SESSION
        })))
        .expect(1)
        .mount(&backend)
        .await;
    assert_eq!(agent.run(RUN).await.unwrap_err().code(), "response_invalid");
}
