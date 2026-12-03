//! Hands one request from a paired phone to a project's daemon on loopback, and the answer back.
//!
//! The daemon must see its own app, not the phone: the phone's token is removed and the token
//! the app gave that daemon is put in its place, so nothing a phone holds is ever a credential a
//! daemon accepts. Plain requests, streams and WebSocket upgrades all take this one path.

use axum::{
    body::Body,
    extract::Request,
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use hyper_util::{
    client::legacy::connect::HttpConnector,
    rt::{TokioExecutor, TokioIo},
};
use std::time::Duration;
use tokio::sync::watch;

/// The daemon is on this machine; a connect that takes longer than this is a daemon that is gone.
const CONNECT: Duration = Duration::from_secs(2);

/// How long a daemon may take to *start* answering — the app's own ceiling for an ordinary
/// request (`Client.ordinary`). A stream runs for as long as it runs after that: the daemon's
/// keep-alive passes through, so there is no clock on a body.
pub const HEADERS: Duration = Duration::from_secs(90);

/// The client every forwarded request goes out on.
pub type Client = hyper_util::client::legacy::Client<HttpConnector, Body>;

/// Builds the one client the gateway keeps.
pub fn client() -> Client {
    let mut connector = HttpConnector::new();
    connector.set_connect_timeout(Some(CONNECT));
    hyper_util::client::legacy::Client::builder(TokioExecutor::new()).build(connector)
}

/// Where a request is going: a daemon's port and the token the app gave it.
pub struct Target<'a> {
    pub port: u16,
    pub token: &'a str,
    /// The path after `/p/<id>`, still percent-encoded, with its leading slash.
    pub rest: &'a str,
}

/// Forward `req` and return the daemon's answer. `cut` ends the answer's body (or the upgraded
/// socket) the moment it changes: a revoked phone must stop receiving, and a closed port must
/// not leave streams running behind it.
pub async fn forward(
    client: &Client,
    target: Target<'_>,
    req: Request,
    cut: watch::Receiver<u64>,
    ceiling: Duration,
) -> Response {
    // no-blocking: forwarding is network I/O, which is what the executor is for.
    let query = req.uri().query().map(|q| format!("?{q}"));
    let address = format!(
        "http://127.0.0.1:{}{}{}",
        target.port,
        target.rest,
        query.unwrap_or_default()
    );
    let Ok(uri) = address.parse::<Uri>() else {
        return (StatusCode::BAD_REQUEST, "That address does not parse.").into_response();
    };
    let mut req = req;
    let upgrading = req.headers().contains_key(header::UPGRADE);
    let phone = upgrading.then(|| hyper::upgrade::on(&mut req));
    *req.uri_mut() = uri;
    dress(req.headers_mut(), target.token);

    let mut response = match tokio::time::timeout(ceiling, client.request(req)).await {
        Err(_) => {
            return (
                StatusCode::GATEWAY_TIMEOUT,
                "That project did not answer in time.",
            )
                .into_response();
        }
        Ok(Err(_)) => {
            return (StatusCode::BAD_GATEWAY, "That project is not open.").into_response();
        }
        Ok(Ok(response)) => response,
    };

    if let (Some(phone), StatusCode::SWITCHING_PROTOCOLS) = (phone, response.status()) {
        let daemon = hyper::upgrade::on(&mut response);
        tokio::spawn(splice(phone, daemon, cut));
        return response.map(|_| Body::empty());
    }
    // The server writes its own framing for the body it is handed.
    response.headers_mut().remove(header::TRANSFER_ENCODING);
    response.headers_mut().remove(header::CONNECTION);
    response.map(|body| {
        let stream = Body::new(body).into_data_stream();
        Body::from_stream(stream.take_until(Box::pin(changed(cut))))
    })
}

/// Resolves when the epoch moves.
async fn changed(mut cut: watch::Receiver<u64>) {
    let _ = cut.changed().await;
}

