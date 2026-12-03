//! The Oya account this computer is signed in to, which is what "4G" is paid for through.
//!
//! The relay decides whether a computer may use it by asking oyabrowser.com what plan its
//! account is on, so the gateway has to hold that account's key and present it. Signing in is
//! the flow Oya Browser already uses, unchanged on the server: this listens on loopback, the
//! person signs in at oyabrowser.com in their own browser, the dashboard sends the browser
//! back here with a one-use code, and the code is exchanged for the key.
//!
//! The key is the account's own API key: it can do whatever the account can. So it is kept in
//! the system keychain and nowhere else — never `state.json`, never a log — and a machine with
//! no keychain is told so instead of getting a file. Signing out forgets the key here; it does
//! not revoke it, which only oyabrowser.com can.
//!
//! Here and not in the shell because the gateway is what dials the relay, already has the
//! keychain, a browser opener and an HTTP client, and outlives the Settings window: a sign-in
//! under way is not lost by closing it.

use crate::{lock::Locked, serve::in_blocking};
use axum::{
    Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::Html,
    routing::get,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{oneshot, watch};

/// Where accounts live.
const OYA: &str = "https://oyabrowser.com";
/// How long a sign-in may take: the dashboard's own limit for sending the browser back.
pub const SIGN_IN: Duration = Duration::from_secs(300);
/// How long oyabrowser.com has to answer one request.
const ASK: Duration = Duration::from_secs(10);
/// The one path the dashboard will send a browser back to (`desktop-return.ts` there).
const CALLBACK: &str = "/oya-desktop/callback";
/// The dashboard takes a state of exactly this many random bytes, as hex.
const STATE_BYTES: usize = 32;
const SERVICE: &str = "ai.oya.keel";
const ENTRY: &str = "oya-account";
const DONE: &str = "<!doctype html><meta charset=\"utf-8\"><title>Oya Factory</title>\
                    <p>Signed in. You can close this tab and go back to Oya Factory.</p>";

/// What Settings draws about the account.
#[derive(Clone, Default, PartialEq, Serialize)]
pub struct Shown {
    /// `signed-out`, `signing-in` or `signed-in`.
    pub state: &'static str,
    pub email: Option<String>,
    /// Why the last sign-in ended without one: `timed-out`, `mismatch`, `failed`, `keychain`.
    pub error: Option<&'static str>,
}

impl Shown {
    fn out(error: Option<&'static str>) -> Self {
        Self {
            state: "signed-out",
            email: None,
            error,
        }
    }

    fn of(stored: &Stored) -> Self {
        Self {
            state: "signed-in",
            email: stored.email.clone(),
            error: None,
        }
    }
}

/// What is kept: the key, and the address to show beside "Signed in as".
#[derive(Clone, Serialize, Deserialize)]
struct Stored {
    key: String,
    email: Option<String>,
}

/// The account, as the gateway holds it.
pub struct Account {
    shown: watch::Sender<Shown>,
    /// The key the relay is shown. Its changes end and restart the relay connection.
    key: watch::Sender<Option<String>>,
    /// The sign-in under way, if one is.
    attempt: Mutex<Option<tokio::task::AbortHandle>>,
    /// What is signed in now, so a sign-in that comes to nothing can say so again.
    held: Mutex<Option<Stored>>,
    /// Moves with every sign-in, cancel and sign-out. An attempt that finds it moved was
    /// overtaken, and must leave nothing behind: its write cannot be stopped once begun.
    generation: std::sync::atomic::AtomicU64,
}

/// In a development build a test stands in for the keychain and for oyabrowser.com, because
/// the tests start the real binary and must touch neither. Never read in a release build.
fn seam(name: &str) -> Option<String> {
    cfg!(debug_assertions)
        .then(|| std::env::var(name).ok())
        .flatten()
        .filter(|value| !value.is_empty())
}

/// Whether a test has taken the keychain's place: then nothing here reads, writes or deletes
/// the real one.
fn in_memory() -> bool {
    seam("KEEL_ACCOUNT_KEY").is_some() || seam("KEEL_OYA_URL").is_some()
}

/// Whether a test stands in for oyabrowser.com. Then no browser is opened: the test's server
/// is asked for the sign-in page directly, and plays the person.
pub fn stubbed() -> bool {
    seam("KEEL_OYA_URL").is_some()
}

fn base() -> String {
    seam("KEEL_OYA_URL").unwrap_or_else(|| OYA.to_string())
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, ENTRY).map_err(|e| e.to_string())
}

