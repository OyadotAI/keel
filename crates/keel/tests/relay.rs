//! The "4G" reach, end to end: a real `keel gateway` dialling out to a relay, and a scripted
//! phone reaching it from the other side.
//!
//! The relay here is a stand-in that speaks the real one's protocol (`relay/src/index.ts`) and
//! does two things the real one must never be trusted not to do: it keeps a copy of every byte
//! it carries, and it can change one. The first is how "the relay sees nothing" is checked
//! rather than claimed; the second is how "a changed frame ends the session" is.
//!
//! The phone's half of the encryption and the frame format are the gateway's own source files,
//! included here, so the test client and the gateway cannot drift apart.

#[allow(dead_code)]
#[path = "../src/gateway/frame.rs"]
mod frame;
#[allow(dead_code)]
#[path = "../src/gateway/seal.rs"]
mod seal;

#[path = "support/ports.rs"]
mod ports;
use ports::free_port;

use frame::{Frame, Head, Kind, Open};
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{
    Message,
    handshake::server::{Request, Response},
    protocol::{CloseFrame, frame::coding::CloseCode},
};

const APP_TOKEN: &str = "relay-test-app-token-0123456789abcdef01234";
const DAEMON_TOKEN: &str = "daemon-token-0123456789abcdef0123456789abcd";
const PROJECT_PATH: &str = "/Users/someone/Secret Client/storefront";
/// Something a prompt would say, sent through the relay and looked for in what it carried.
const PROMPT: &str = "refactor the billing module quietly";
const SOON: Duration = Duration::from_secs(8);
const REFUSED: u16 = 4403;
/// The Oya account the gateway under test is signed in to (`KEEL_ACCOUNT_KEY`): unlike anything
/// else these tests send, so finding it anywhere is finding the key.
const ACCOUNT_KEY: &str = "oya-account-key-7d1f0c5e9a3b4f62-not-a-real-one";

/// What the stand-in relay knows and was told to do.
#[derive(Default)]
struct Relay {
    computer: Option<mpsc::UnboundedSender<Message>>,
    phones: HashMap<u32, mpsc::UnboundedSender<Message>>,
    next: u32,
    /// Every binary message carried, both ways.
    carried: Vec<Vec<u8>>,
    /// How many times a computer has connected.
    dials: usize,
    /// The account key each computer presented when it dialled, and the address it dialled.
    accounts: Vec<Option<String>>,
    addresses: Vec<String>,
    /// Text the computer sent that was not a heartbeat.
    said: Vec<String>,
    tamper: bool,
    refuse: Option<&'static str>,
    /// Told each channel the computer closes, when a test wants to count them.
    refusals: Option<mpsc::UnboundedSender<u32>>,
    /// Hangs up on the computer when notified, as a relay that restarts would.
    hangup: Arc<tokio::sync::Notify>,
}

type Shared = Arc<Mutex<Relay>>;

/// Start the stand-in relay on a loopback port.
async fn relay() -> (Shared, SocketAddr) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let shared = Shared::default();
    let state = shared.clone();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(serve(socket, state.clone()));
        }
    });
    (shared, addr)
}

// The handshake callback's error type is tungstenite's, and large; it is never made here.
#[allow(clippy::result_large_err)]
async fn serve(socket: tokio::net::TcpStream, state: Shared) {
    let mut path = String::new();
    let mut account = None;
    let mut address = String::new();
    let read_path = |request: &Request, response: Response| {
        path = request.uri().path().to_string();
        address = request.uri().to_string();
        let presented = request.headers().get("x-oya-account-key");
        account = presented.and_then(|v| v.to_str().ok()).map(str::to_string);
        Ok(response)
    };
    let Ok(socket) = tokio_tungstenite::accept_hdr_async(socket, read_path).await else {
        return;
    };
    if path.starts_with("/c/") {
        {
            let mut relay = state.lock().unwrap();
            relay.accounts.push(account);
            relay.addresses.push(address);
        }
        computer(socket, state).await;
    } else {
        phone(socket, state).await;
    }
}

type Socket = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

async fn computer(socket: Socket, state: Shared) {
    let (mut write, mut read) = socket.split();
    let refuse = state.lock().unwrap().refuse;
    if let Some(reason) = refuse {
        let frame = CloseFrame {
            code: CloseCode::from(REFUSED),
            reason: reason.into(),
        };
        let _ = write.send(Message::Close(Some(frame))).await;
        return;
    }
    let (tx, mut rx) = mpsc::unbounded_channel();
    let hangup = {
        let mut relay = state.lock().unwrap();
        relay.computer = Some(tx.clone());
        relay.dials += 1;
        relay.hangup.clone()
    };
    loop {
        tokio::select! {
            _ = hangup.notified() => break,
            Some(message) = rx.recv() => {
                if write.send(message).await.is_err() { break; }
            }
            message = read.next() => match message {
                Some(Ok(Message::Text(text))) if text.as_str() == "ping" => {
                    let _ = tx.send(Message::Text("pong".into()));
                }
                Some(Ok(Message::Text(text))) => {
                    state.lock().unwrap().said.push(text.to_string());
                    let control: serde_json::Value = serde_json::from_str(text.as_str()).unwrap_or_default();
                    if let Some(channel) = control["close"].as_u64() {
                        let mut relay = state.lock().unwrap();
                        relay.phones.remove(&(channel as u32));
                        if let Some(refusals) = &relay.refusals {
                            let _ = refusals.send(channel as u32);
                        }
                    }
                }
                Some(Ok(Message::Binary(bytes))) => {
                    let mut relay = state.lock().unwrap();
                    relay.carried.push(bytes.to_vec());
                    let channel = u32::from_be_bytes(bytes[..4].try_into().unwrap());
                    if let Some(phone) = relay.phones.get(&channel) {
                        let _ = phone.send(Message::Binary(bytes.slice(4..)));
                    }
                }
                _ => break,
            },
        }
    }
    let mut relay = state.lock().unwrap();
    relay.computer = None;
    relay.phones.clear();
}

