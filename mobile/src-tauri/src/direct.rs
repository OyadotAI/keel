//! How the app reaches a computer on the same Wi-Fi or tailnet: plain HTTP from native code.
//!
//! The page in the app is served from the app itself (`tauri://localhost`), so a `fetch` to
//! `http://192.168.1.4:7787` would meet CORS (the gateway's phone routes answer no preflight),
//! mixed content and the platforms' rules for plain http. The request is made here instead.
//!
//! The page never names a host. It hands over a pairing address once (`direct_address`), which
//! must be one a computer on this phone's own network could have, and after that it sends paths
//! only — so the app cannot be made to fetch anything else on the page's behalf.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{State, ipc::Channel};

/// How long a computer has to accept a connection.
const CONNECT: Duration = Duration::from_secs(10);
/// How long a response may go without a byte. An event stream carries a keep-alive well inside
/// this, so only a computer that has gone quiet for good trips it: every wait ends.
const QUIET: Duration = Duration::from_secs(60);

/// The paired computer's address, and the requests still running.
#[derive(Default)]
pub struct Direct {
    base: Mutex<Option<SocketAddr>>,
    running: Mutex<HashMap<u32, tokio::task::AbortHandle>>,
    client: Mutex<Option<reqwest::Client>>,
}

/// Whether `ip` is one a computer on this phone's own network could have: a private or
/// link-local address, or a tailnet one (`100.64.0.0/10`). Anything else is not "this Wi-Fi".
pub fn local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local() || tailnet(v4),
        IpAddr::V6(_) => false,
    }
}

fn tailnet(ip: Ipv4Addr) -> bool {
    let [first, second, ..] = ip.octets();
    first == 100 && second & 0b1100_0000 == 0b0100_0000
}

/// Whether `path` is a path on the paired computer and nothing more: no scheme, no host.
pub fn plain_path(path: &str) -> bool {
    path.starts_with('/') && !path.starts_with("//") && !path.contains(['\\', '\r', '\n', '#'])
}

impl Direct {
    fn client(&self) -> Result<reqwest::Client, String> {
        let mut held = self.client.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(client) = held.as_ref() {
            return Ok(client.clone());
        }
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT)
            .read_timeout(QUIET)
            // Only the paired computer: a redirect elsewhere is not its answer.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        *held = Some(client.clone());
        Ok(client)
    }

    fn base(&self) -> Option<SocketAddr> {
        *self.base.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// What a request's beginning says.
#[derive(Serialize)]
pub struct Head {
    status: u16,
    headers: Vec<(String, String)>,
}

/// What follows the head on the request's channel: body bytes, then its end.
#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Body {
    Data { bytes: Vec<u8> },
    End,
    Cut { reason: String },
}

/// One request, as the page asks it.
#[derive(Deserialize)]
pub struct Ask {
    id: u32,
    method: String,
    path: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    body: Option<Vec<u8>>,
}

/// Say which computer the app pairs with on this network: `192.168.1.4:7787`. Refused for an
/// address that is not on a local network, so a link cannot point the app at the internet.
#[tauri::command]
pub fn direct_address(direct: State<'_, Arc<Direct>>, address: String) -> Result<(), String> {
    let address: SocketAddr = address
        .parse()
        .map_err(|_| "That isn't an address on your network.".to_string())?;
    if !local(address.ip()) {
        return Err("That address isn't on your Wi-Fi or tailnet.".into());
    }
    *direct.base.lock().unwrap_or_else(|e| e.into_inner()) = Some(address);
    Ok(())
}

/// Make one request to the paired computer and stream its body to `channel`. Answers with the
/// status and headers once they arrive; the body follows on the channel and ends with `end`, or
/// with `cut` when it stopped short.
#[tauri::command]
pub async fn direct_request(
    direct: State<'_, Arc<Direct>>,
    ask: Ask,
    channel: Channel<Body>,
) -> Result<Head, String> {
    let direct = direct.inner().clone();
    request(direct, ask, move |part| {
        let _ = channel.send(part);
    })
    .await
}

/// Stop a request the page no longer wants: its stream ends now.
#[tauri::command]
pub fn direct_cancel(direct: State<'_, Arc<Direct>>, id: u32) {
    let running = direct
        .running
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    if let Some(task) = running {
        task.abort();
    }
}