fn read() -> Option<Stored> {
    if let Some(key) = seam("KEEL_ACCOUNT_KEY") {
        return Some(Stored { key, email: None });
    }
    if in_memory() {
        return None;
    }
    serde_json::from_str(&entry().ok()?.get_password().ok()?).ok()
}

fn write(stored: &Stored) -> Result<(), String> {
    if in_memory() {
        return Ok(());
    }
    let json = serde_json::to_string(stored).map_err(|e| e.to_string())?;
    entry()?.set_password(&json).map_err(|e| e.to_string())
}

fn forget() {
    if in_memory() {
        return;
    }
    if let Ok(entry) = entry() {
        let _ = entry.delete_credential();
    }
}

impl Account {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            shown: watch::Sender::new(Shown::out(None)),
            key: watch::Sender::new(None),
            attempt: Mutex::default(),
            held: Mutex::default(),
            generation: std::sync::atomic::AtomicU64::new(0),
        })
    }

    /// Read what the keychain holds. Once, at start: after that this process is the only writer.
    pub async fn load(&self) {
        // Unless the person has already acted: what they did since start is newer than this.
        if let Some(stored) = in_blocking(read).await
            && self.current(0)
        {
            self.signed_in(stored);
        }
    }

    pub fn shown(&self) -> Shown {
        self.shown.borrow().clone()
    }

    /// Moves whenever what Settings draws has changed.
    pub fn watch(&self) -> watch::Receiver<Shown> {
        self.shown.subscribe()
    }

    /// The key to present, and word of every change to it.
    pub fn key(&self) -> watch::Receiver<Option<String>> {
        self.key.subscribe()
    }

    fn signed_in(&self, stored: Stored) {
        *self.held.locked() = Some(stored.clone());
        self.shown.send_replace(Shown::of(&stored));
        self.key.send_replace(Some(stored.key));
    }

    /// What to show when a sign-in ends without one: still signed in if a key is held, because
    /// "signed out" over a key that is still presented would leave no way to remove it.
    fn rest(&self, error: Option<&'static str>) {
        let shown = match self.held.locked().as_ref() {
            Some(stored) => Shown::of(stored),
            None => Shown::out(error),
        };
        self.shown.send_replace(shown);
    }

    /// End whatever sign-in is under way and return the generation a new one would run as.
    fn supersede(&self) -> u64 {
        if let Some(attempt) = self.attempt.locked().take() {
            attempt.abort();
        }
        let order = std::sync::atomic::Ordering::SeqCst;
        self.generation.fetch_add(1, order) + 1
    }

    fn current(&self, generation: u64) -> bool {
        self.generation.load(std::sync::atomic::Ordering::SeqCst) == generation
    }

    /// Begin signing in: `open` is handed the address for the person's browser. Replaces a
    /// sign-in already under way, and always ends — signed in, or as it was with a reason.
    pub async fn sign_in(self: &Arc<Self>, open: impl FnOnce(String) + Send + 'static) {
        // Bound first: from here to the stored handle nothing waits, so two requests at once
        // cannot leave an attempt nobody can end.
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await;
        let generation = self.supersede();
        let Ok(listener) = listener else {
            return self.rest(Some("failed"));
        };
        self.shown.send_replace(Shown {
            state: "signing-in",
            ..Shown::default()
        });
        let account = self.clone();
        let task = tokio::spawn(async move {
            let overtaken = account.clone();
            let still = move || overtaken.current(generation);
            let attempt = tokio::time::timeout(SIGN_IN, attempt(listener, open, still)).await;
            if !account.current(generation) {
                return;
            }
            match attempt.unwrap_or(Err("timed-out")) {
                Ok(stored) => account.signed_in(stored),
                Err(why) => account.rest(Some(why)),
            }
        });
        *self.attempt.locked() = Some(task.abort_handle());
    }

    /// Give up a sign-in under way. Nothing changed, so nothing is said.
    pub fn cancel(&self) {
        self.supersede();
        if self.shown.borrow().state == "signing-in" {
            self.rest(None);
        }
    }

    /// Forget the key on this computer. It is not revoked: only oyabrowser.com can do that.
    pub async fn sign_out(&self) {
        self.supersede();
        *self.held.locked() = None;
        in_blocking(forget).await;
        self.key.send_replace(None);
        self.shown.send_replace(Shown::out(None));
    }
}

/// What the callback route needs to tell this sign-in's return from anything else's.
#[derive(Clone)]
struct Expected {
    state: String,
    host: String,
    code: Arc<Mutex<Option<oneshot::Sender<String>>>>,
}

