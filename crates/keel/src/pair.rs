//! Letting a phone reach this Keel, and nothing else.
//!
//! Keel has always bound loopback, and that was survivable precisely *because* it was loopback:
//! the only callers were processes already running as this user.
//!
//! Pairing changes that. The moment a port answers on a network, "any local process" becomes
//! "anyone on this Wi-Fi", and `/api/chat` runs an agent with file-write and command-run rights.
//! So who may listen and who may call are decided together, in one module:
//!
//! - **A project's daemon never leaves loopback.** [`guard`] refuses every other peer, and
//!   `serve` binds 127.0.0.1 whatever a preference says. The routes that pair, list and revoke
//!   are not on a daemon at all: a phone forwarded to one arrives from loopback carrying the
//!   app's token, and would have been able to pair further phones.
//! - **The gateway (`gateway.rs`) is the one process a phone reaches.** It holds the pairing
//!   routes for the app ([`local_ok`]) and lets a paired device ([`device_ok`]) through to the
//!   open projects.
//! - On loopback the hook and the MCP client stay tokenless ([`TOKENLESS`]); everything else
//!   needs the token the app wrote down the daemon's stdin.
//! - **Off loopback only while a device is paired, or while a code the person just asked for is
//!   pending.** Never before: a misconfigured Keel must not be reachable by a stranger before it
//!   is reachable by its owner. The code's window is what makes the first pairing possible.

use crate::lock::Locked;
use axum::{
    Json,
    extract::{ConnectInfo, Path, Request},
    http::{HeaderMap, StatusCode},
    middleware::Next,
    response::Response,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};

/// How long a pairing code is worth typing. Long enough to walk to the phone, short enough that a
/// code left on screen is not a standing invitation.
const CODE_SECONDS: u64 = 120;

/// The lifetime in force. Only ever [`CODE_SECONDS`] or shorter: see [`shorten_codes`].
static CODE_LIFETIME: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(CODE_SECONDS);

fn code_lifetime() -> std::time::Duration {
    std::time::Duration::from_secs(CODE_LIFETIME.load(std::sync::atomic::Ordering::Relaxed))
}

/// Make codes expire sooner, so a test of what expiry closes does not wait two minutes. It can
/// only shorten: a flag that lengthened the window would be a way to leave a port open.
pub fn shorten_codes(seconds: u64) {
    CODE_LIFETIME.store(
        seconds.clamp(1, CODE_SECONDS),
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// A six-digit code is a million possibilities, which is only meaningful if it cannot be tried a
/// million times. The window bounds it, and so does this.
const MAX_ATTEMPTS: u32 = 5;

#[derive(Serialize, Deserialize, Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Hex SHA-256 of the bearer token. The token itself is shown once, at pairing, and never
    /// stored — a stolen `paired.json` should not be a working credential.
    token_sha256: String,
    pub issued: String,
    /// Paired through the relay ("4G"). Such a phone holds the relay's address and this
    /// computer's key and no network address; one paired on Wi-Fi holds the reverse.
    #[serde(default)]
    pub relay: bool,
    /// Set while the person has not yet confirmed this device on the computer: the short code
    /// both screens show. A device paired through the relay starts here and can do nothing
    /// until it is confirmed, because its pairing link opened a page the relay served — the
    /// relay, or anyone who saw the link, could have redeemed it first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm: Option<String>,
    /// Where to send this phone a notification, once its app has said (`/api/push`). Removing the
    /// device removes it, so a phone taken off the list is never told anything again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push: Option<Push>,
}

/// A phone app's address for notifications: Apple's or Google's token for this install.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Push {
    /// `ios` or `android`.
    pub platform: String,
    pub token: String,
    /// A development build on iOS, whose token only Apple's sandbox accepts.
    #[serde(default)]
    pub sandbox: bool,
}

/// The longest push token taken; Apple's are 64 hex characters and Google's around 160.
const PUSH_TOKEN: usize = 4096;

impl Push {
    /// Whether this could be a push token for one of the two platforms, and nothing else.
    fn plausible(&self) -> bool {
        let shaped = |c: char| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-');
        matches!(self.platform.as_str(), "ios" | "android")
            && !self.token.is_empty()
            && self.token.len() <= PUSH_TOKEN
            && self.token.chars().all(shaped)
    }
}

/// The header a relayed session's requests carry in: its confirmation code. Set by the gateway
/// itself on every request it makes for a relayed phone (`session.rs`), and stripped from
/// anything a phone sends, so its presence says which reach a request came by.
pub const RELAY_SESSION: &str = "x-keel-relay-session";

impl Device {
    /// Whether the device still counts: confirmed, or not yet too old to be.
    fn live(&self) -> bool {
        let age = now_seconds().saturating_sub(self.issued.parse().unwrap_or(0));
        self.confirm.is_none() || age <= CODE_SECONDS
    }
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    #[serde(default)]
    devices: Vec<Device>,
}

fn store_path() -> Option<camino::Utf8PathBuf> {
    Some(crate::prefs::dir()?.join("paired.json"))
}