async fn phone(socket: Socket, state: Shared) {
    let (mut write, mut read) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let channel = {
        let mut relay = state.lock().unwrap();
        relay.next += 1;
        let channel = relay.next;
        relay.phones.insert(channel, tx);
        if let Some(computer) = &relay.computer {
            let _ = computer.send(Message::Text(format!(r#"{{"open":{channel}}}"#).into()));
        }
        channel
    };
    loop {
        tokio::select! {
            message = rx.recv() => match message {
                Some(message) => { if write.send(message).await.is_err() { break; } }
                // The computer finished with this phone.
                None => break,
            },
            message = read.next() => match message {
                Some(Ok(Message::Binary(bytes))) => {
                    let mut relay = state.lock().unwrap();
                    let mut bytes = bytes.to_vec();
                    relay.carried.push(bytes.clone());
                    if relay.tamper {
                        let last = bytes.len() - 1;
                        bytes[last] ^= 1;
                    }
                    let mut framed = channel.to_be_bytes().to_vec();
                    framed.extend_from_slice(&bytes);
                    if let Some(computer) = &relay.computer {
                        let _ = computer.send(Message::Binary(framed.into()));
                    }
                }
                _ => break,
            },
        }
    }
    {
        let mut relay = state.lock().unwrap();
        relay.phones.remove(&channel);
        if let Some(computer) = &relay.computer {
            let _ = computer.send(Message::Text(format!(r#"{{"close":{channel}}}"#).into()));
        }
    }
    let _ = write.close().await;
}

/// A project's daemon, standing in: says what it was sent, and echoes a socket.
async fn daemon() -> u16 {
    use axum::{
        Router,
        extract::ws::{Message as Ws, WebSocketUpgrade},
        http::HeaderMap,
        routing::{get, post},
    };
    let seen = |headers: HeaderMap| async move {
        let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
        format!("authorization={}", auth.unwrap_or("none"))
    };
    let socket = |upgrade: WebSocketUpgrade| async {
        upgrade.on_upgrade(|mut socket| async move {
            let _ = socket.send(Ws::Text("the title".into())).await;
            while let Some(Ok(Ws::Binary(bytes))) = socket.recv().await {
                if socket.send(Ws::Binary(bytes)).await.is_err() {
                    break;
                }
            }
        })
    };
    let app = Router::new()
        .route("/api/state", get(seen))
        .route(
            "/api/chat/send",
            post(|body: String| async move { format!("got {}", body.len()) }),
        )
        .route("/api/term/ws", get(socket));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    port
}

struct Gateway {
    child: Child,
    tie: ChildStdin,
    local: SocketAddr,
    _home: tempfile::TempDir,
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Start a gateway whose stored reach is `bind`, dialling `relay` if one is given.
///
/// A free port is only free until somebody takes it, and these tests open many listeners at
/// once: the gateway can lose its port to another test between being given it and binding it.
/// So a start counts only when *this* gateway answers on it with the app's token; otherwise it
/// is started again on another.
fn gateway(bind: &str, relay: Option<SocketAddr>) -> Gateway {
    gateway_as(bind, relay, Some(ACCOUNT_KEY), NOWHERE)
}

/// Where a gateway that should never reach oyabrowser.com is pointed: nothing listens there.
const NOWHERE: &str = "http://127.0.0.1:9";

/// A gateway signed in to `account`, or to nobody, with `oya` standing in for oyabrowser.com.
fn gateway_as(bind: &str, relay: Option<SocketAddr>, account: Option<&str>, oya: &str) -> Gateway {
    for _ in 0..8 {
        if let Some(gateway) = start(bind, relay, account, oya) {
            return gateway;
        }
    }
    panic!("the gateway never came up on a port of its own");
}

fn start(
    bind: &str,
    relay: Option<SocketAddr>,
    account: Option<&str>,
    oya: &str,
) -> Option<Gateway> {
    let home = tempfile::tempdir().expect("a home");
    let keel = home.path().join(".keel");
    std::fs::create_dir_all(&keel).unwrap();
    std::fs::write(keel.join("state.json"), format!(r#"{{"bind":"{bind}"}}"#)).unwrap();
    let local = SocketAddr::from(([127, 0, 0, 1], free_port()));
    let mut command = Command::new(env!("CARGO_BIN_EXE_keel"));
    command.args(["gateway", "--port", &local.port().to_string()]);
    if let Some(relay) = relay {
        command.args(["--relay", &format!("ws://{relay}")]);
    }
    // In place of the keychain and of oyabrowser.com: a test must touch neither.
    command.env("KEEL_OYA_URL", oya);
    match account {
        Some(key) => command.env("KEEL_ACCOUNT_KEY", key),
        None => command.env_remove("KEEL_ACCOUNT_KEY"),
    };
    let mut child = command
        .env("KEEL_HOME", home.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("the gateway starts");
    let mut tie = child.stdin.take().expect("a stdin");
    writeln!(tie, "{APP_TOKEN}").unwrap();
    let mut gateway = Gateway {
        child,
        tie,
        local,
        _home: home,
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while std::time::Instant::now() < deadline {
        // Gone already: it lost the port.
        if gateway.child.try_wait().ok().flatten().is_some() {
            return None;
        }
        if ask(local, "GET", "/api/gateway", "").0 == 200 {
            return Some(gateway);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

/// One request to a gateway's own door, as the app makes it. Status 0 is no answer at all.
fn ask(to: SocketAddr, method: &str, path: &str, body: &str) -> (u16, String) {
    let Ok(mut socket) = std::net::TcpStream::connect(to) else {
        return (0, String::new());
    };
    // A socket the other side has already reset refuses the setting; the read then says so.
    let _ = socket.set_read_timeout(Some(Duration::from_secs(40)));
    let sent = write!(
        socket,
        "{method} {path} HTTP/1.1\r\nHost: {to}\r\nAuthorization: Bearer {APP_TOKEN}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    if sent.is_err() {
        return (0, String::new());
    }
    let mut answer = String::new();
    let _ = socket.read_to_string(&mut answer);
    let status = answer.split(' ').nth(1).and_then(|s| s.parse().ok());
    let body = answer.split_once("\r\n\r\n").map(|(_, b)| b.to_string());
    (status.unwrap_or(0), body.unwrap_or_default())
}

/// [`ask`], off the async test's own thread.
async fn app(g: &Gateway, method: &'static str, path: String, body: &'static str) -> (u16, String) {
    let to = g.local;
    tokio::task::spawn_blocking(move || ask(to, method, &path, body))
        .await
        .unwrap()
}

fn json(text: &str) -> serde_json::Value {
    serde_json::from_str(text).unwrap_or_else(|e| panic!("not JSON ({e}): {text}"))
}

async fn until(what: &str, mut holds: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + SOON;
    while !holds() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "never happened: {what}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The relay's view of the gateway, by `/api/gateway`.
async fn relay_state(g: &Gateway) -> serde_json::Value {
    json(&app(g, "GET", "/api/gateway".into(), "").await.1)["relay"].clone()
}

async fn until_state(g: &Gateway, wanted: &str) {
    let deadline = tokio::time::Instant::now() + SOON;
    loop {
        let state = relay_state(g).await;
        if state["state"] == wanted {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "never {wanted}: {state}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// What a pairing link carries after its `#`.
struct Link {
    r: String,
    k: String,
    s: String,
}

/// Ask for a pairing link as the app does.
async fn begin(g: &Gateway) -> Link {
    let (status, body) = app(g, "POST", "/api/pair/begin".into(), "").await;
    assert_eq!(status, 200, "{body}");
    let begun = json(&body);
    assert!(
        begun["code"].is_null(),
        "six digits offered for a relay pairing"
    );
    let url = begun["url"].as_str().unwrap();
    let (page, fragment) = url.split_once('#').expect("a fragment");
    assert!(page.ends_with("/pair"), "{url}");
    let fields: HashMap<_, _> = fragment
        .split('&')
        .filter_map(|f| f.split_once('='))
        .collect();
    assert_eq!(fields["v"], "2");
    Link {
        r: fields["r"].to_string(),
        k: fields["k"].to_string(),
        s: fields["s"].to_string(),
    }
}

/// A scripted phone, connected through the relay and speaking the sealed session.
struct Phone {
    socket: Socket2,
    sealer: seal::Sealer,
    opener: seal::Opener,
    next: u32,
    /// The code this session shows, for a person to compare with the computer's.
    code: String,
    /// Set once the connection is known to have ended, so a test can tell "the session was
    /// closed" from "nothing arrived in time" — only the first is the gateway acting.
    closed: bool,
}

type Socket2 =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// What a request through the session came back as.
struct Answer {
    status: u16,
    body: Vec<u8>,
}

impl Phone {
    async fn connect(relay: SocketAddr, link: &Link) -> Self {
        let url = format!("ws://{relay}/d/{}", link.r);
        let (mut socket, _) = tokio_tungstenite::connect_async(url)
            .await
            .expect("the relay answers");
        let (offer, hello) = seal::Offer::new().unwrap();
        socket.send(Message::Binary(hello.into())).await.unwrap();
        let answer = loop {
            match socket.next().await.expect("an answer").unwrap() {
                Message::Binary(bytes) => break bytes,
                _ => continue,
            }
        };
        let (sealer, opener, code) = offer
            .finish(&link.r, &link.k, &answer)
            .expect("the computer proved it holds the pinned key");
        Self {
            socket,
            sealer,
            opener,
            next: 0,
            code,
            closed: false,
        }
    }

    /// Send a frame. A connection that has already gone is found out by the read that follows.
    async fn send(&mut self, frame: Frame) {
        let sealed = self.sealer.seal(frame.encode()).unwrap();
        let _ = self.socket.send(Message::Binary(sealed.into())).await;
    }

    /// The next frame. Nothing when none comes in time, or when the connection has ended —
    /// and `closed` says which.
    async fn frame(&mut self) -> Option<Frame> {
        loop {
            let message = tokio::time::timeout(SOON, self.socket.next()).await.ok()?;
            match message {
                Some(Ok(Message::Binary(bytes))) => {
                    return Frame::decode(&self.opener.open(bytes.to_vec()).ok()?);
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                    self.closed = true;
                    return None;
                }
                Some(Ok(_)) => continue,
            }
        }
    }

    async fn open(&mut self, method: &str, path: &str, token: Option<&str>, ws: bool) -> u32 {
        self.next += 1;
        let mut headers = vec![("content-type".to_string(), "application/json".to_string())];
        if let Some(token) = token {
            headers.push(("authorization".into(), format!("Bearer {token}")));
        }
        let open = Open {
            method: method.into(),
            path: path.into(),
            headers,
            ws,
        };
        let json = serde_json::to_vec(&open).unwrap();
        self.send(Frame::new(Kind::Open, self.next, json)).await;
        self.next
    }

    /// A whole request and its answer; `None` if the session ended instead.
    async fn request(
        &mut self,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: &str,
    ) -> Option<Answer> {
        let stream = self.open(method, path, token, false).await;
        if !body.is_empty() {
            self.send(Frame::new(Kind::Data, stream, body)).await;
        }
        self.send(Frame::new(Kind::End, stream, [])).await;
        let mut answer = Answer {
            status: 0,
            body: Vec::new(),
        };
        loop {
            let frame = self.frame().await?;
            if frame.stream != stream {
                continue;
            }
            match frame.kind {
                Kind::Head => {
                    answer.status = serde_json::from_slice::<Head>(&frame.payload).ok()?.status;
                }
                Kind::Data => {
                    let read = frame.payload.len() as u32;
                    answer.body.extend_from_slice(&frame.payload);
                    self.send(Frame::window(stream, read)).await;
                }
                Kind::End => return Some(answer),
                Kind::Reset => return None,
                _ => {}
            }
        }
    }

    /// Pair with the link's secret; returns the device token and id.
    async fn pair(&mut self, link: &Link, name: &str) -> (String, String) {
        let body = format!(r#"{{"code":"{}","device_name":"{name}"}}"#, link.s);
        let answer = self
            .request("POST", "/api/pair/complete", None, &body)
            .await
            .expect("an answer to pairing");
        assert_eq!(
            answer.status,
            200,
            "{}",
            String::from_utf8_lossy(&answer.body)
        );
        let paired = json(&String::from_utf8_lossy(&answer.body));
        (
            paired["token"].as_str().unwrap().to_string(),
            paired["device_id"].as_str().unwrap().to_string(),
        )
    }
}

/// Confirm a device on the computer, as the person does after comparing the two codes.
async fn confirm(g: &Gateway, device: &str) {
    let path = format!("/api/pair/devices/{device}/confirm");
    let (status, body) = app(g, "POST", path, "").await;
    assert_eq!(status, 200, "{body}");
}

/// The code the computer shows for a device that is waiting to be confirmed.
async fn shown(g: &Gateway, device: &str) -> serde_json::Value {
    let view = json(&app(g, "GET", "/api/gateway".into(), "").await.1);
    let devices = view["devices"].as_array().unwrap().clone();
    let found = devices.into_iter().find(|d| d["id"] == device);
    found.map(|d| d["confirm"].clone()).unwrap_or_default()
}

/// A gateway on the relay reach with one phone paired through it, and one project open.
async fn paired() -> (Shared, SocketAddr, Gateway, Phone, String, String, String) {
    let (state, addr) = relay().await;
    let mut g = gateway("relay", Some(addr));
    let port = daemon().await;
    let registry =
        serde_json::json!([{ "path": PROJECT_PATH, "port": port, "token": DAEMON_TOKEN }]);
    writeln!(g.tie, "{registry}").unwrap();
    let link = begin(&g).await;
    let mut phone = Phone::connect(addr, &link).await;
    let (token, device) = phone.pair(&link, "Test phone").await;
    // Both screens show the same code, and it is the session's own.
    assert_eq!(shown(&g, &device).await, phone.code.as_str());
    confirm(&g, &device).await;
    let list = phone
        .request("GET", "/api/projects", Some(&token), "")
        .await
        .unwrap();
    let id = json(&String::from_utf8_lossy(&list.body))[0]["id"]
        .as_str()
        .expect("the project is listed")
        .to_string();
    (state, addr, g, phone, token, device, id)
}

/// The rule every reach lives under: no way in until the person asks for a code, or a device is
/// paired — and for this reach the way in is a connection out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_dials_until_a_code_or_a_device() {
    let (state, addr) = relay().await;
    let g = gateway("relay", Some(addr));
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(
        state.lock().unwrap().dials,
        0,
        "dialled with nothing paired and no code"
    );
    assert_eq!(relay_state(&g).await["state"], "idle");

    begin(&g).await;
    assert_eq!(state.lock().unwrap().dials, 1);
    assert_eq!(relay_state(&g).await["state"], "connected");
    // No port for a phone anywhere: the gateway listens on its own loopback door and nothing else.
    let view = json(&app(&g, "GET", "/api/gateway".into(), "").await.1);
    assert!(view["listening"].is_null(), "{view}");

    let (status, _) = app(&g, "DELETE", "/api/pair/begin".into(), "").await;
    assert_eq!(status, 200);
    until("the connection closes when the code is cancelled", || {
        state.lock().unwrap().computer.is_none()
    })
    .await;
    assert_eq!(relay_state(&g).await["state"], "idle");
}

/// The whole of what a phone does, through the relay — and what the relay got to see of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_relayed_phone_does_everything_and_the_relay_reads_none_of_it() {
    let (state, _, g, mut phone, token, _, id) = paired().await;

    // Listed by name, never by path.
    let list = phone
        .request("GET", "/api/projects", Some(&token), "")
        .await
        .unwrap();
    let list = String::from_utf8_lossy(&list.body).into_owned();
    assert!(
        list.contains("storefront") && !list.contains("Secret Client"),
        "{list}"
    );

    // Forwarded to the project, as the app: the daemon's token, never the phone's.
    let path = format!("/p/{id}/api/state");
    let seen = phone.request("GET", &path, Some(&token), "").await.unwrap();
    assert_eq!(seen.status, 200);
    let seen = String::from_utf8_lossy(&seen.body).into_owned();
    assert_eq!(seen, format!("authorization=Bearer {DAEMON_TOKEN}"));

    // A turn's prompt goes up as a body.
    let path = format!("/p/{id}/api/chat/send");
    let body = format!(r#"{{"prompt":"{PROMPT}"}}"#);
    let sent = phone
        .request("POST", &path, Some(&token), &body)
        .await
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&sent.body),
        format!("got {}", body.len())
    );

    // A terminal: a real WebSocket, its title as text and its bytes as bytes.
    let path = format!("/p/{id}/api/term/ws");
    let stream = phone.open("GET", &path, Some(&token), true).await;
    let mut title = None;
    let mut echoed = None;
    let mut asked = false;
    while echoed.is_none() {
        let frame = phone.frame().await.expect("the socket stays up");
        if frame.stream != stream {
            continue;
        }
        match frame.kind {
            Kind::Head => {
                let head: Head = serde_json::from_slice(&frame.payload).unwrap();
                assert_eq!(head.status, 101);
            }
            Kind::Text => title = Some(String::from_utf8(frame.payload).unwrap()),
            Kind::Data => echoed = Some(frame.payload),
            _ => {}
        }
        if title.is_some() && !asked {
            asked = true;
            phone.send(Frame::new(Kind::Data, stream, "ls -la\n")).await;
        }
    }
    assert_eq!(title.as_deref(), Some("the title"));
    assert_eq!(echoed.unwrap(), b"ls -la\n");

    // Without a token, the same refusal as on any reach; and pairing is not forwardable.
    let refused = phone
        .request("GET", "/api/projects", None, "")
        .await
        .unwrap();
    assert_eq!(refused.status, 401);
    let path = format!("/p/{id}/api/pair/devices");
    let refused = phone.request("GET", &path, Some(&token), "").await.unwrap();
    assert_eq!(refused.status, 403);

    // And the relay, which carried all of it, can find none of it.
    let carried = state.lock().unwrap().carried.concat();
    assert!(
        carried.len() > 1000,
        "the relay carried almost nothing: the test proved nothing"
    );
    for secret in [
        token.as_str(),
        DAEMON_TOKEN,
        PROMPT,
        "storefront",
        "/api/",
        "authorization",
        "ls -la",
        "the title",
    ] {
        let found = carried
            .windows(secret.len())
            .any(|w| w == secret.as_bytes());
        assert!(!found, "the relay could read {secret:?}");
    }
    drop(g);
}

/// A relay that changes one bit of one frame ends that phone's session; nothing is acted on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_frame_the_relay_changes_ends_the_session() {
    let (state, _, _g, mut phone, token, _, _) = paired().await;
    state.lock().unwrap().tamper = true;
    let answer = phone
        .request("GET", "/api/projects", Some(&token), "")
        .await;
    assert!(
        answer.is_none(),
        "a request in a tampered session was answered"
    );
    assert!(phone.closed, "the session hung instead of ending");
}

/// A pairing link is useless to the relay: without the pinned key it cannot stand in for the
/// computer, so a phone refuses whoever answers with another.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_refuses_a_computer_that_is_not_the_one_it_pinned() {
    let (_state, addr) = relay().await;
    let g = gateway("relay", Some(addr));
    let link = begin(&g).await;
    let (offer, hello) = seal::Offer::new().unwrap();
    let url = format!("ws://{addr}/d/{}", link.r);
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    socket.send(Message::Binary(hello.into())).await.unwrap();
    let answer = loop {
        if let Message::Binary(bytes) = socket.next().await.unwrap().unwrap() {
            break bytes;
        }
    };
    let other = seal::Identity::from_pkcs8(&seal::Identity::generate().unwrap()).unwrap();
    assert!(
        offer
            .finish(&link.r, &other.fingerprint(), &answer)
            .is_err()
    );
}

/// A phone paired through the relay is nothing until the person says it is theirs: the link
/// that paired it opened a page the relay served, so pairing alone proves nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_can_do_nothing_until_it_is_confirmed_on_the_computer() {
    let (state, addr) = relay().await;
    let g = gateway("relay", Some(addr));
    let link = begin(&g).await;
    let mut phone = Phone::connect(addr, &link).await;
    let (token, device) = phone.pair(&link, "Unconfirmed").await;
    assert_eq!(phone.code.len(), 6);
    assert_eq!(shown(&g, &device).await, phone.code.as_str());
    let before = phone
        .request("GET", "/api/projects", Some(&token), "")
        .await
        .unwrap();
    assert_eq!(before.status, 401, "an unconfirmed phone was let in");
    // It keeps the connection up while it can still be confirmed.
    assert!(state.lock().unwrap().computer.is_some());
    confirm(&g, &device).await;
    assert!(shown(&g, &device).await.is_null());
    let after = phone
        .request("GET", "/api/projects", Some(&token), "")
        .await
        .unwrap();
    assert_eq!(after.status, 200);
}

/// Whoever redeems the link first — the relay, or someone who saw the QR — gets a device the
/// person is asked about, showing a code their own phone does not.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn someone_who_redeems_the_link_first_gains_nothing() {
    let (_state, addr) = relay().await;
    let g = gateway("relay", Some(addr));
    let link = begin(&g).await;
    let mut thief = Phone::connect(addr, &link).await;
    let mut owner = Phone::connect(addr, &link).await;
    let (stolen, device) = thief.pair(&link, "Your iPhone").await;

    // The owner's phone is told the link is spent, and shows a code of its own.
    let body = format!(r#"{{"code":"{}","device_name":"Mine"}}"#, link.s);
    let late = owner
        .request("POST", "/api/pair/complete", None, &body)
        .await
        .unwrap();
    assert_eq!(late.status, 403);
    assert_ne!(owner.code, thief.code, "two sessions showed one code");
    // What the computer asks about is the thief's session, so the codes do not match.
    assert_eq!(shown(&g, &device).await, thief.code.as_str());
    let used = thief
        .request("GET", "/api/projects", Some(&stolen), "")
        .await
        .unwrap();
    assert_eq!(used.status, 401, "a device nobody confirmed was let in");

    // "Not my phone": it is gone, and its token with it.
    let (status, _) = app(&g, "DELETE", format!("/api/pair/devices/{device}"), "").await;
    assert_eq!(status, 200);
    let after = thief
        .request("GET", "/api/projects", Some(&stolen), "")
        .await;
    assert!(after.is_none_or(|a| a.status == 401));
}

/// Knowing where a computer is on the relay must not be enough to cancel its pairing: a link's
/// secret is not burned by wrong guesses, as six digits are.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrong_guesses_through_the_relay_do_not_spend_the_link() {
    let (_state, addr) = relay().await;
    let g = gateway("relay", Some(addr));
    let link = begin(&g).await;
    let mut stranger = Phone::connect(addr, &link).await;
    for _ in 0..8 {
        let wrong = r#"{"code":"00000000000000000000000000000000"}"#;
        let answer = stranger
            .request("POST", "/api/pair/complete", None, wrong)
            .await
            .unwrap();
        assert_eq!(answer.status, 403);
    }
    let mut phone = Phone::connect(addr, &link).await;
    let (_, device) = phone.pair(&link, "Still pairs").await;
    assert_eq!(shown(&g, &device).await, phone.code.as_str());
}

/// Changing the reach throws away a code made for the old one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_code_does_not_outlive_the_reach_it_was_made_for() {
    let (_state, addr) = relay().await;
    let g = gateway("relay", Some(addr));
    begin(&g).await;
    let (status, body) = app(&g, "POST", "/api/reach".into(), r#"{"reach":"lan"}"#).await;
    assert_eq!(status, 200);
    assert_eq!(json(&body)["pending"], false, "{body}");
}

/// The paid plan is the relay's to refuse, and a refusal is a sentence, not a timeout.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_plan_is_a_named_reason() {
    let (state, addr) = relay().await;
    state.lock().unwrap().refuse = Some("no-plan");
    let g = gateway("relay", Some(addr));
    let (status, body) = app(&g, "POST", "/api/pair/begin".into(), "").await;
    assert_eq!(status, 503);
    assert!(body.contains("isn't on a paid plan"), "{body}");
    let relay = relay_state(&g).await;
    // The code was abandoned, so the connection is no longer wanted: nothing keeps asking.
    assert!(
        relay["state"] == "refused" || relay["state"] == "idle",
        "{relay}"
    );
    let view = json(&app(&g, "GET", "/api/gateway".into(), "").await.1);
    assert_eq!(
        view["pending"], false,
        "a code was left pending behind a refusal"
    );
}

/// A relay that goes away is dialled again with no click, and the app is told in between.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dropped_relay_is_redialled() {
    let (state, _, g, mut phone, token, _, _) = paired().await;
    assert_eq!(state.lock().unwrap().dials, 1);
    // The relay loses the computer.
    let hangup = state.lock().unwrap().hangup.clone();
    hangup.notify_one();
    until("the gateway dials again", || {
        state.lock().unwrap().dials == 2
    })
    .await;
    until_state(&g, "connected").await;
    // The old session went with the old connection; the phone must connect again.
    assert!(
        phone
            .request("GET", "/api/projects", Some(&token), "")
            .await
            .is_none()
    );
    assert!(phone.closed, "the old session hung instead of ending");
}

/// Revoke means the next request, on this reach as on the others.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_revoked_phone_is_refused_and_the_last_revoke_hangs_up() {
    let (state, addr, g, mut first, token, device, _) = paired().await;
    // A second phone, so revoking the first leaves a reason to stay connected.
    let link = begin(&g).await;
    let mut second = Phone::connect(addr, &link).await;
    let (other_token, other_device) = second.pair(&link, "Second phone").await;
    confirm(&g, &other_device).await;

    let (status, _) = app(&g, "DELETE", format!("/api/pair/devices/{device}"), "").await;
    assert_eq!(status, 200);
    // Revoking cuts every stream; a phone still paired simply asks again.
    let after = first
        .request("GET", "/api/projects", Some(&token), "")
        .await;
    assert!(
        after.is_none_or(|a| a.status == 401),
        "a revoked phone was answered"
    );
    let mut again = Phone::connect(addr, &link).await;
    let still = again
        .request("GET", "/api/projects", Some(&other_token), "")
        .await
        .unwrap();
    assert_eq!(still.status, 200);
    let gone = again
        .request("GET", "/api/projects", Some(&token), "")
        .await
        .unwrap();
    assert_eq!(gone.status, 401);

    let (status, _) = app(
        &g,
        "DELETE",
        format!("/api/pair/devices/{other_device}"),
        "",
    )
    .await;
    assert_eq!(status, 200);
    until("the last revoke ends the connection", || {
        state.lock().unwrap().computer.is_none()
    })
    .await;
}

/// The relay says how many phones there are, and must not be believed past the limit: one that
/// announces thousands gets them refused, not a session each.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_relay_cannot_make_the_computer_hold_phones_without_end() {
    let (state, addr) = relay().await;
    let g = gateway("relay", Some(addr));
    begin(&g).await;
    let (closes, mut refused) = mpsc::unbounded_channel();
    {
        let mut relay = state.lock().unwrap();
        relay.refusals = Some(closes);
        let computer = relay.computer.as_ref().expect("the computer is connected");
        for channel in 1000..1040u32 {
            let _ = computer.send(Message::Text(format!(r#"{{"open":{channel}}}"#).into()));
        }
    }
    // Eight are held; the rest are let go at once, without waiting for anything.
    let mut let_go = 0;
    while tokio::time::timeout(Duration::from_secs(2), refused.recv())
        .await
        .is_ok_and(|c| c.is_some())
    {
        let_go += 1;
    }
    assert_eq!(let_go, 32, "phones past the limit were kept");
    // And the gateway is still itself afterwards.
    assert_eq!(relay_state(&g).await["state"], "connected");
}

/// A build with no relay configured — every release build today — has no such reach at all.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_relay_there_is_no_such_reach() {
    let g = gateway("relay", None);
    let view = json(&app(&g, "GET", "/api/gateway".into(), "").await.1);
    assert_eq!(
        view["reach"], "off",
        "a stored choice of the relay was honoured without one"
    );
    assert!(view["relay"].is_null(), "{view}");
    let (status, _) = app(&g, "POST", "/api/reach".into(), r#"{"reach":"relay"}"#).await;
    assert_eq!(status, 400);
    let (status, _) = app(&g, "POST", "/api/pair/begin".into(), "").await;
    assert_eq!(status, 409);
}

/// The account's key can do whatever the account can, so where it goes is pinned: to the relay
/// in a header when the computer dials, and nowhere a phone or a log line could pick it up.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_account_key_goes_to_the_relay_in_a_header_and_nowhere_else() {
    let (state, _, g, mut phone, token, id, _) = paired().await;
    let seen = phone
        .request("GET", &format!("/p/{id}/api/state"), Some(&token), "")
        .await
        .unwrap();
    {
        let relay = state.lock().unwrap();
        assert_eq!(relay.accounts, [Some(ACCOUNT_KEY.to_string())]);
        let key = ACCOUNT_KEY.as_bytes();
        let holds = |bytes: &[u8]| bytes.windows(key.len()).any(|w| w == key);
        assert!(
            !relay.addresses.iter().any(|a| holds(a.as_bytes())),
            "in the address"
        );
        assert!(
            !relay.carried.iter().any(|c| holds(c)),
            "in what a phone is sent"
        );
        assert!(!holds(&seen.body), "in an answer to a phone");
        assert!(
            !relay.said.iter().any(|t| holds(t.as_bytes())),
            "said before a re-check was due"
        );
    }
    let view = app(&g, "GET", "/api/gateway".into(), "").await.1;
    assert!(
        !view.contains(ACCOUNT_KEY),
        "in what the app is shown: {view}"
    );
    assert_eq!(json(&view)["account"]["state"], "signed-in");
}

/// Nobody signed in: the relay is not asked at all, and the person is told what to do.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_nobody_signed_in_nothing_is_dialled() {
    let (state, addr) = relay().await;
    let g = gateway_as("relay", Some(addr), None, NOWHERE);
    let view = json(&app(&g, "GET", "/api/gateway".into(), "").await.1);
    assert_eq!(view["account"]["state"], "signed-out");
    let (status, body) = app(&g, "POST", "/api/pair/begin".into(), "").await;
    assert_eq!(status, 503);
    assert!(body.contains("Sign in to Oya"), "{body}");
    assert_eq!(state.lock().unwrap().accounts.len(), 0, "it dialled");
}

/// A stand-in for oyabrowser.com that plays the person too: asked for the sign-in page, it sends
/// "the browser" back to the app's callback with a code, then answers the claim and whoami.
async fn oya(state_sent_back: Option<&'static str>) -> String {
    use axum::{
        Json, Router,
        extract::Query,
        routing::{get, post},
    };
    let dashboard = move |Query(q): Query<HashMap<String, String>>| async move {
        assert_eq!(q["connect"], "desktop");
        let state = state_sent_back
            .map(str::to_string)
            .unwrap_or(q["state"].clone());
        let back = format!("{}?code=one-use-code&state={state}", q["callback"]);
        tokio::spawn(async move { reqwest::get(back).await.map(|r| r.status()) });
        "signing you in"
    };
    let claim = |Json(body): Json<serde_json::Value>| async move {
        assert_eq!(body["code"], "one-use-code");
        Json(serde_json::json!({ "apiKey": "the-key-oya-issued-0123456789", "persona": {} }))
    };
    let whoami =
        || async { Json(serde_json::json!({ "email": "person@oya.test", "plan": "developer" })) };
    let app = Router::new()
        .route("/dashboard", get(dashboard))
        .route("/api/pairing/claim", post(claim))
        .route("/api/auth/whoami", get(whoami));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    format!("http://{addr}")
}

async fn account_until(g: &Gateway, wanted: &str) -> serde_json::Value {
    let deadline = tokio::time::Instant::now() + SOON;
    loop {
        let account = json(&app(g, "GET", "/api/gateway".into(), "").await.1)["account"].clone();
        if account["state"] == wanted {
            return account;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "never {wanted}: {account}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Sign in as the app does it: the browser goes to oyabrowser.com and comes back, the code is
/// exchanged, and from then on the relay is shown the key that was issued.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn signing_in_through_the_browser_is_what_lets_the_relay_be_dialled() {
    let (state, addr) = relay().await;
    let g = gateway_as("relay", Some(addr), None, &oya(None).await);
    let (status, body) = app(&g, "POST", "/api/account/sign-in".into(), "").await;
    assert_eq!(status, 200, "{body}");
    let account = account_until(&g, "signed-in").await;
    assert_eq!(account["email"], "person@oya.test");
    assert!(
        !account.to_string().contains("the-key-oya-issued"),
        "{account}"
    );
    begin(&g).await;
    let presented = state.lock().unwrap().accounts.clone();
    assert_eq!(
        presented,
        [Some("the-key-oya-issued-0123456789".to_string())]
    );
}

/// A return that is not this sign-in's own does not end it, and cancelling does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_return_with_the_wrong_state_signs_nobody_in() {
    let (_, addr) = relay().await;
    let wrong = "0000000000000000000000000000000000000000000000000000000000000000";
    let g = gateway_as("relay", Some(addr), None, &oya(Some(wrong)).await);
    app(&g, "POST", "/api/account/sign-in".into(), "").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let account = account_until(&g, "signing-in").await;
    assert!(account["email"].is_null());
    let (status, body) = app(&g, "DELETE", "/api/account/sign-in".into(), "").await;
    assert_eq!(status, 200);
    assert_eq!(json(&body)["account"]["state"], "signed-out");
}

/// Signing out ends the connection now, and the phone's pairing is still there afterwards.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn signing_out_hangs_up_and_keeps_the_pairing() {
    let (state, _, g, _phone, _, _, _) = paired().await;
    let (status, body) = app(&g, "DELETE", "/api/account".into(), "").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(json(&body)["account"]["state"], "signed-out");
    until("the relay lost the computer", || {
        state.lock().unwrap().computer.is_none()
    })
    .await;
    let deadline = tokio::time::Instant::now() + SOON;
    loop {
        let relay = relay_state(&g).await;
        if relay["state"] == "refused" && relay["reason"] == "signed-out" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "never signed out: {relay}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let view = json(&app(&g, "GET", "/api/gateway".into(), "").await.1);
    assert_eq!(view["devices"].as_array().unwrap().len(), 1, "{view}");
    assert_eq!(
        state.lock().unwrap().dials,
        1,
        "it dialled again with no key"
    );
}

/// A plan the relay could not ask about is said as that, never as a plan that is missing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_plan_that_could_not_be_checked_is_not_called_unpaid() {
    let (state, addr) = relay().await;
    state.lock().unwrap().refuse = Some("unchecked");
    let g = gateway("relay", Some(addr));
    let (status, body) = app(&g, "POST", "/api/pair/begin".into(), "").await;
    assert_eq!(status, 503);
    assert!(body.contains("Couldn't check your Oya plan"), "{body}");
    assert!(!body.contains("paid plan"), "{body}");
}

/// The same pairing against the real relay Worker, run by `make relay-e2e` with `wrangler dev`
/// up: the stand-in above speaks the Worker's protocol, and this is what says it still does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the relay Worker running: `make relay-e2e`"]
async fn the_real_relay_carries_a_paired_phone() {
    let addr: SocketAddr = std::env::var("KEEL_RELAY_E2E")
        .expect("KEEL_RELAY_E2E=127.0.0.1:<port> of a running relay")
        .parse()
        .expect("an address");
    let mut g = gateway("relay", Some(addr));
    let port = daemon().await;
    let registry =
        serde_json::json!([{ "path": PROJECT_PATH, "port": port, "token": DAEMON_TOKEN }]);
    writeln!(g.tie, "{registry}").unwrap();
    let link = begin(&g).await;
    let mut phone = Phone::connect(addr, &link).await;
    let (token, device) = phone.pair(&link, "Real relay phone").await;
    confirm(&g, &device).await;
    let list = phone
        .request("GET", "/api/projects", Some(&token), "")
        .await
        .unwrap();
    let list = String::from_utf8_lossy(&list.body).into_owned();
    assert!(list.contains("storefront"), "{list}");
    let id = json(&list)[0]["id"].as_str().unwrap().to_string();
    let seen = phone
        .request("GET", &format!("/p/{id}/api/state"), Some(&token), "")
        .await
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&seen.body),
        format!("authorization=Bearer {DAEMON_TOKEN}")
    );
    // The heartbeat is answered by the Worker without waking its object: still connected.
    assert_eq!(relay_state(&g).await["state"], "connected");
    // The last revoke hangs up, and the relay then tells a phone the computer is offline.
    let (status, _) = app(&g, "DELETE", format!("/api/pair/devices/{device}"), "").await;
    assert_eq!(status, 200);
    until_state(&g, "idle").await;
    let url = format!("ws://{addr}/d/{}", link.r);
    let (mut late, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let closed = tokio::time::timeout(SOON, late.next())
        .await
        .expect("a close");
    assert!(
        matches!(closed, Some(Ok(Message::Close(Some(frame)))) if u16::from(frame.code) == 4404)
    );
}

/// The phone page's own code (`relay/phone`), run in node, pairs through the real Worker with
/// this gateway: the two implementations of the exchange agree end to end, the page shows the
/// code the computer shows, and it is let in only once that code is confirmed here.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the relay Worker running: `make relay-e2e`"]
async fn the_page_pairs_through_the_real_relay() {
    let addr: SocketAddr = std::env::var("KEEL_RELAY_E2E")
        .expect("KEEL_RELAY_E2E=127.0.0.1:<port> of a running relay")
        .parse()
        .expect("an address");
    let mut g = gateway("relay", Some(addr));
    let port = daemon().await;
    let registry =
        serde_json::json!([{ "path": PROJECT_PATH, "port": port, "token": DAEMON_TOKEN }]);
    writeln!(g.tie, "{registry}").unwrap();
    let link = begin(&g).await;
    let scratch = tempfile::tempdir().unwrap();
    let code_file = scratch.path().join("code");
    let fragment = format!("v=2&r={}&k={}&s={}&n=Test", link.r, link.k, link.s);
    let mut page = std::process::Command::new("pnpm")
        .args(["exec", "vitest", "run", "--project", "phone", "e2e"])
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../relay"))
        .env("KEEL_E2E_LINK", format!("ws://{addr}#{fragment}"))
        .env("KEEL_E2E_CODE_FILE", &code_file)
        .spawn()
        .expect("pnpm, to run the page's code");
    // Longer than `SOON`: this wait includes starting node and the test runner.
    for _ in 0..600 {
        if code_file.exists() || page.try_wait().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(code_file.exists(), "the page never showed a code");
    let on_the_phone = std::fs::read_to_string(&code_file).unwrap();
    let view = json(&app(&g, "GET", "/api/gateway".into(), "").await.1);
    let device = view["devices"][0].clone();
    assert_eq!(
        device["confirm"], on_the_phone,
        "the two screens disagree: {view}"
    );
    confirm(&g, device["id"].as_str().unwrap()).await;
    let done = tokio::task::spawn_blocking(move || page.wait()).await;
    assert!(done.unwrap().unwrap().success(), "the page did not get in");
}