fn same(a: &str, b: &str) -> bool {
    // Hashes compared, so the time taken says nothing about where two states differ.
    Sha256::digest(a.as_bytes()) == Sha256::digest(b.as_bytes())
}

/// The browser coming back from oyabrowser.com. Anything that is not exactly this sign-in's
/// return is refused and leaves the sign-in waiting: a page that guesses the port must not be
/// able to end it.
async fn returned(
    State(expected): State<Expected>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Html<&'static str>, StatusCode> {
    // no-blocking: header and string comparisons, and a send on a channel.
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
    let (Some(code), Some(state)) = (query.get("code"), query.get("state")) else {
        return Err(StatusCode::BAD_REQUEST);
    };
    if host != Some(&expected.host) || query.len() != 2 || code.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    if !same(state, &expected.state) {
        return Err(StatusCode::BAD_REQUEST);
    }
    match expected.code.locked().take() {
        Some(waiting) => {
            let _ = waiting.send(code.clone());
            Ok(Html(DONE))
        }
        None => Err(StatusCode::GONE),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// One sign-in, from the listener to the stored key. The caller bounds it with [`SIGN_IN`].
async fn attempt(
    listener: tokio::net::TcpListener,
    open: impl FnOnce(String) + Send + 'static,
    still: impl Fn() -> bool + Send + 'static,
) -> Result<Stored, &'static str> {
    let port = listener.local_addr().map_err(|_| "failed")?.port();
    let mut random = [0u8; STATE_BYTES];
    getrandom::fill(&mut random).map_err(|_| "failed")?;
    let state = hex(&random);
    let (code, coded) = oneshot::channel();
    let expected = Expected {
        state: state.clone(),
        host: format!("127.0.0.1:{port}"),
        code: Arc::new(Mutex::new(Some(code))),
    };
    let app = Router::new()
        .route(CALLBACK, get(returned))
        .with_state(expected);
    let serving = tokio::spawn(async move {
        let service = app.into_make_service_with_connect_info::<SocketAddr>();
        let _ = axum::serve(listener, service).await;
    });
    // Dropped however this ends, so the port is never left listening.
    let _serving = Serving(serving.abort_handle());
    let callback = format!("http://127.0.0.1:{port}{CALLBACK}");
    let url = reqwest::Url::parse_with_params(
        &format!("{}/dashboard", base()),
        [
            ("connect", "desktop"),
            ("callback", &callback),
            ("state", &state),
        ],
    )
    .map_err(|_| "failed")?;
    in_blocking(move || open(url.to_string())).await;
    let code = coded.await.map_err(|_| "failed")?;
    let stored = claim(&code).await?;
    let kept = stored.clone();
    // Cancelled or signed out while the keychain was being written: a blocking write cannot be
    // stopped, so it is undone here, by the same thread, in order.
    let written = move || {
        let written = write(&kept);
        if written.is_ok() && !still() {
            forget();
        }
        written
    };
    in_blocking(written).await.map_err(|_| "keychain")?;
    Ok(stored)
}

/// Stops the callback listener when a sign-in ends.
struct Serving(tokio::task::AbortHandle);

impl Drop for Serving {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Deserialize)]
struct Claimed {
    #[serde(rename = "apiKey")]
    api_key: String,
}

#[derive(Deserialize)]
struct Who {
    email: Option<String>,
}