fn load() -> Store {
    store_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        // A file that will not parse reads as no devices, which fails closed: no device means no
        // off-loopback bind. The other direction would grant access on a corrupt file.
        .unwrap_or_default()
}

/// Load, change and save the device list under its file lock (`writes::locked`).
fn changed<T>(change: impl FnOnce(&mut Store) -> T) -> Result<T, String> {
    let p = store_path().ok_or("no home directory")?;
    crate::writes::locked(std::path::Path::new(p.as_str()), || {
        let mut store = load();
        let out = change(&mut store);
        save(&store).map(|_| out)
    })?
}

fn save(store: &Store) -> Result<(), String> {
    let p = store_path().ok_or("no home directory")?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    crate::writes::replace(std::path::Path::new(p.as_str()), body.as_bytes())
}

/// Whether any device is paired for this kind of reach — through the relay, or by an address.
/// A phone paired one way cannot be reached the other, so it is no reason to open the other.
pub fn any_paired(relay: bool) -> bool {
    load().devices.iter().any(|d| d.live() && d.relay == relay)
}

fn sha256_hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Random bytes, from the operating system.
///
/// `getrandom` (already in the build through other crates) rather than `/dev/urandom`: Windows
/// has no such file, and pairing a device there failed outright before it got as far as a code.
fn random_bytes(n: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf).map_err(|e| format!("no randomness from the system: {e}"))?;
    Ok(buf)
}

struct PendingCode {
    code: String,
    expires: std::time::Instant,
    attempts: u32,
    /// Whether this is a relay link's secret rather than six digits to type.
    relay: bool,
}

fn pending() -> &'static Mutex<Option<PendingCode>> {
    static P: OnceLock<Mutex<Option<PendingCode>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

#[derive(Serialize)]
pub struct CodeView {
    pub code: String,
    pub expires_in: u64,
}

/// Start pairing. Loopback only — see [`guard`].
pub async fn begin() -> Result<Json<CodeView>, (StatusCode, String)> {
    // no-blocking: four bytes from the system's random source and a mutex.
    let bytes = random_bytes(4).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let n = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 1_000_000;
    Ok(pend(format!("{n:06}"), false))
}

/// How much randomness a relay link's secret carries. Nobody types it, so it need not be short.
const SECRET_BYTES: usize = 16;

/// Start pairing through the relay: the code is a 128-bit secret that travels in a link's
/// fragment, under the same two minutes, single use and five attempts as the six digits.
pub async fn begin_secret() -> Result<Json<CodeView>, (StatusCode, String)> {
    // no-blocking: sixteen bytes from the system's random source and a mutex.
    let bytes = random_bytes(SECRET_BYTES).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(pend(
        bytes.iter().map(|b| format!("{b:02x}")).collect(),
        true,
    ))
}

/// Make `code` the one pending code.
fn pend(code: String, relay: bool) -> Json<CodeView> {
    *pending().locked() = Some(PendingCode {
        code: code.clone(),
        expires: std::time::Instant::now() + code_lifetime(),
        attempts: 0,
        relay,
    });
    Json(CodeView {
        code,
        expires_in: code_lifetime().as_secs(),
    })
}

/// When the pending code stops being redeemable, if one is pending. The gateway listens off
/// loopback until then, and no longer.
pub fn pending_until() -> Option<std::time::Instant> {
    let mut slot = pending().locked();
    let expires = slot.as_ref()?.expires;
    if std::time::Instant::now() > expires {
        *slot = None;
        return None;
    }
    Some(expires)
}

/// Throw the pending code away: the person closed the dialog, so nothing should stay redeemable
/// (or keep a port open) for the rest of its two minutes.
pub fn cancel() {
    *pending().locked() = None;
}

#[derive(Deserialize)]
pub struct CompleteBody {
    pub code: String,
    #[serde(default)]
    pub device_name: String,
}

#[derive(Serialize)]
pub struct Paired {
    pub token: String,
    pub device_id: String,
}

/// Redeem a code for a token. Reachable without one, because it is how you get one.
///
/// `session` is a relayed session's confirmation code, when the request came through the
/// relay. A code is redeemable only the way it was made to be: a link's secret through the
/// relay, six digits by an address. Through the relay the device is paired *unconfirmed*.
pub async fn complete(
    Json(body): Json<CompleteBody>,
    session: Option<String>,
) -> Result<Json<Paired>, (StatusCode, String)> {
    crate::serve::in_blocking(move || {
        let refused = || {
            (
                StatusCode::FORBIDDEN,
                "That code is not valid. Start pairing again in Keel.".to_string(),
            )
        };

        let relay = {
            let mut slot = pending().locked();
            let Some(p) = slot.as_mut() else {
                return Err(refused());
            };
            if std::time::Instant::now() > p.expires {
                *slot = None;
                return Err(refused());
            }
            if p.relay != session.is_some() {
                return Err(refused());
            }
            p.attempts += 1;
            // Burn the code on too many tries rather than letting the window be spent guessing.
            // Six digits only: a link's secret is 128 bits, which guessing does not threaten,
            // and burning it would let anyone who knows the rendezvous id cancel a pairing.
            let spent = !p.relay && p.attempts > MAX_ATTEMPTS;
            if spent || p.code != body.code {
                if !p.relay && p.attempts >= MAX_ATTEMPTS {
                    *slot = None;
                }
                return Err(refused());
            }
            // Single use.
            let relay = p.relay;
            *slot = None;
            relay
        };

        let token: String = random_bytes(32)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let id: String = random_bytes(8)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();

        let name = body.device_name.trim();
        let device = Device {
            id: id.clone(),
            name: if name.is_empty() {
                "A device".to_string()
            } else {
                name.chars().take(60).collect()
            },
            token_sha256: sha256_hex(&token),
            issued: now_stamp(),
            relay,
            confirm: session.filter(|_| relay),
            push: None,
        };

        // Across every daemon on this HOME: a pairing and a revoke at once each saved the list
        // without the other's change, and a revoked device came back.
        changed(|store| {
            // Whatever was never confirmed in time goes when the list is next written.
            store.devices.retain(Device::live);
            store.devices.push(device);
        })
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

        Ok(Json(Paired {
            token,
            device_id: id,
        }))
    })
    .await
}