/// The request itself, apart from Tauri so it can be tested.
pub async fn request(
    direct: Arc<Direct>,
    ask: Ask,
    send: impl Fn(Body) + Send + 'static,
) -> Result<Head, String> {
    let base = direct
        .base()
        .ok_or("This phone isn't paired on this network.")?;
    if !plain_path(&ask.path) {
        return Err("Not a path.".into());
    }
    let method = reqwest::Method::from_bytes(ask.method.as_bytes()).map_err(|e| e.to_string())?;
    let mut request = direct
        .client()?
        .request(method, format!("http://{base}{}", ask.path));
    for (name, value) in &ask.headers {
        request = request.header(name, value);
    }
    if let Some(body) = ask.body {
        request = request.body(body);
    }
    let response = request
        .send()
        .await
        .map_err(|_| "Can’t reach the computer.".to_string())?;
    let head = Head {
        status: response.status().as_u16(),
        headers: response
            .headers()
            .iter()
            .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
            .collect(),
    };
    let id = ask.id;
    let owner = direct.clone();
    let task = tokio::spawn(async move {
        let mut body = response.bytes_stream();
        let ending = loop {
            match body.next().await {
                Some(Ok(bytes)) => send(Body::Data {
                    bytes: bytes.to_vec(),
                }),
                Some(Err(_)) => {
                    break Body::Cut {
                        reason: "The computer stopped answering.".into(),
                    };
                }
                None => break Body::End,
            }
        };
        send(ending);
        owner
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    });
    direct
        .running
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, task.abort_handle());
    Ok(head)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn only_an_address_on_this_network_is_accepted() {
        for ip in [
            "192.168.1.4",
            "10.0.0.2",
            "172.16.5.1",
            "169.254.1.1",
            "100.104.63.45",
        ] {
            assert!(local(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "100.128.0.1", "1.1.1.1", "::1"] {
            assert!(!local(ip.parse().unwrap()), "{ip}");
        }
        let direct = Arc::new(Direct::default());
        assert!(direct.base().is_none());
    }

    #[test]
    fn a_path_is_a_path_and_never_a_host() {
        assert!(plain_path("/api/projects"));
        assert!(plain_path("/p/abc/api/chat/events?lane=x&after=0"));
        for bad in [
            "api",
            "//evil.example/x",
            "http://evil.example",
            "/a\r\nHost: x",
            "/a#b",
            "/a\\b",
        ] {
            assert!(!plain_path(bad), "{bad}");
        }
    }

    /// A stand-in computer: answers once with `reply` and then holds the connection open.
    async fn computer(reply: &'static [u8]) -> SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut seen = [0u8; 1024];
                let _ = socket.read(&mut seen).await;
                let _ = socket.write_all(reply).await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });
        addr
    }

    fn paired(addr: SocketAddr) -> Arc<Direct> {
        let direct = Arc::new(Direct::default());
        *direct.base.lock().unwrap() = Some(addr);
        direct
    }

    fn ask(path: &str) -> Ask {
        Ask {
            id: 1,
            method: "GET".into(),
            path: path.into(),
            headers: vec![],
            body: None,
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_response_streams_its_body_and_says_when_it_ended() {
        let addr = computer(b"HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nhello").await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let head = request(paired(addr), ask("/api/projects"), move |b| {
            let _ = tx.send(b);
        })
        .await
        .unwrap();
        assert_eq!(head.status, 200);
        let mut got = Vec::new();
        loop {
            match rx.recv().await.unwrap() {
                Body::Data { bytes } => got.extend(bytes),
                Body::End => break,
                Body::Cut { reason } => panic!("{reason}"),
            }
        }
        assert_eq!(got, b"hello");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_request_before_pairing_or_to_a_host_is_refused() {
        let unpaired = Arc::new(Direct::default());
        assert!(
            request(unpaired, ask("/api/projects"), |_| {})
                .await
                .is_err()
        );
        let addr = computer(b"HTTP/1.1 200 OK\r\n\r\n").await;
        assert!(
            request(paired(addr), ask("//evil.example/"), |_| {})
                .await
                .is_err()
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_computer_that_is_gone_is_a_sentence() {
        let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = gone.local_addr().unwrap();
        drop(gone);
        let refused = request(paired(addr), ask("/api/projects"), |_| {}).await;
        assert_eq!(refused.err().as_deref(), Some("Can’t reach the computer."));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn cancelling_ends_a_stream_at_once() {
        let addr =
            computer(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: 1\n\n")
                .await;
        let direct = paired(addr);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        request(direct.clone(), ask("/events"), move |b| {
            let _ = tx.send(b);
        })
        .await
        .unwrap();
        assert!(matches!(rx.recv().await, Some(Body::Data { .. })));
        let task = direct
            .running
            .lock()
            .unwrap()
            .remove(&1)
            .expect("still running");
        task.abort();
        assert!(rx.recv().await.is_none(), "the stream went on after cancel");
    }
}