/// Exchange the one-use code for the account's key, and ask whose it is.
async fn claim(code: &str) -> Result<Stored, &'static str> {
    let client = reqwest::Client::builder()
        // An answer from anywhere else is not oyabrowser.com's answer.
        .redirect(reqwest::redirect::Policy::none())
        .timeout(ASK)
        .build()
        .map_err(|_| "failed")?;
    let base = base();
    let claimed = client
        .post(format!("{base}/api/pairing/claim"))
        .json(&serde_json::json!({ "code": code }))
        .send()
        .await
        .map_err(|_| "failed")?;
    if !claimed.status().is_success() {
        return Err("mismatch");
    }
    let key = claimed
        .json::<Claimed>()
        .await
        .map_err(|_| "failed")?
        .api_key;
    if key.is_empty() {
        return Err("failed");
    }
    // The address is only for "Signed in as": not having it is not a failed sign-in.
    let who = client
        .get(format!("{base}/api/auth/whoami"))
        .bearer_auth(&key)
        .send()
        .await;
    let email = match who {
        Ok(answer) if answer.status().is_success() => {
            answer.json::<Who>().await.ok().and_then(|who| who.email)
        }
        _ => None,
    };
    Ok(Stored { key, email })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn expected(port: u16) -> (Expected, oneshot::Receiver<String>) {
        let (code, coded) = oneshot::channel();
        let expected = Expected {
            state: "a".repeat(64),
            host: format!("127.0.0.1:{port}"),
            code: Arc::new(Mutex::new(Some(code))),
        };
        (expected, coded)
    }

    async fn ask(
        expected: &Expected,
        host: &str,
        query: &[(&str, &str)],
    ) -> Result<Html<&'static str>, StatusCode> {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, host.parse().unwrap());
        let query = query
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        returned(State(expected.clone()), headers, Query(query)).await
    }

    /// Only this sign-in's own return ends it; anything else leaves it waiting for the real one.
    #[tokio::test]
    async fn only_the_expected_return_is_taken() {
        let (expected, mut coded) = expected(4321);
        let state = "a".repeat(64);
        let good = [("code", "c0de"), ("state", state.as_str())];
        let wrong_state = [("code", "c0de"), ("state", "b")];
        let extra = [("code", "c0de"), ("state", state.as_str()), ("x", "y")];
        let no_code = [("code", ""), ("state", state.as_str())];
        for (host, query) in [
            ("127.0.0.1:4321", &wrong_state[..]),
            ("127.0.0.1:4321", &extra[..]),
            ("127.0.0.1:4321", &no_code[..]),
            ("127.0.0.1:4321", &good[..1]),
            ("localhost:4321", &good[..]),
            ("evil.example", &good[..]),
        ] {
            let refused = ask(&expected, host, query).await;
            assert_eq!(refused.err(), Some(StatusCode::BAD_REQUEST), "{host}");
        }
        assert!(coded.try_recv().is_err(), "a refused return ended it");
        assert!(ask(&expected, "127.0.0.1:4321", &good).await.is_ok());
        assert_eq!(coded.await.unwrap(), "c0de");
        let again = ask(&expected, "127.0.0.1:4321", &good).await;
        assert_eq!(again.err(), Some(StatusCode::GONE), "a code taken twice");
    }

    /// A sign-in nobody finishes ends, says it was cancelled or replaced, and leaves no port.
    #[tokio::test]
    async fn a_sign_in_can_be_cancelled_and_replaced() {
        let account = Account::new();
        let (opened, first) = std::sync::mpsc::channel();
        account.sign_in(move |url| opened.send(url).unwrap()).await;
        assert_eq!(account.shown().state, "signing-in");
        let url = tokio::task::spawn_blocking(move || first.recv().unwrap())
            .await
            .unwrap();
        let url = reqwest::Url::parse(&url).unwrap();
        let query: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(url.path(), "/dashboard");
        assert_eq!(query["connect"], "desktop");
        assert_eq!(query["state"].len(), STATE_BYTES * 2);
        let callback = reqwest::Url::parse(&query["callback"]).unwrap();
        assert_eq!(callback.host_str(), Some("127.0.0.1"));
        assert_eq!(callback.path(), CALLBACK);
        let port = callback.port().unwrap();
        account.cancel();
        assert!(account.shown() == Shown::out(None));
        // The listener goes with the attempt.
        let mut gone = false;
        for _ in 0..100 {
            gone = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port))
                .await
                .is_err();
            if gone {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(gone, "a cancelled sign-in left its port open");
        account.sign_in(|_| {}).await;
        account.sign_in(|_| {}).await;
        assert_eq!(account.shown().state, "signing-in");
        account.cancel();
    }

    /// Signing in again and giving up leaves the account as it was: shown signed out over a key
    /// still held, there would be no way left to remove it.
    #[tokio::test]
    async fn giving_up_a_second_sign_in_keeps_the_first() {
        let account = Account::new();
        account.signed_in(Stored {
            key: "k".into(),
            email: Some("mo@example.test".into()),
        });
        account.sign_in(|_| {}).await;
        assert_eq!(account.shown().state, "signing-in");
        account.cancel();
        assert_eq!(account.shown().state, "signed-in");
        assert_eq!(account.shown().email.as_deref(), Some("mo@example.test"));
        assert_eq!(account.key().borrow().as_deref(), Some("k"));
    }

    /// Nobody coming back is a reason, not a wait without end.
    #[tokio::test(start_paused = true)]
    async fn a_sign_in_nobody_finishes_times_out() {
        let account = Account::new();
        account.sign_in(|_| {}).await;
        let mut shown = account.watch();
        tokio::time::sleep(SIGN_IN + Duration::from_secs(1)).await;
        let ended = shown.wait_for(|s| s.state == "signed-out").await.unwrap();
        assert_eq!(ended.error, Some("timed-out"));
        assert!(account.key().borrow().is_none());
    }
}