fn now_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

fn now_stamp() -> String {
    now_seconds().to_string()
}

/// The person confirmed a device on the computer: it may be used from now on.
pub fn confirm(id: &str) -> Result<(), (StatusCode, String)> {
    let found = changed(|store| {
        let device = store.devices.iter_mut().find(|d| d.id == id && d.live());
        device.map(|d| d.confirm = None).is_some()
    })
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    if !found {
        return Err((StatusCode::NOT_FOUND, "No such device.".into()));
    }
    Ok(())
}

#[derive(Serialize, Clone, PartialEq)]
pub struct DeviceView {
    pub id: String,
    pub name: String,
    pub issued: String,
    pub relay: bool,
    /// The code to compare with the phone's, while the device waits to be confirmed.
    pub confirm: Option<String>,
}

pub async fn devices() -> Json<Vec<DeviceView>> {
    crate::serve::in_blocking(move || {
        Json(
            load()
                .devices
                .into_iter()
                .filter(Device::live)
                .map(|d| DeviceView {
                    id: d.id,
                    name: d.name,
                    issued: d.issued,
                    relay: d.relay,
                    confirm: d.confirm,
                })
                .collect(),
        )
    })
    .await
}

pub async fn revoke(Path(id): Path<String>) -> Result<Json<bool>, (StatusCode, String)> {
    crate::serve::in_blocking(move || {
        let removed = changed(|store| {
            let before = store.devices.len();
            store.devices.retain(|d| d.id != id);
            store.devices.len() != before
        })
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
        if !removed {
            return Err((StatusCode::NOT_FOUND, "No such device.".into()));
        }
        Ok(Json(true))
    })
    .await
}

/// Whether a bearer token matches a paired device.
///
/// Compared as hashes, and over the whole string rather than short-circuiting on the first
/// differing byte, so the answer does not leak how much of a guess was right.
///
/// Only a confirmed device's token, and only by the kind of reach it was paired for: a token
/// that crossed a Wi-Fi network in clear is not a credential on the relay.
fn token_ok(token: &str, relay: bool) -> bool {
    let given = sha256_hex(token);
    load()
        .devices
        .iter()
        .fold(false, |ok, d| ok | holds(d, &given, relay))
}