/// Carries bytes both ways between the phone's upgraded socket and the daemon's, until either
/// side closes or `cut` changes.
async fn splice(
    phone: hyper::upgrade::OnUpgrade,
    daemon: hyper::upgrade::OnUpgrade,
    cut: watch::Receiver<u64>,
) {
    let (Ok(phone), Ok(daemon)) = tokio::join!(phone, daemon) else {
        return;
    };
    let (mut phone, mut daemon) = (TokioIo::new(phone), TokioIo::new(daemon));
    tokio::select! {
        _ = tokio::io::copy_bidirectional(&mut phone, &mut daemon) => {}
        _ = changed(cut) => {}
    }
}

/// Makes a phone's headers the app's: everything that says who is calling goes, and the daemon's
/// own token goes in. `Host` is dropped so the client writes the daemon's, which is what the
/// daemon's own check for a rebound name reads.
fn dress(headers: &mut HeaderMap, token: &str) {
    for name in [
        header::AUTHORIZATION,
        header::ORIGIN,
        header::HOST,
        header::COOKIE,
    ] {
        headers.remove(name);
    }
    let fetch: Vec<_> = headers
        .keys()
        .filter(|k| k.as_str().starts_with("sec-fetch-"))
        .cloned()
        .collect();
    for name in fetch {
        headers.remove(name);
    }
    // The phone's token may ride as a `keel.<token>` subprotocol. The rest of the list is kept.
    let kept = headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok())
        .map(|v| {
            v.split(',')
                .map(str::trim)
                .filter(|p| !p.starts_with("keel."))
                .collect::<Vec<_>>()
                .join(", ")
        });
    if let Some(kept) = kept {
        match HeaderValue::from_str(&kept) {
            Ok(value) if !kept.is_empty() => headers.insert(header::SEC_WEBSOCKET_PROTOCOL, value),
            _ => headers.remove(header::SEC_WEBSOCKET_PROTOCOL),
        };
    }
    if let Ok(value) = HeaderValue::from_str(&format!("Bearer {token}")) {
        headers.insert(header::AUTHORIZATION, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Nothing the phone sent to say who it is reaches a daemon, and the daemon's token does.
    #[test]
    fn the_phones_identity_is_swapped_not_forwarded() {
        let mut h = HeaderMap::new();
        h.insert("authorization", "Bearer phone".parse().unwrap());
        h.insert("origin", "https://evil.example".parse().unwrap());
        h.insert("host", "192.168.1.4:7787".parse().unwrap());
        h.insert("sec-fetch-site", "cross-site".parse().unwrap());
        h.insert(
            "sec-websocket-protocol",
            "keel, keel.phone".parse().unwrap(),
        );
        h.insert("content-type", "application/json".parse().unwrap());
        dress(&mut h, "daemon");
        assert_eq!(h["authorization"], "Bearer daemon");
        assert_eq!(h["sec-websocket-protocol"], "keel");
        assert_eq!(h["content-type"], "application/json");
        for gone in ["origin", "host", "sec-fetch-site"] {
            assert!(!h.contains_key(gone), "{gone}");
        }
        assert!(!format!("{h:?}").contains("phone"));
    }

    /// A daemon that accepts and says nothing must not hold a phone's request forever.
    #[tokio::test]
    async fn a_silent_daemon_fails_at_the_ceiling() {
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = silent.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = silent.accept().await {
                held.push(socket);
            }
        });
        let (_epoch, cut) = watch::channel(0);
        let target = Target {
            port,
            token: "t",
            rest: "/api/state",
        };
        let short = Duration::from_millis(200);
        let response = forward(&client(), target, Request::new(Body::empty()), cut, short).await;
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
    }

    /// A project whose daemon is gone is a sentence, not a hang.
    #[tokio::test]
    async fn a_daemon_that_is_gone_is_a_bad_gateway() {
        let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = gone.local_addr().unwrap().port();
        drop(gone);
        let (_epoch, cut) = watch::channel(0);
        let target = Target {
            port,
            token: "t",
            rest: "/api/state",
        };
        let response = forward(&client(), target, Request::new(Body::empty()), cut, HEADERS).await;
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    }
}
