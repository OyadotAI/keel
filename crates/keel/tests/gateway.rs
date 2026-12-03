//! The gateway's promises, checked against the real binary.
//!
//! The gateway is the only thing of Keel's a network can reach, so what it refuses matters more
//! than what it does. Each test starts `keel gateway` the way the app does — the token and the
//! open projects down its stdin — with a home of its own, and stands a loopback address in for
//! "the network" (`--outer`), because a test machine may have none. A few lines of TCP stand in
//! for a project's daemon and for the phone, so this runs on every platform with no shell.

#[path = "support/ports.rs"]
mod ports;
use ports::free_port;

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

/// What the app writes first down the gateway's stdin.
const APP_TOKEN: &str = "gateway-test-app-token-0123456789abcdef0123";
/// What the app gave the stand-in daemon. A phone must never see it, and the daemon must.
const DAEMON_TOKEN: &str = "daemon-token-0123456789abcdef0123456789abcd";
/// Where the stand-in project "is". A phone must never be told.
const PROJECT_PATH: &str = "/Users/someone/Secret Client/storefront";

const SOON: Duration = Duration::from_secs(8);

struct Gateway {
    child: Child,
    /// Held open for the gateway's life; letting go of it is the app going away.
    tie: Option<ChildStdin>,
    local: SocketAddr,
    outer: SocketAddr,
    _home: tempfile::TempDir,
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Start a gateway whose stored reach is `bind` (`loopback`, `lan` or `tailscale`).
///
/// A free port is only free until somebody takes it, and these tests run side by side: the
/// gateway can lose its port to another test between being given it and binding it. So a start
/// counts only when *this* gateway answers on it; otherwise it is started again on another.
fn gateway(bind: &str, extra: &[&str]) -> Gateway {
    for _ in 0..8 {
        if let Some(gateway) = start(bind, extra) {
            return gateway;
        }
    }
    panic!("the gateway never came up on a port of its own");
}

fn start(bind: &str, extra: &[&str]) -> Option<Gateway> {
    let home = tempfile::tempdir().expect("a home");
    let keel = home.path().join(".keel");
    std::fs::create_dir_all(&keel).unwrap();
    std::fs::write(keel.join("state.json"), format!(r#"{{"bind":"{bind}"}}"#)).unwrap();
    // A page of the test's own, so this suite needs nothing the page's toolchain builds.
    let page = home.path().join("phone");
    std::fs::create_dir_all(page.join("assets")).unwrap();
    let html = r#"<!doctype html><div id="app"></div><script type="module" src="/assets/app-TEST.js"></script>"#;
    std::fs::write(page.join("pair.html"), html).unwrap();
    std::fs::write(page.join("assets/app-TEST.js"), "// the page").unwrap();
    let local = SocketAddr::from(([127, 0, 0, 1], free_port()));
    let outer = SocketAddr::from(([127, 0, 0, 1], free_port()));
    let mut child = Command::new(env!("CARGO_BIN_EXE_keel"))
        .args(["gateway", "--port", &local.port().to_string()])
        .args(["--outer", &outer.to_string()])
        .args(extra)
        .env("KEEL_HOME", home.path())
        .env("KEEL_PHONE_PAGE", &page)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        // Set `KEEL_TEST_STDERR` to see why a gateway under test went away.
        .stderr(match std::env::var_os("KEEL_TEST_STDERR") {
            Some(_) => Stdio::inherit(),
            None => Stdio::null(),
        })
        .spawn()
        .expect("the gateway starts");
    let mut tie = child.stdin.take().expect("a stdin to hold");
    writeln!(tie, "{APP_TOKEN}").expect("the token goes over");
    let mut gateway = Gateway {
        child,
        tie: Some(tie),
        local,
        outer,
        _home: home,
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        // Gone already: it lost the port.
        if let Some(status) = gateway.child.try_wait().ok().flatten() {
            if std::env::var_os("KEEL_TEST_STDERR").is_some() {
                eprintln!("GATEWAY on {local} exited at start: {status}");
            }
            return None;
        }
        let up = TcpStream::connect(local).is_ok();
        if up && http(local, "GET", "/api/gateway", Some(APP_TOKEN), "").0 == 200 {
            return Some(gateway);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

/// One request, read to the end. Returns the status and everything after the head.
fn http(
    to: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: &str,
) -> (u16, String) {
    let mut socket = match TcpStream::connect(to) {
        Ok(socket) => socket,
        // No answer at all is status 0: an assertion on the status then says what was expected,
        // and a gateway still starting is simply asked again.
        Err(_) => return (0, String::new()),
    };
    // A socket the other side has already reset refuses the setting; the read then says so.
    let _ = socket.set_read_timeout(Some(Duration::from_secs(40)));
    let auth = token
        .map(|t| format!("Authorization: Bearer {t}\r\n"))
        .unwrap_or_default();
    write!(
        socket,
        "{method} {path} HTTP/1.1\r\nHost: {to}\r\n{auth}Content-Type: application/json\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let mut answer = String::new();
    let _ = socket.read_to_string(&mut answer);
    let status = answer
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let rest = answer.split_once("\r\n\r\n").map(|(_, b)| b.to_string());
    (status, rest.unwrap_or_default())
}

fn app(g: &Gateway, method: &str, path: &str, body: &str) -> (u16, String) {
    http(g.local, method, path, Some(APP_TOKEN), body)
}

fn json(text: &str) -> serde_json::Value {
    serde_json::from_str(text).unwrap_or_else(|e| panic!("not JSON ({e}): {text}"))
}

fn listening(at: SocketAddr) -> bool {
    let open = TcpStream::connect_timeout(&at, Duration::from_millis(300)).is_ok();
    // Set `KEEL_TEST_PORTS` to see who holds a port a test found open.
    if open && std::env::var_os("KEEL_TEST_PORTS").is_some() {
        let who = Command::new("lsof")
            .args(["-nP", &format!("-iTCP:{}", at.port())])
            .output();
        let who = who.map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
        eprintln!(
            "OPEN {at} (asked by pid {}):\n{}",
            std::process::id(),
            who.unwrap_or_default()
        );
    }
    open
}

fn wait_until(what: &str, mut holds: impl FnMut() -> bool) {
    let deadline = Instant::now() + SOON;
    while !holds() {
        assert!(Instant::now() < deadline, "never happened: {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Ask for a code as the app does, and return it.
fn begin(g: &Gateway) -> String {
    let (status, body) = app(g, "POST", "/api/pair/begin", "");
    assert_eq!(status, 200, "{body}");
    let begun = json(&body);
    let url = begun["url"].as_str().unwrap();
    assert!(
        url.starts_with("http://") && url.contains("/pair#v=1&c="),
        "{url}"
    );
    assert!(
        url.starts_with(&format!("http://127.0.0.1:{}/pair#", g.outer.port())),
        "{url}"
    );
    assert!(begun["svg"].as_str().unwrap().contains("<svg"));
    begun["code"].as_str().unwrap().to_string()
}

/// Pair a phone as one would: redeem a fresh code on the network side. Returns (token, device id).
fn pair(g: &Gateway) -> (String, String) {
    let code = begin(g);
    let body = format!(r#"{{"code":"{code}","device_name":"Test phone"}}"#);
    let (status, answer) = http(g.outer, "POST", "/api/pair/complete", None, &body);
    assert_eq!(status, 200, "{answer}");
    let paired = json(&answer);
    (
        paired["token"].as_str().unwrap().to_string(),
        paired["device_id"].as_str().unwrap().to_string(),
    )
}

/// A few lines of TCP standing in for a project's daemon. `/ws` upgrades, says what it was sent
/// and then echoes; `/stream` sends one event and stays open; anything else answers with the
/// request it received, so a test can read what the gateway forwarded.
fn daemon() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a daemon port");
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for socket in listener.incoming().flatten() {
            std::thread::spawn(move || serve_one(socket));
        }
    });
    port
}

fn read_head(socket: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") && matches!(socket.read(&mut byte), Ok(1)) {
        head.push(byte[0]);
    }
    String::from_utf8_lossy(&head).into_owned()
}

fn serve_one(mut socket: TcpStream) {
    let head = read_head(&mut socket);
    let path = head.split(' ').nth(1).unwrap_or_default().to_string();
    if path.starts_with("/ws") {
        let _ = write!(
            socket,
            "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
             Sec-WebSocket-Protocol: keel\r\n\r\n{head}--END--"
        );
        let mut buf = [0u8; 256];
        while let Ok(n) = socket.read(&mut buf) {
            if n == 0 || socket.write_all(&buf[..n]).is_err() {
                break;
            }
        }
    } else if path.starts_with("/stream") {
        let _ = write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\
             Transfer-Encoding: chunked\r\n\r\n9\r\ndata: hi\n\r\n"
        );
        // Open until the other side goes, as an event stream is.
        let mut buf = [0u8; 16];
        while matches!(socket.read(&mut buf), Ok(n) if n > 0) {}
    } else {
        let _ = write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{head}",
            head.len()
        );
    }
}

/// Tell the gateway one project is open, as the app does, and return its id once it is listed.
fn register(g: &mut Gateway, token: &str) -> String {
    let port = daemon();
    let line = serde_json::json!([{ "path": PROJECT_PATH, "port": port, "token": DAEMON_TOKEN }]);
    writeln!(g.tie.as_mut().expect("stdin"), "{line}").expect("the registry goes over");
    let mut id = String::new();
    wait_until("the project is listed", || {
        let (_, body) = http(g.outer, "GET", "/api/projects", Some(token), "");
        id = json(&body)[0]["id"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        !id.is_empty()
    });
    id
}

/// The agent runs on loopback. Loopback alone must not be enough to pair it a phone.
#[test]
fn loopback_without_the_app_token_cannot_begin_or_list() {
    let g = gateway("lan", &[]);
    for (method, path) in [
        ("POST", "/api/pair/begin"),
        ("DELETE", "/api/pair/begin"),
        ("GET", "/api/gateway"),
        ("POST", "/api/reach"),
        ("DELETE", "/api/pair/devices/abc"),
    ] {
        let (status, _) = http(g.local, method, path, None, "{}");
        assert_eq!(
            status, 403,
            "{method} {path} answered without the app's token"
        );
        let (status, _) = http(g.local, method, path, Some("not-the-app-token"), "{}");
        assert_eq!(status, 403, "{method} {path} answered a wrong token");
    }
    let (status, body) = app(&g, "GET", "/api/gateway", "");
    assert_eq!(status, 200);
    assert_eq!(json(&body)["reach"], "lan");
    assert!(
        !listening(g.outer),
        "listening with nothing paired and no code"
    );
}

/// The amended rule 10: the port exists for a code the person asked for, and not after it.
#[test]
fn the_port_opens_on_begin_and_closes_at_expiry() {
    let g = gateway("lan", &["--code-seconds", "1"]);
    assert!(!listening(g.outer));
    begin(&g);
    assert!(
        listening(g.outer),
        "a code was shown for a port that is not open"
    );
    wait_until("the port closes when the code expires", || {
        !listening(g.outer)
    });
    let (_, body) = app(&g, "GET", "/api/gateway", "");
    assert!(json(&body)["listening"].is_null(), "{body}");
}

/// Closing the dialog closes the port, rather than leaving it open for the rest of two minutes.
#[test]
fn the_port_closes_when_pairing_is_cancelled() {
    let g = gateway("lan", &[]);
    let code = begin(&g);
    assert!(listening(g.outer));
    let (status, _) = app(&g, "DELETE", "/api/pair/begin", "");
    assert_eq!(status, 200);
    assert!(!listening(g.outer), "still listening after Cancel");
    // And the code went with it: opening the port again must not make it redeemable.
    let fresh = begin(&g);
    if fresh != code {
        let body = format!(r#"{{"code":"{code}"}}"#);
        let (status, _) = http(g.outer, "POST", "/api/pair/complete", None, &body);
        assert_eq!(status, 403, "a cancelled code was redeemed");
    }
}

/// With the reach off there is no code and no port, whatever is asked.
#[test]
fn reach_off_gives_no_code_and_no_port() {
    let g = gateway("loopback", &[]);
    let (status, body) = app(&g, "POST", "/api/pair/begin", "");
    assert_eq!(status, 409, "{body}");
    assert!(!listening(g.outer));
    // Choosing a reach takes effect at once, with no restart.
    let (status, body) = app(&g, "POST", "/api/reach", r#"{"reach":"lan"}"#);
    assert_eq!(status, 200, "{body}");
    assert_eq!(json(&body)["reach"], "lan");
    begin(&g);
    assert!(listening(g.outer));
    let (status, _) = app(&g, "POST", "/api/reach", r#"{"reach":"off"}"#);
    assert_eq!(status, 200);
    assert!(!listening(g.outer), "still listening with the reach off");
    let (status, _) = app(&g, "POST", "/api/reach", r#"{"reach":"everywhere"}"#);
    assert_eq!(status, 400);
}

/// A million codes are only a million if they cannot all be tried.
#[test]
fn a_code_is_burned_by_five_wrong_guesses() {
    let g = gateway("lan", &[]);
    let code = begin(&g);
    let wrong = if code == "000000" { "000001" } else { "000000" };
    for _ in 0..5 {
        let body = format!(r#"{{"code":"{wrong}"}}"#);
        let (status, _) = http(g.outer, "POST", "/api/pair/complete", None, &body);
        assert_eq!(status, 403);
    }
    // A burned code is no reason to stay open, or to keep showing it. The right code then
    // meets a closed port — or, if it gets in first, a refusal.
    if let Ok(mut socket) = TcpStream::connect(g.outer) {
        let body = format!(r#"{{"code":"{code}"}}"#);
        let _ = write!(
            socket,
            "POST /api/pair/complete HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let mut answer = String::new();
        let _ = socket.read_to_string(&mut answer);
        assert!(
            !answer.starts_with("HTTP/1.1 200"),
            "the right code still worked after five wrong ones"
        );
    }
    wait_until("a burned code closes the port", || !listening(g.outer));
    let (_, body) = app(&g, "GET", "/api/gateway", "");
    assert_eq!(json(&body)["pending"], false, "{body}");
}

/// What a paired phone can do, and the edges of it.
#[test]
fn a_paired_phone_reaches_an_open_project_and_nothing_else() {
    let mut g = gateway("lan", &[]);
    let (token, _) = pair(&g);

    // A code is single use.
    assert!(
        listening(g.outer),
        "the port closed although a device is paired"
    );
    let id = register(&mut g, &token);

    // Unpaired: nothing but the pairing call.
    for path in ["/api/projects", &format!("/p/{id}/api/state")] {
        let (status, _) = http(g.outer, "GET", path, None, "");
        assert_eq!(status, 401, "{path} answered an unpaired device");
        let (status, _) = http(g.outer, "GET", path, Some("0000"), "");
        assert_eq!(status, 401, "{path} answered a wrong token");
    }

    // The list names the project and never where it is.
    let (status, list) = http(g.outer, "GET", "/api/projects", Some(&token), "");
    assert_eq!(status, 200);
    assert_eq!(json(&list)[0]["name"], "storefront");
    assert!(
        !list.contains("Secret Client"),
        "a path reached the phone: {list}"
    );
    assert!(
        !list.contains(DAEMON_TOKEN) && !list.contains("port"),
        "{list}"
    );

    // Forwarded: the daemon sees its app's token and never the phone's.
    let path = format!("/p/{id}/api/state?lane=one%20two");
    let (status, seen) = http(g.outer, "GET", &path, Some(&token), "");
    assert_eq!(status, 200, "{seen}");
    let seen = seen.to_lowercase();
    assert!(seen.starts_with("get /api/state?lane=one%20two "), "{seen}");
    assert!(
        seen.contains(&format!("authorization: bearer {DAEMON_TOKEN}")),
        "{seen}"
    );
    assert!(!seen.contains(&token), "the phone's token reached a daemon");
    assert!(seen.contains("host: 127.0.0.1:"), "{seen}");

    // Not open, and not forwardable.
    let (status, _) = http(
        g.outer,
        "GET",
        "/p/0000000000000000/api/state",
        Some(&token),
        "",
    );
    assert_eq!(status, 404);
    for path in ["/api/pair/devices", "/api/pair/begin", "/api/pair/complete"] {
        let (status, _) = http(
            g.outer,
            "POST",
            &format!("/p/{id}{path}"),
            Some(&token),
            "{}",
        );
        assert_eq!(status, 403, "{path} was forwarded to a daemon");
    }

    // The app's routes are not on the network side at all, token or not.
    for (method, path) in [
        ("POST", "/api/pair/begin"),
        ("GET", "/api/gateway"),
        ("POST", "/api/reach"),
        ("DELETE", "/api/pair/devices/abc"),
    ] {
        let (status, _) = http(g.outer, method, path, Some(&token), "{}");
        assert!(
            status == 404 || status == 405,
            "{method} {path} gave {status}"
        );
        let (status, _) = http(g.outer, method, path, Some(APP_TOKEN), "{}");
        assert_eq!(status, 401, "the app's token worked from the network");
    }
}

/// Revoke means now: the next request, the stream already open, and the port if it was the last.
#[test]
fn revoking_ends_the_phones_stream_and_the_last_revoke_closes_the_port() {
    let mut g = gateway("lan", &[]);
    let (token, device) = pair(&g);
    let id = register(&mut g, &token);

    let mut stream = TcpStream::connect(g.outer).unwrap();
    stream.set_read_timeout(Some(SOON)).unwrap();
    write!(
        stream,
        "GET /p/{id}/stream HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token}\r\n\r\n",
        g.outer
    )
    .unwrap();
    let mut seen = Vec::new();
    let mut buf = [0u8; 512];
    while !String::from_utf8_lossy(&seen).contains("data: hi") {
        let n = stream.read(&mut buf).expect("the stream arrives");
        assert!(n > 0, "the stream ended before its first event");
        seen.extend_from_slice(&buf[..n]);
    }

    let (status, body) = app(&g, "DELETE", &format!("/api/pair/devices/{device}"), "");
    assert_eq!(status, 200, "{body}");
    assert_eq!(json(&body)["devices"].as_array().unwrap().len(), 0);

    // The open stream ends: end of file, not a timeout.
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) => panic!("a revoked phone's stream stayed open: {e}"),
        }
    }
    wait_until("the last revoke closes the port", || !listening(g.outer));
}

/// "Off: nothing outside this computer can connect" must be true of a request already half sent.
#[test]
fn a_request_parked_before_the_reach_goes_off_is_not_served_after() {
    let mut g = gateway("lan", &[]);
    let (token, _) = pair(&g);
    let id = register(&mut g, &token);

    let mut parked = TcpStream::connect(g.outer).unwrap();
    parked.set_read_timeout(Some(SOON)).unwrap();
    write!(
        parked,
        "GET /p/{id}/api/state HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\n"
    )
    .unwrap();
    std::thread::sleep(Duration::from_millis(200));

    let (status, _) = app(&g, "POST", "/api/reach", r#"{"reach":"off"}"#);
    assert_eq!(status, 200);
    let _ = parked.write_all(b"\r\n");
    let mut answer = String::new();
    let _ = parked.read_to_string(&mut answer);
    assert!(
        answer.is_empty(),
        "served after the reach went off: {answer}"
    );
}

/// A peer with no token must not be able to hold the gateway's connections, or the app's door.
#[test]
fn half_sent_requests_are_dropped_and_never_reach_the_apps_door() {
    let g = gateway("lan", &[]);
    pair(&g);
    // More than the listener serves at once, none of them ever finishing its head.
    let held: Vec<TcpStream> = (0..80)
        .filter_map(|_| TcpStream::connect(g.outer).ok())
        .map(|mut s| {
            let _ = s.write_all(b"GET /api/projects HTTP/1.1\r\nHost: x\r\n");
            s
        })
        .collect();
    assert!(held.len() > 64, "could not open enough connections to test");
    // The app can still see and revoke while they hold on.
    let (status, _) = app(&g, "GET", "/api/gateway", "");
    assert_eq!(status, 200, "the app's door went down with the network's");
    // And each is closed at its deadline rather than kept for ever.
    let mut first = &held[0];
    first
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    let mut buf = [0u8; 256];
    let mut answer = Vec::new();
    loop {
        match first.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => answer.extend_from_slice(&buf[..n]),
            Err(e) => panic!("a half-sent request was held open: {e}"),
        }
    }
    assert!(!String::from_utf8_lossy(&answer).starts_with("HTTP/1.1 200"));
}

/// The terminal and the tunnelled streams are WebSockets, and a phone's socket may only be able
/// to send its token as a subprotocol.
#[test]
fn an_upgrade_passes_bytes_both_ways_with_the_token_swapped() {
    let mut g = gateway("lan", &[]);
    let (token, _) = pair(&g);
    let id = register(&mut g, &token);

    let mut socket = TcpStream::connect(g.outer).unwrap();
    socket.set_read_timeout(Some(SOON)).unwrap();
    write!(
        socket,
        "GET /p/{id}/ws HTTP/1.1\r\nHost: {}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
         Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Protocol: keel, keel.{token}\r\n\r\n",
        g.outer
    )
    .unwrap();
    let mut seen = String::new();
    let mut buf = [0u8; 512];
    while !seen.contains("--END--") {
        let n = socket.read(&mut buf).expect("the upgrade answers");
        assert!(n > 0, "closed before the upgrade finished: {seen}");
        seen.push_str(&String::from_utf8_lossy(&buf[..n]));
    }
    assert!(seen.starts_with("HTTP/1.1 101"), "{seen}");
    let forwarded = seen.split_once("\r\n\r\n").unwrap().1.to_lowercase();
    assert!(
        forwarded.contains(&format!("authorization: bearer {DAEMON_TOKEN}")),
        "{forwarded}"
    );
    assert!(
        forwarded.contains("sec-websocket-protocol: keel\r\n"),
        "{forwarded}"
    );
    assert!(
        !forwarded.contains(&token),
        "the phone's token reached a daemon"
    );

    socket.write_all(b"ping").unwrap();
    let mut echo = [0u8; 4];
    socket.read_exact(&mut echo).expect("bytes come back");
    assert_eq!(&echo, b"ping");
}

/// However the app goes, the gateway goes with it: nothing is left listening for phones.
/// A request on the network cannot call itself a relayed session. The mark that says so decides
/// which reach a token is good for and what a pairing shows for confirmation, so one sent from
/// the Wi-Fi must be dropped: with it honoured, this phone's own token would be refused here.
#[test]
fn a_network_request_cannot_claim_to_be_a_relayed_session() {
    let g = gateway("lan", &[]);
    let (token, _) = pair(&g);
    let mut socket = TcpStream::connect(g.outer).expect("the gateway's network port");
    write!(
        socket,
        "GET /api/projects HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token}\r\n\
         x-keel-relay-session: 123456\r\nConnection: close\r\n\r\n",
        g.outer
    )
    .unwrap();
    let mut answer = String::new();
    let _ = socket.read_to_string(&mut answer);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    // And a code redeemed with the mark pairs an ordinary device: nothing waits to be confirmed.
    let code = begin(&g);
    let body = format!(r#"{{"code":"{code}","device_name":"Marked"}}"#);
    let mut socket = TcpStream::connect(g.outer).unwrap();
    write!(
        socket,
        "POST /api/pair/complete HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\n\
         x-keel-relay-session: 000000\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        g.outer,
        body.len()
    )
    .unwrap();
    let mut answer = String::new();
    let _ = socket.read_to_string(&mut answer);
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    let view = json(&app(&g, "GET", "/api/gateway", "").1);
    let marked = view["devices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["name"] == "Marked");
    let marked = marked.expect("the device paired");
    assert!(marked["confirm"].is_null(), "{marked}");
    assert_ne!(marked["relay"], true, "{marked}");
}

/// The address in the QR answers with the page, with no token: a phone has none until it
/// pairs. Everything else on the network side still needs one.
#[test]
fn the_page_in_the_qr_is_served_to_a_phone_with_no_token() {
    let g = gateway("lan", &[]);
    begin(&g);
    let (status, page) = http(g.outer, "GET", "/pair", None, "");
    assert_eq!(status, 200, "{page}");
    assert!(page.contains("<div id=\"app\">"), "{page}");
    let script = page
        .split("src=\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next());
    let script = script.expect("the page names its script");
    assert!(script.starts_with("/assets/"), "{script}");
    assert_eq!(http(g.outer, "GET", script, None, "").0, 200);
    assert_eq!(
        http(g.outer, "GET", "/assets/..%2Fpair.html", None, "").0,
        404
    );
    assert_eq!(http(g.outer, "GET", "/api/projects", None, "").0, 401);
}

#[test]
fn the_gateway_dies_with_its_stdin() {
    let mut g = gateway("lan", &[]);
    drop(g.tie.take());
    let deadline = Instant::now() + Duration::from_secs(10);
    while g.child.try_wait().unwrap().is_none() {
        assert!(
            Instant::now() < deadline,
            "the gateway outlived its app by ten seconds"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}