/// Whether `d` is the confirmed device, on `relay`'s kind of reach, whose token hashes to `given`.
fn holds(d: &Device, given: &str, relay: bool) -> bool {
    d.confirm.is_none()
        && d.relay == relay
        && d.token_sha256.len() == given.len()
        && d.token_sha256
            .bytes()
            .zip(given.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// Set or clear where the device making this request is notified. False when the request is no
/// paired device's (the caller has already checked; this is the same check, on the same store).
pub fn set_push(headers: &HeaderMap, push: Option<Push>) -> Result<bool, String> {
    if push.as_ref().is_some_and(|p| !p.plausible()) {
        return Err("That isn't a push token.".into());
    }
    let relay = headers.contains_key(RELAY_SESSION);
    let given: Vec<String> = offered(headers)
        .filter(|t| !t.is_empty())
        .map(sha256_hex)
        .collect();
    changed(|store| {
        let device = store
            .devices
            .iter_mut()
            .find(|d| given.iter().any(|g| holds(d, g, relay)));
        device.map(|d| d.push = push).is_some()
    })
}

/// Every confirmed device's push address: who a notice is sent to.
pub fn pushes() -> Vec<Push> {
    load()
        .devices
        .into_iter()
        .filter(|d| d.confirm.is_none())
        .filter_map(|d| d.push)
        .collect()
}

/// Forget push tokens Apple or Google said no longer reach anything (the app was removed).
pub fn forget_pushes(dead: &[String]) {
    if dead.is_empty() {
        return;
    }
    let _ = changed(|store| {
        for d in &mut store.devices {
            if d.push.as_ref().is_some_and(|p| dead.contains(&p.token)) {
                d.push = None;
            }
        }
    });
}

/// Where the desktop app's webview is served from: `tauri://localhost` on macOS,
/// `http://tauri.localhost` on Windows, and Vite in a debug build.
///
/// **Not proof of anything on its own.** Every Tauri app on the machine shares these origins, so
/// script in any of them — an XSS in somebody's notes app — carries the same one, and on some
/// networks `tauri.localhost` resolves to whoever answers DNS. An origin on this list is let
/// through only with [`app_token`] beside it; the origin is the second factor, not the first.
pub const APP_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    // `tauri dev` serves the page from Vite. A debug build only.
    #[cfg(debug_assertions)]
    "http://localhost:1420",
    #[cfg(debug_assertions)]
    "http://127.0.0.1:1420",
];

/// The token the app that spawned this daemon handed it on stdin, once. Random per launch, never
/// on the command line, in the environment or in a URL, so nothing else on the machine can read it.
static APP_TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Called once, with the first line the app writes to the daemon's stdin.
pub fn set_app_token(token: &str) {
    let token = token.trim();
    if token.len() >= 32 {
        let _ = APP_TOKEN.set(token.to_string());
    }
}

/// The tokens a request offers: `Authorization: Bearer`, and `keel.<token>` among a WebSocket's
/// subprotocols, because a page's WebSocket cannot set headers. Kept out of the URL, where it
/// would be in every log.
fn offered(headers: &HeaderMap) -> impl Iterator<Item = &str> {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    let protocols = headers
        .get(axum::http::header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok())
        .into_iter()
        .flat_map(|v| v.split(','))
        .filter_map(|p| p.trim().strip_prefix("keel."));
    bearer.into_iter().chain(protocols)
}

/// Whether a request carries the app's token, compared over the whole string. No token handed
/// over — a daemon a terminal started — means no page is ever the app.
fn app_token(headers: &HeaderMap) -> bool {
    let Some(expected) = APP_TOKEN.get() else {
        return false;
    };
    offered(headers).any(|given| {
        given.len() == expected.len()
            && given
                .bytes()
                .zip(expected.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0
    })
}

/// Whether a request carries a paired device's token, in either form [`offered`] reads. The
/// store is read per request, so a revoked device's next request is refused.
pub fn device_ok(headers: &HeaderMap) -> bool {
    let relay = headers.contains_key(RELAY_SESSION);
    offered(headers).any(|t| !t.is_empty() && token_ok(t, relay))
}

/// Why a loopback request came from a web page, if it did. Loopback is unauthenticated because
/// the app and the `keel approve` hook depend on it — and so, without this, is every page in every
/// browser on the machine: a `no-cors` GET from any site, or a rebound DNS name, could add an MCP
/// server to the project. None of Keel's own callers is a browser, so none of them sends these.
fn from_a_page(headers: &axum::http::HeaderMap) -> Option<&'static str> {
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let name = host.rsplit_once(':').map_or(host, |(h, port)| {
        if port.chars().all(|c| c.is_ascii_digit()) {
            h
        } else {
            host
        }
    });
    if !matches!(name, "127.0.0.1" | "localhost" | "[::1]") {
        return Some("a Host that is not this machine");
    }
    if let Some(origin) = headers.get(axum::http::header::ORIGIN) {
        if origin.to_str().is_ok_and(|o| APP_ORIGINS.contains(&o)) && app_token(headers) {
            return None;
        }
        return Some("a web page's Origin");
    }
    let site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    if matches!(site, Some("cross-site" | "same-site")) {
        return Some("a web page's fetch");
    }
    None
}

/// What loopback serves without the window's token: the `PreToolUse` hook (and the chat bridges)
/// asking, and Claude Code's MCP client reaching `ask_user`. Nothing else of Keel's calls in
/// without the token, and every process the agent starts is on loopback too.
///
/// Denied by default, because listing what to protect was tried and fell short: the first list
/// was the approval and permission routes, and left `/api/mcp/add` (a command that runs), pairing,
/// and the terminal's socket a `curl` away — several of them `GET`s.
pub const TOKENLESS: &[&str] = &["/api/approve/ask", "/mcp"];

/// Whether a loopback request may reach `path`: the window, or one of Keel's own tokenless callers.
fn speaks_for_the_person(path: &str, headers: &HeaderMap, tokenless: &[&str]) -> bool {
    tokenless.contains(&path) || app_token(headers)
}

/// Whether a request that arrived on loopback is one of Keel's own: not a web page, and either
/// the window or a caller on `tokenless`. A daemon passes [`TOKENLESS`]; the gateway passes
/// nothing, because the agent is on loopback too and must not be able to pair itself a phone.
pub fn local_ok(
    path: &str,
    headers: &HeaderMap,
    tokenless: &[&str],
) -> Result<(), (StatusCode, String)> {
    if let Some(why) = from_a_page(headers) {
        return Err((
            StatusCode::FORBIDDEN,
            format!("Refused a request carrying {why}."),
        ));
    }
    if !speaks_for_the_person(path, headers, tokenless) {
        return Err((
            StatusCode::FORBIDDEN,
            "Only the Keel window can do this. Open the project in the Keel app.".to_string(),
        ));
    }
    Ok(())
}

/// A project daemon's door: this machine only.
///
/// A daemon binds loopback, so a peer from anywhere else should be impossible — and is refused
/// here anyway, because this is the last point before a handler and the bind is one line
/// somebody can change. Phones go through the gateway, which calls in from loopback.
pub async fn guard(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Result<Response, (StatusCode, String)> {
    // no-blocking: middleware; header comparisons only.
    if !peer.ip().is_loopback() {
        return Err((
            StatusCode::FORBIDDEN,
            "A project is only reachable from this computer.".to_string(),
        ));
    }
    local_ok(req.uri().path(), req.headers(), TOKENLESS)?;
    Ok(next.run(req).await)
}

/// How long `tailscale ip` may take. It answers in milliseconds when it answers at all; a CLI
/// waiting on a stopped backend must not hold up the gateway's listener with it.
const TAILSCALE_CEILING: std::time::Duration = std::time::Duration::from_secs(3);

/// Where the Tailscale CLI is, beyond `PATH`: an app launched from the Dock or the Start menu
/// does not have a shell's `PATH`, and the Mac App Store build puts no CLI on it at all.
///
/// The wrappers come before the app's own binary: measured on macOS 26 with Tailscale 1.9x, the
/// binary inside `Tailscale.app` run directly answers "The Tailscale GUI failed to start" and no
/// address, while `/usr/local/bin/tailscale` (a two-line script running that same binary) works.
const TAILSCALE_PLACES: &[&str] = &[
    "tailscale",
    "/usr/local/bin/tailscale",
    "/opt/homebrew/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "C:\\Program Files\\Tailscale\\tailscale.exe",
];

/// Tailscale's own address inside every tailnet (its DNS). Only the tunnel routes it, so the
/// address this machine would send from to reach it is its tailnet address while the tunnel is
/// up, and an ordinary one when it is not.
const TAILSCALE_SERVICE: (std::net::Ipv4Addr, u16) =
    (std::net::Ipv4Addr::new(100, 100, 100, 100), 53);

/// This machine's tailnet address, when the tunnel is actually up.
///
/// Asked of Tailscale, and then checked against the machine: `tailscale ip -4` goes on printing
/// the node's address while Tailscale is **stopped** (measured: "Tailscale is stopped." beside a
/// printed `100.107.…`), and an address no interface holds cannot be listened on — it reached
/// the person as "Can't assign requested address (os error 49)". An address that is not here
/// reads as Tailscale being down, which is what it is.
pub fn tailscale_ip() -> Option<std::net::Ipv4Addr> {
    routed().or_else(from_the_cli)
}

/// The tailnet address as the system's routes say it, with no program to find or run: an app
/// started from the Dock has no shell's `PATH`, and the CLI it could find may not answer (see
/// [`TAILSCALE_PLACES`]). Connecting a UDP socket sends nothing; it only picks a route.
///
/// Only when that route is not the ordinary one: with Tailscale down, `100.100.100.100` goes out
/// the default route, and a carrier network (Starlink, a hotel, a USB modem) can give this
/// machine a `100.64/10` address there too. Taken for Tailscale, it would have put pairing in
/// the clear on a shared network the person never chose. Where the two routes agree — that, or
/// an exit node sending everything through the tunnel — the CLI decides.
///
/// And only an address Tailscale's own interface holds ([`tailscale_interface`]): a second
/// connection on a carrier network (a USB modem beside the Wi-Fi) can route `100.64/10` itself.
fn routed() -> Option<std::net::Ipv4Addr> {
    let tunnel = source_for(TAILSCALE_SERVICE)?;
    (Some(tunnel) != source_for(ORDINARY))
        .then_some(tunnel)
        .filter(tailnet)
        .filter(tailscale_interface)
}

/// Whether `ip` is held the way Tailscale holds its address: alone (a `/32`) on a tunnel
/// interface — `utun…` on macOS, `tailscale…` on Linux. A carrier network hands out an address
/// on a subnet, on an ordinary interface, and never looks like this.
#[cfg(unix)]
fn tailscale_interface(ip: &std::net::Ipv4Addr) -> bool {
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: `getifaddrs` fills `list` or fails; it is freed below, and nothing read from it
    // outlives that.
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return false;
    }
    let mut found = false;
    let mut entry = list;
    while !entry.is_null() {
        // SAFETY: `entry` is a node of the list `getifaddrs` returned, not yet freed.
        let node = unsafe { &*entry };
        entry = node.ifa_next;
        if let (Some(address), Some(mask)) = (ipv4(node.ifa_addr), ipv4(node.ifa_netmask)) {
            // SAFETY: `ifa_name` is a NUL-terminated string owned by the list.
            let name = unsafe { std::ffi::CStr::from_ptr(node.ifa_name) }.to_string_lossy();
            let tunnel = name.starts_with("utun") || name.starts_with("tailscale");
            found |= address == *ip && mask == std::net::Ipv4Addr::BROADCAST && tunnel;
        }
    }
    // SAFETY: `list` came from a successful `getifaddrs`, and is freed once.
    unsafe { libc::freeifaddrs(list) };
    found
}

/// The IPv4 address a `sockaddr` holds, if it holds one.
#[cfg(unix)]
fn ipv4(address: *const libc::sockaddr) -> Option<std::net::Ipv4Addr> {
    // SAFETY: a non-null `sockaddr` from `getifaddrs` whose family says it is a `sockaddr_in`.
    if address.is_null() || i32::from(unsafe { (*address).sa_family }) != libc::AF_INET {
        return None;
    }
    let inet = unsafe { &*(address as *const libc::sockaddr_in) };
    Some(std::net::Ipv4Addr::from(u32::from_be(inet.sin_addr.s_addr)))
}

/// On Windows the route is not taken: the CLI sits in one place there and answers.
#[cfg(not(unix))]
fn tailscale_interface(_: &std::net::Ipv4Addr) -> bool {
    false
}

/// An address in TEST-NET-1, reached by the default route. Nothing is sent to it.
const ORDINARY: (std::net::Ipv4Addr, u16) = (std::net::Ipv4Addr::new(192, 0, 2, 1), 9);

/// The address this machine would send from to reach `to`. Connecting a UDP socket sends
/// nothing; it only picks a route.
fn source_for(to: (std::net::Ipv4Addr, u16)) -> Option<std::net::Ipv4Addr> {
    let socket = std::net::UdpSocket::bind((std::net::Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect(to).ok()?;
    match socket.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) => Some(ip),
        std::net::IpAddr::V6(_) => None,
    }
}

/// The tailnet address as Tailscale's own CLI says it, where the route did not say one.
fn from_the_cli() -> Option<std::net::Ipv4Addr> {
    // One ceiling for the whole question, not one per place a CLI might be.
    let deadline = std::time::Instant::now() + TAILSCALE_CEILING;
    TAILSCALE_PLACES.iter().find_map(|cli| {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        let out = bounded_output(cli, &["ip", "-4"], left)?;
        out.lines()
            .find_map(|l| l.trim().parse().ok())
            .filter(tailnet)
            .filter(on_this_machine)
    })
}

/// Whether an address is one Tailscale hands out: `100.64.0.0/10`. The CLI's word alone is not
/// taken — whatever is first on `PATH` under that name could print `0.0.0.0`, and the gateway
/// would have listened there.
fn tailnet(ip: &std::net::Ipv4Addr) -> bool {
    const SHARED: u8 = 100;
    const TOP_TWO_BITS: u8 = 0b1100_0000;
    const RANGE: u8 = 0b0100_0000;
    let [first, second, ..] = ip.octets();
    first == SHARED && second & TOP_TWO_BITS == RANGE
}

/// Whether an interface on this machine holds `ip` right now. Binding a UDP socket to it sends
/// nothing and succeeds only for an address the system has.
fn on_this_machine(ip: &std::net::Ipv4Addr) -> bool {
    std::net::UdpSocket::bind((*ip, 0)).is_ok()
}

/// A small command's stdout, or nothing if it will not start, fails or outlives `ceiling`.
fn bounded_output(program: &str, args: &[&str], ceiling: std::time::Duration) -> Option<String> {
    use std::process::{Command, Stdio};
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window flashing up behind the app.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn().ok()?;
    let deadline = std::time::Instant::now() + ceiling;
    // Polled: the output is one line, far below a pipe's buffer, so nothing needs draining.
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut text = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut text).ok()?;
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An address on a subnet, on an ordinary interface, is not Tailscale's: what a carrier
    /// network hands out looks like that.
    #[test]
    #[cfg(unix)]
    fn an_ordinary_interface_is_not_tailscales() {
        // Loopback is on this machine, held on a subnet, by an interface that is not a tunnel.
        assert!(!tailscale_interface(&std::net::Ipv4Addr::LOCALHOST));
        assert!(!tailscale_interface(&std::net::Ipv4Addr::new(
            100, 64, 0, 1
        )));
    }

    /// Whatever the route says, it is either a tailnet address Tailscale's interface holds or
    /// nothing.
    #[test]
    fn the_routed_tailnet_address_is_one_or_nothing() {
        if let Some(ip) = routed() {
            assert!(tailnet(&ip), "{ip}");
            assert!(tailscale_interface(&ip), "{ip}");
            // Never the address everything else goes out of: that is the network, not the tunnel.
            assert_ne!(Some(ip), source_for(ORDINARY), "{ip}");
        }
    }

    /// The agent can `curl` loopback. It must not be able to approve itself or trust the project.
    #[test]
    fn only_the_window_answers_for_the_person() {
        use axum::http::{HeaderMap, HeaderValue};
        const TOKEN: &str =
            "Bearer kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk";
        set_app_token(&TOKEN["Bearer ".len()..]);
        let bare = HeaderMap::new();
        let mut app = HeaderMap::new();
        app.insert("authorization", HeaderValue::from_static(TOKEN));
        for path in [
            "/api/approve/answer",
            "/api/permissions/trust",
            "/api/mcp/add",
            "/api/plugins/install",
            "/api/pair/begin",
            "/api/term/ws",
            "/api/chat",
            "/api/state",
        ] {
            assert!(!speaks_for_the_person(path, &bare, TOKENLESS), "{path}");
            assert!(speaks_for_the_person(path, &app, TOKENLESS), "{path}");
        }
        // The hook, the bridges and `ask_user` keep what they use.
        assert!(speaks_for_the_person("/api/approve/ask", &bare, TOKENLESS));
        assert!(speaks_for_the_person("/mcp", &bare, TOKENLESS));
        // The gateway keeps nothing tokenless: the agent is on loopback too.
        assert!(!speaks_for_the_person("/api/approve/ask", &bare, &[]));
    }

    /// A daemon is this machine's alone. Phones reach it through the gateway, from loopback.
    #[tokio::test]
    async fn a_daemon_refuses_every_peer_off_loopback() {
        use axum::{Router, body::Body, routing::get};
        use tower_service::Service;
        const TOKEN: &str = "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk";
        set_app_token(TOKEN);
        let mut app = Router::new()
            .route("/api/state", get(|| async { "ok" }))
            .layer(axum::middleware::from_fn(guard));
        let mut ask = async |peer: [u8; 4]| {
            let mut req = Request::new(Body::empty());
            *req.uri_mut() = "/api/state".parse().unwrap();
            let h = req.headers_mut();
            h.insert("host", "127.0.0.1:7777".parse().unwrap());
            h.insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
            req.extensions_mut()
                .insert(ConnectInfo(SocketAddr::from((peer, 50000))));
            app.call(req).await.unwrap().status()
        };
        assert_eq!(ask([127, 0, 0, 1]).await, StatusCode::OK);
        // Even holding the app's own token: the address decides.
        assert_eq!(ask([192, 168, 1, 20]).await, StatusCode::FORBIDDEN);
        assert_eq!(ask([100, 64, 0, 9]).await, StatusCode::FORBIDDEN);
    }

    /// A phone's socket cannot always set a header, so its token may ride as a subprotocol.
    #[test]
    fn a_device_token_is_read_from_the_header_or_the_subprotocol() {
        use axum::http::HeaderValue;
        let mut bearer = HeaderMap::new();
        bearer.insert("authorization", HeaderValue::from_static("Bearer abc"));
        let mut socket = HeaderMap::new();
        socket.insert(
            "sec-websocket-protocol",
            HeaderValue::from_static("keel, keel.abc"),
        );
        assert_eq!(offered(&bearer).collect::<Vec<_>>(), ["abc"]);
        assert_eq!(offered(&socket).collect::<Vec<_>>(), ["abc"]);
        assert_eq!(offered(&HeaderMap::new()).count(), 0);
    }

    /// Only a tailnet address is taken from the CLI: never everywhere, never a public one.
    #[test]
    fn only_a_tailnet_address_is_a_tailnet_address() {
        let ok = |s: &str| tailnet(&s.parse().unwrap());
        assert!(ok("100.64.0.1") && ok("100.127.255.254") && ok("100.101.7.9"));
        for not in [
            "0.0.0.0",
            "127.0.0.1",
            "8.8.8.8",
            "192.168.1.4",
            "100.63.0.1",
            "100.128.0.1",
        ] {
            assert!(!ok(not), "{not}");
        }
    }

    /// A stopped Tailscale still prints its address; one no interface holds is not an address.
    #[test]
    fn an_address_this_machine_does_not_hold_is_not_here() {
        assert!(on_this_machine(&std::net::Ipv4Addr::LOCALHOST));
        // TEST-NET-1: reserved for documentation, on no machine.
        assert!(!on_this_machine(&std::net::Ipv4Addr::new(192, 0, 2, 1)));
    }

    /// A stuck CLI must not hold the caller: it is killed at the ceiling and reads as no answer.
    #[cfg(unix)]
    #[test]
    fn a_command_that_outlives_its_ceiling_reads_as_nothing() {
        let short = std::time::Duration::from_millis(200);
        assert_eq!(bounded_output("sleep", &["5"], short), None);
        assert_eq!(bounded_output("no-such-program-keel", &[], short), None);
        assert_eq!(
            bounded_output("echo", &["100.64.0.1"], short).as_deref(),
            Some("100.64.0.1\n")
        );
    }

    #[test]
    fn a_web_page_cannot_reach_the_loopback_api() {
        use axum::http::{HeaderMap, HeaderValue};
        let with = |pairs: &[(&'static str, &'static str)]| {
            let mut h = HeaderMap::new();
            for (k, v) in pairs {
                h.insert(*k, HeaderValue::from_static(v));
            }
            from_a_page(&h)
        };
        // The app, the hook and `claude`'s MCP client.
        assert_eq!(with(&[("host", "127.0.0.1:7777")]), None);
        assert_eq!(
            with(&[("host", "localhost:7777"), ("sec-fetch-mode", "cors")]),
            None
        );
        // A page, a no-cors GET from one, and a rebound name.
        assert!(
            with(&[
                ("host", "127.0.0.1:7777"),
                ("origin", "https://evil.example")
            ])
            .is_some()
        );
        assert!(with(&[("host", "127.0.0.1:7777"), ("sec-fetch-site", "cross-site")]).is_some());
        // The desktop app's webview is a page, but Keel's own: its origin *and* the token it
        // handed this daemon on stdin. The origin alone is every Tauri app on the machine.
        const TOKEN: &str =
            "Bearer kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk";
        set_app_token(&TOKEN["Bearer ".len()..]);
        #[cfg(debug_assertions)]
        for origin in ["http://localhost:1420", "http://127.0.0.1:1420"] {
            assert_eq!(
                with(&[
                    ("host", "127.0.0.1:7777"),
                    ("origin", origin),
                    ("authorization", TOKEN)
                ]),
                None
            );
            assert!(
                with(&[("host", "127.0.0.1:7777"), ("origin", origin)]).is_some(),
                "a development origin still needs the app token"
            );
        }
        assert!(
            with(&[
                ("host", "127.0.0.1:7777"),
                ("origin", "http://127.0.0.1:1421"),
                ("authorization", TOKEN)
            ])
            .is_some(),
            "other local pages are not the development app"
        );

        assert_eq!(
            with(&[
                ("host", "127.0.0.1:7777"),
                ("origin", "tauri://localhost"),
                ("sec-fetch-site", "cross-site"),
                ("authorization", TOKEN)
            ]),
            None
        );
        assert!(
            with(&[("host", "127.0.0.1:7777"), ("origin", "tauri://localhost")]).is_some(),
            "another Tauri app has the same origin and no token"
        );
        assert!(
            with(&[
                ("host", "127.0.0.1:7777"),
                ("origin", "tauri://localhost"),
                ("authorization", "Bearer kkkk")
            ])
            .is_some()
        );
        // The terminal's WebSocket carries it as a subprotocol, since a page cannot set headers.
        const PROTOCOLS: &str =
            "keel, keel.kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk";
        assert_eq!(
            with(&[
                ("host", "127.0.0.1:7777"),
                ("origin", "tauri://localhost"),
                ("sec-websocket-protocol", PROTOCOLS)
            ]),
            None
        );
        assert!(
            with(&[
                ("host", "127.0.0.1:7777"),
                ("origin", "tauri://localhost"),
                ("sec-websocket-protocol", "keel, keel.kkkk")
            ])
            .is_some()
        );
        assert!(
            with(&[
                ("host", "evil.example:7777"),
                ("origin", "tauri://localhost"),
                ("authorization", TOKEN)
            ])
            .is_some(),
            "the app's token does not excuse a rebound name"
        );
        assert!(
            with(&[
                ("host", "127.0.0.1:7777"),
                ("origin", "tauri://localhost.evil.example")
            ])
            .is_some()
        );
        assert!(with(&[("host", "evil.example:7777")]).is_some());
        assert!(with(&[]).is_some(), "no Host at all is not a Keel caller");
    }

    #[test]
    fn a_code_is_six_digits_and_nothing_else() {
        let bytes = random_bytes(4).expect("urandom");
        let n = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 1_000_000;
        let code = format!("{n:06}");
        assert_eq!(code.len(), 6);
        assert!(code.chars().all(|c| c.is_ascii_digit()));
    }

    /// The token is never written down, only its hash. A copy of `paired.json` is not a key.
    #[test]
    fn the_stored_form_is_not_the_token() {
        let token = "abc123";
        let hash = sha256_hex(token);
        assert_ne!(hash, token);
        assert_eq!(hash.len(), 64);
        assert_eq!(hash, sha256_hex(token), "and it is stable");
        assert_ne!(hash, sha256_hex("abc124"));
    }

    /// Only what could be one of the two platforms' tokens is kept.
    #[test]
    fn a_push_token_is_kept_only_when_it_could_be_one() {
        let push = |platform: &str, token: &str| Push {
            platform: platform.into(),
            token: token.into(),
            sandbox: false,
        };
        assert!(push("ios", &"ab".repeat(32)).plausible());
        assert!(push("android", "dGVzdA:APA91b_x-1").plausible());
        for bad in [
            push("web", "abc"),
            push("ios", ""),
            push("ios", "a b"),
            push("ios", "a/b"),
            push("android", &"a".repeat(PUSH_TOKEN + 1)),
        ] {
            assert!(!bad.plausible(), "{bad:?}");
        }
    }

    /// A device waits for the person, and not for ever.
    #[test]
    fn an_unconfirmed_device_counts_only_while_it_can_still_be_confirmed() {
        let device = |confirm: Option<&str>, age: u64| Device {
            id: "a".into(),
            name: "Phone".into(),
            token_sha256: "00".into(),
            issued: (now_seconds() - age).to_string(),
            relay: true,
            confirm: confirm.map(str::to_string),
            push: None,
        };
        assert!(
            device(None, 1_000_000).live(),
            "a confirmed device does not age"
        );
        assert!(device(Some("482913"), 5).live());
        assert!(!device(Some("482913"), CODE_SECONDS + 5).live());
    }

    /// A store that will not parse must read as *no* devices. Failing the other way would let a
    /// corrupt file open the door rather than close it.
    #[test]
    fn an_unparseable_store_grants_nothing() {
        let store: Store = serde_json::from_str("{ not json").unwrap_or_default();
        assert!(store.devices.is_empty());
    }
}
