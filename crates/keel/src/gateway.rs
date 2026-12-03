//! The one process a phone reaches: pairing, and a door to every open project.
//!
//! Each project's daemon is on a random loopback port that changes with every launch, so there
//! was nothing stable to put in a QR code, and a pairing code lived in whichever daemon minted
//! it. The gateway is started once by the app, on one port that stays the same, and holds two
//! listeners that are deliberately different routers:
//!
//! - **Loopback, for the app.** Start and cancel pairing, revoke, choose the reach, read the
//!   status. Every route needs the app's token — the agent is on loopback too, and loopback alone
//!   would let it pair itself a phone and approve its own commands.
//! - **The network, for a paired phone.** Redeem a code, list the open projects, and be forwarded
//!   to one of them (`proxy`). It exists only while the reach is on *and* a device is paired or a
//!   code the person just asked for is pending; [`reach`] owns it and is the only thing that
//!   opens or closes it.
//!
//! Which listener a request arrived on is what decides its rules, not the peer's address: a
//! request to this machine's own network address is still a request from the network.

mod account;
mod frame;
mod page;
mod proxy;
mod push;
mod relay;
mod seal;
mod session;

pub use relay::dialable as relay_dialable;

use crate::{lock::Locked, pair, prefs::Prefs, serve::in_blocking};
use anyhow::Context;
use axum::{
    Json, Router,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{any, delete, get, post},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{Notify, oneshot, watch};

/// The reach values the app sends and reads. `Prefs::bind` stores `loopback` for the first.
const OFF: &str = "off";
const TAILSCALE: &str = "tailscale";
const LAN: &str = "lan";
/// "4G": through the relay Oya runs. Offered only by a gateway that was given a relay to dial.
const RELAY: &str = "relay";

/// How often the network address is looked at again while the port is wanted: a laptop changes
/// Wi-Fi, and Tailscale comes up after the app does.
const TICK: Duration = Duration::from_secs(30);

/// How long a request waits for the listener to follow what it just changed.
const SETTLE: Duration = Duration::from_secs(5);

/// How long a pairing waits for the relay: a full dial and its first heartbeat.
const RELAY_SETTLE: Duration = Duration::from_secs(20);

/// How long `GET /api/gateway?after=` holds an answer when nothing has changed. Well inside the
/// app's 90-second ceiling for an ordinary request.
const HELD: Duration = Duration::from_secs(25);

/// A listener that was just closed gives its port back a moment later, so opening the same
/// address again is tried a few times before it is called taken.
const BIND_TRIES: u32 = 5;
const BIND_PAUSE: Duration = Duration::from_millis(200);

/// How many connections the network listener serves at once. A phone uses a handful; the rest
/// is headroom, and far below what would leave the app's own door without a descriptor.
const CONNECTIONS: usize = 64;

/// How long a peer has to send a request's head before the connection is closed.
const HEAD_TIME: Duration = Duration::from_secs(10);

/// How much of a path's hash names a project. Enough to be unique among open projects.
const ID_LENGTH: usize = 16;

/// The QR's side, in the page's pixels, and its colours: dark on light, because many scanners
/// fail on an inverted code.
const QR_SIDE: u32 = 176;
const QR_DARK: &str = "#1a1a1a";
const QR_LIGHT: &str = "#f7f5f0";

/// An address in TEST-NET-1. Nothing is sent to it: connecting a UDP socket only asks the
/// system which of its addresses it would send from.
const ELSEWHERE: (Ipv4Addr, u16) = (Ipv4Addr::new(192, 0, 2, 1), 9);

const NO_REACH: &str = "Choose Tailscale or This Wi-Fi first.";
const TAILSCALE_DOWN: &str =
    "Tailscale isn't running or signed in on this computer. Start it, then try again.";
const NO_NETWORK: &str =
    "This computer has no local network address. Connect to a network, then try again.";
const NOT_LISTENING: &str = "Oya Factory couldn't start listening for phones.";
const NOT_PAIRED: &str = "Pair this device in Oya Factory first.";
const RELAY_UNREACHABLE: &str = "Couldn't make a pairing code: Oya can't be reached. Check this computer's internet connection.";
const RELAY_REFUSED: &str =
    "4G is paused: this Oya account isn't on a paid plan. Paired phones can't connect.";
const RELAY_SIGNED_OUT: &str = "Sign in to Oya to use 4G.";
const RELAY_UNCHECKED: &str =
    "Couldn't check your Oya plan: oyabrowser.com didn't answer. Try again in a moment.";
const RELAY_THROUGH: &str = "Any network, through Oya";
const PAIRING_IS_LOCAL: &str = "Pairing is done on the computer.";
const NOT_OPEN: &str = "That project is not open.";

/// How the gateway was started.
pub struct Options {
    /// The loopback port, and the port on the network address.
    pub port: u16,
    /// The port it would have had if it had been free; shown when they differ.
    pub usual: u16,
    /// For tests: a loopback address to stand for "the network" on a machine that has none.
    pub outer: Option<SocketAddr>,
    /// The relay to dial for the "4G" reach. Without one there is no such reach: a stored
    /// choice of it reads as off, and the app is not offered it.
    pub relay: Option<String>,
}

/// One open project, as the app registered it.
#[derive(Deserialize)]
struct Registered {
    path: String,
    port: u16,
    token: String,
}

#[derive(Clone)]
struct Project {
    id: String,
    name: String,
    port: u16,
    token: String,
}

/// What a phone is told about a project: enough to pick one, and never where it is on disk.
#[derive(Serialize)]
struct ProjectView {
    id: String,
    name: String,
}

/// What [`reach`] last decided.
#[derive(Clone, Default)]
struct Reach {
    mode: String,
    listening: Option<SocketAddr>,
    why: Option<String>,
    /// The newest request this decision was made after; see [`Gateway::decided`].
    answered: u64,
}

/// Where a phone can reach this computer, when anywhere.
#[derive(Clone, Copy, PartialEq)]
enum Target {
    /// A listener on a network address.
    Listen(SocketAddr),
    /// A connection out to the relay.
    Relay,
}

/// The way in while it is open: a listener, or the relay connection. Dropping `stop` is what
/// closes either.
struct Open {
    target: Target,
    stop: oneshot::Sender<()>,
}

struct Inner {
    options: Options,
    projects: Mutex<Vec<Project>>,
    /// Anything that might change whether the port should be open.
    wake: Notify,
    /// Moves whenever the port closes or a device is revoked; every forwarded stream ends on it.
    epoch: watch::Sender<u64>,
    reach: watch::Sender<Reach>,
    /// Moves whenever what the app shows has changed.
    changes: watch::Sender<u64>,
    client: proxy::Client,
    /// What the relay connection is doing, when there is one to speak of.
    relay: watch::Sender<relay::State>,
    /// How many requests have asked [`reach`] to decide again.
    asked: std::sync::atomic::AtomicU64,
    /// Dial the relay now, whatever it was waiting for.
    redial: Notify,
    /// This computer's relay keys, read from disk the first time they are needed.
    keys: tokio::sync::OnceCell<Arc<relay::Keys>>,
    /// The Oya account whose plan pays for the relay.
    account: Arc<account::Account>,
    /// The open projects whose notices are being followed for push (`push.rs`).
    followers: Mutex<std::collections::HashMap<String, tokio::task::AbortHandle>>,
}

/// The gateway's shared state; cheap to clone.
#[derive(Clone)]
pub struct Gateway(Arc<Inner>);

/// What the app's Devices section draws.
#[derive(Serialize)]
struct View {
    version: u64,
    port: u16,
    usual: u16,
    reach: String,
    listening: Option<String>,
    why: Option<String>,
    /// Whether a pairing code can still be redeemed.
    pending: bool,
    /// The relay connection; absent when this gateway has no relay, and then "4G" is not offered.
    relay: Option<relay::State>,
    /// The Oya account 4G is paid through; absent with the relay, for the same reason.
    account: Option<account::Shown>,
    devices: Vec<pair::DeviceView>,
}

/// A pairing code and everything that shows it.
#[derive(Serialize)]
struct Begun {
    /// The six digits to type. Absent through the relay, where the link's secret takes their
    /// place and is never typed.
    code: Option<String>,
    expires_in: u64,
    /// The view's version when the code was minted: a later view with nothing pending means
    /// this code is gone.
    version: u64,
    address: String,
    url: String,
    svg: String,
}

type Refusal = (StatusCode, String);

/// Run the gateway until the app lets go of its stdin.
pub async fn run(options: Options) -> anyhow::Result<()> {
    // no-blocking: the gateway's entry point, before any executor work is shared.
    let local = SocketAddr::from((Ipv4Addr::LOCALHOST, options.port));
    let listener = tokio::net::TcpListener::bind(local)
        .await
        .with_context(|| format!("binding {local} for the gateway"))?;
    let gateway = Gateway::new(options);
    if gateway.0.options.relay.is_some() {
        tokio::spawn(watch_account(gateway.clone()));
        // Not waited for: a keychain that puts up a prompt, or is locked, must not hold every
        // other request behind it, the free reaches included. The relay follows the key.
        let account = gateway.0.account.clone();
        tokio::spawn(async move { account.load().await });
    }
    watch_stdin(gateway.clone());
    tokio::spawn(reach(gateway.clone()));
    axum::serve(listener, gateway.local())
        .await
        .context("serving the gateway")
}

/// Settings is told whenever the account changes: a sign-in that finishes in the browser has
/// nobody in the app waiting on a request for it.
async fn watch_account(gateway: Gateway) {
    // no-blocking: a long-lived task waiting on a channel.
    let mut shown = gateway.0.account.watch();
    while shown.changed().await.is_ok() {
        gateway.touch();
    }
}

/// The app's end of the pipe: its token first, then one line of JSON each time the set of open
/// projects changes, and the end of it when the app is gone — however it went.
///
/// The registry travels here rather than over HTTP because it carries each daemon's token, and
/// this pipe is the one channel nothing else on the machine can read.
fn watch_stdin(gateway: Gateway) {
    // The registry starts a follower per project (`push::track`), which is a task on this
    // runtime: the reading thread is not one of its own, so it is let in.
    let runtime = tokio::runtime::Handle::current();
    std::thread::spawn(move || {
        let _inside = runtime.enter();
        use std::io::BufRead;
        let mut lines = std::io::stdin().lock().lines();
        match lines.next() {
            Some(Ok(token)) => pair::set_app_token(&token),
            _ => std::process::exit(0),
        }
        for line in lines.map_while(Result::ok) {
            if let Ok(list) = serde_json::from_str::<Vec<Registered>>(&line) {
                gateway.register(list);
            }
        }
        // The gateway owns no child processes, so there is nothing to stop first.
        std::process::exit(0);
    });
}

/// A project's id: stable for a path, and saying nothing about it.
fn project_id(path: &str) -> String {
    let real = std::fs::canonicalize(path)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.to_string());
    let hash = Sha256::digest(real.as_bytes());
    let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    hex[..ID_LENGTH].to_string()
}

impl Gateway {
    fn new(options: Options) -> Self {
        Self(Arc::new(Inner {
            options,
            projects: Mutex::default(),
            wake: Notify::new(),
            epoch: watch::Sender::new(0),
            reach: watch::Sender::new(Reach::default()),
            changes: watch::Sender::new(0),
            client: proxy::client(),
            relay: watch::Sender::new(relay::State::idle()),
            asked: std::sync::atomic::AtomicU64::new(0),
            redial: Notify::new(),
            keys: tokio::sync::OnceCell::new(),
            account: account::Account::new(),
            followers: Mutex::default(),
        }))
    }

    /// Replace the set of open projects with what the app says is open now.
    fn register(&self, list: Vec<Registered>) {
        let projects = list
            .into_iter()
            .map(|r| Project {
                id: project_id(&r.path),
                name: std::path::Path::new(&r.path)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "Project".to_string()),
                port: r.port,
                token: r.token,
            })
            .collect::<Vec<_>>();
        push::track(self, &projects);
        *self.0.projects.locked() = projects;
    }

    fn project(&self, id: &str) -> Option<Project> {
        self.0
            .projects
            .locked()
            .iter()
            .find(|p| p.id == id)
            .cloned()
    }

    /// Say that what the app shows has changed.
    fn touch(&self) {
        self.0.changes.send_modify(|v| *v += 1);
    }

    /// End every stream a phone has open.
    fn cut(&self) {
        self.0.epoch.send_modify(|v| *v += 1);
    }

    /// Have [`reach`] decide again, and wait for a decision that *began* after this call.
    ///
    /// Requests are numbered, and a decision says which number it had seen when it started
    /// looking. Counting decisions was not enough: one already looking when Cancel arrived
    /// answered "still open", and Cancel returned with the port open behind it. The wake leaves
    /// a permit, so a decision always starts after this number was taken.
    async fn decided(&self) -> Reach {
        use std::sync::atomic::Ordering;
        let mine = self.0.asked.fetch_add(1, Ordering::SeqCst) + 1;
        self.0.wake.notify_one();
        let mut reach = self.0.reach.subscribe();
        let _ = tokio::time::timeout(SETTLE, reach.wait_for(|r| r.answered >= mine)).await;
        reach.borrow().clone()
    }

    /// Wait for the listener a new code needs: the decision made after the code was minted,
    /// which is open, or says why not.
    async fn opened(&self) -> Reach {
        self.decided().await
    }

    async fn view(&self) -> View {
        // Read first: a channel's borrow must not be held across the wait for the device list.
        // The version before the list it stamps: a pairing that lands in between then costs one
        // more read, where the other order showed an old list under a new version for good.
        let version = *self.0.changes.borrow();
        let devices = pair::devices().await.0;
        let reach = self.0.reach.borrow().clone();
        View {
            version,
            port: self.0.options.port,
            usual: self.0.options.usual,
            reach: reach.mode,
            listening: reach.listening.map(|a| a.to_string()),
            why: reach.why,
            pending: pair::pending_until().is_some(),
            relay: self
                .0
                .options
                .relay
                .as_ref()
                .map(|_| self.0.relay.borrow().clone()),
            account: self
                .0
                .options
                .relay
                .as_ref()
                .map(|_| self.0.account.shown()),
            devices,
        }
    }

    /// Say what the relay connection is doing now.
    fn relay_is(&self, state: relay::State) {
        if self.0.relay.send_replace(state.clone()) != state {
            self.touch();
        }
    }

    /// This computer's relay keys.
    async fn keys(&self) -> Result<Arc<relay::Keys>, String> {
        let load = || async { in_blocking(relay::Keys::load).await.map(Arc::new) };
        self.0.keys.get_or_try_init(load).await.cloned()
    }

    /// Wait for the relay connection a new code needs: up, or the answer to a dial made after
    /// this was asked. An older "reconnecting" is not an answer; the dial is made now.
    async fn relayed(&self) -> relay::State {
        let asked = self.0.relay.borrow().tries;
        self.0.wake.notify_one();
        self.0.redial.notify_one();
        let mut state = self.0.relay.subscribe();
        let answered = |s: &relay::State| s.connected() || (s.settled() && s.tries > asked);
        let _ = tokio::time::timeout(RELAY_SETTLE, state.wait_for(answered)).await;
        state.borrow().clone()
    }

    /// Start dialling the relay; `Open` ends it.
    async fn dial(&self) -> Result<Open, String> {
        let url = self.0.options.relay.clone().ok_or(NOT_LISTENING)?;
        let keys = self.keys().await?;
        let (stop, stopped) = oneshot::channel::<()>();
        tokio::spawn(relay::run(self.clone(), url, keys, stopped));
        Ok(Open {
            target: Target::Relay,
            stop,
        })
    }

    /// The app's routes. Every one needs the app's token.
    fn local(&self) -> Router {
        Router::new()
            .route("/api/pair/begin", post(begin).delete(cancel))
            .route("/api/pair/devices/{id}", delete(revoke))
            .route("/api/pair/devices/{id}/confirm", post(confirm))
            .route("/api/reach", post(set_reach))
            .route("/api/gateway", get(status))
            .route("/api/account", delete(sign_out))
            .route("/api/account/sign-in", post(sign_in).delete(cancel_sign_in))
            .route("/api/account/check", post(check_account))
            .layer(axum::middleware::from_fn(local_guard))
            .layer(axum::middleware::from_fn(crate::serve::report_failures))
            .layer(axum::middleware::from_fn(crate::serve::cors))
            .with_state(self.clone())
    }

    /// A phone's routes. Redeeming a code is the only one open to a device with no token.
    fn remote(&self) -> Router {
        Router::new()
            .route("/pair", get(page::pair))
            .route("/assets/{name}", get(page::asset))
            .route("/api/pair/complete", post(complete))
            .route("/api/projects", get(projects))
            .route("/api/push", post(push::register).delete(push::register))
            .route("/p/{id}/{*rest}", any(forward))
            .layer(axum::middleware::from_fn_with_state(
                self.clone(),
                remote_guard,
            ))
            // Outside the guard, so a refused phone is reported as well as a failed one: the
            // route pattern and the status, never the path, which names a project, or the body.
            // Without it a phone on Wi-Fi or Tailscale could fail every request and nothing said.
            .layer(axum::middleware::from_fn(crate::serve::report_failures))
            .with_state(self.clone())
    }

    /// Open the way in that `target` names.
    async fn open(&self, target: Target) -> Result<Open, String> {
        match target {
            Target::Listen(addr) => self.listen(addr).await,
            Target::Relay => self.dial().await,
        }
    }

    /// Start answering on `addr`.
    async fn listen(&self, addr: SocketAddr) -> Result<Open, String> {
        let mut tries = 0;
        let listener = loop {
            match tokio::net::TcpListener::bind(addr).await {
                Ok(listener) => break listener,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && tries < BIND_TRIES => {
                    tries += 1;
                    tokio::time::sleep(BIND_PAUSE).await;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                    return Err(format!(
                        "Port {} is in use on {}, so Oya Factory can't listen for phones. \
                         Free it, then try again.",
                        addr.port(),
                        addr.ip()
                    ));
                }
                // The address went away between choosing it and listening on it.
                Err(e) if e.kind() == std::io::ErrorKind::AddrNotAvailable => {
                    return Err(format!(
                        "This computer no longer has the address {}. Check the connection, \
                         then try again.",
                        addr.ip()
                    ));
                }
                Err(e) => return Err(format!("{NOT_LISTENING} {e}")),
            }
        };
        let (stop, stopped) = oneshot::channel::<()>();
        // A socket from the network is never a relayed session, whatever it says of itself.
        let app = self.remote().layer(axum::middleware::from_fn(unrelayed));
        tokio::spawn(accept(listener, app, stopped));
        Ok(Open {
            target: Target::Listen(addr),
            stop,
        })
    }

    /// Stop answering: the listener goes, and so does every stream that came through it.
    fn close(&self, open: Open) {
        drop(open.stop);
        self.cut();
    }
}

/// Serves the network listener until `stopped` resolves, then drops every connection it has.
///
/// Its own loop rather than `axum::serve`, which has no ceiling on anything: a peer with no
/// token could hold a few hundred half-sent requests open for ever, take every descriptor the
/// process has, and with them the app's own door — so nothing could be revoked while it held
/// on. And its graceful shutdown let a request parked before the reach went Off be finished
/// and served afterwards. Here the connections are counted, a request's head has a deadline,
/// and closing the listener ends them all.
async fn accept(listener: tokio::net::TcpListener, app: Router, stopped: oneshot::Receiver<()>) {
    let permits = Arc::new(tokio::sync::Semaphore::new(CONNECTIONS));
    let mut connections = tokio::task::JoinSet::new();
    tokio::pin!(stopped);
    loop {
        // A permit first, so a connection past the cap waits in the system's queue, unread.
        let permit = tokio::select! {
            _ = &mut stopped => break,
            permit = permits.clone().acquire_owned() => permit,
        };
        let socket = tokio::select! {
            _ = &mut stopped => break,
            socket = listener.accept() => socket,
        };
        while connections.try_join_next().is_some() {}
        let (Ok(permit), Ok((socket, _))) = (permit, socket) else {
            // Out of descriptors, most likely. Not a reason to spin.
            tokio::time::sleep(BIND_PAUSE).await;
            continue;
        };
        let app = app.clone();
        connections.spawn(async move {
            let _held = permit;
            serve_connection(socket, app).await;
        });
    }
    // Dropping the set aborts every connection still open.
}

/// One connection from the network — a socket, or a relayed stream's pipe (`session.rs`):
/// HTTP/1, upgrades allowed, and a deadline on each head.
async fn serve_connection<I>(socket: I, app: Router)
where
    I: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    use hyper_util::rt::{TokioIo, TokioTimer};
    use tower_service::Service;
    let service = hyper::service::service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
        let mut app = app.clone();
        async move { app.call(req.map(axum::body::Body::new)).await }
    });
    let _ = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEAD_TIME)
        .serve_connection(TokioIo::new(socket), service)
        .with_upgrades()
        .await;
}

/// The reach the person chose, as the app names it. Anything unreadable is the closed one, and
/// so is "4G" on a gateway with no relay to dial (`relay` false): a release build today.
fn mode(relay: bool) -> &'static str {
    match Prefs::load().bind.as_deref() {
        Some(LAN) => LAN,
        Some(TAILSCALE) => TAILSCALE,
        Some(RELAY) if relay => RELAY,
        _ => OFF,
    }
}

/// This machine's address on its local network, if it has one.
fn lan_ip() -> Option<Ipv4Addr> {
    let socket = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect(ELSEWHERE).ok()?;
    match socket.local_addr().ok()?.ip() {
        // A public address is not "this Wi-Fi", and listening on one is not what was chosen.
        IpAddr::V4(ip) if ip.is_private() || ip.is_link_local() => Some(ip),
        _ => None,
    }
}

/// Where the network listener should be right now: nowhere unless the reach is on *and* a
/// device is paired or a code is pending. An error is a reach that is wanted and cannot be had.
fn wanted(
    port: u16,
    outer: Option<SocketAddr>,
    relay: bool,
) -> (&'static str, Result<Option<Target>, String>) {
    let mode = mode(relay);
    if mode == OFF || !(pair::pending_until().is_some() || pair::any_paired(mode == RELAY)) {
        return (mode, Ok(None));
    }
    if mode == RELAY {
        return (mode, Ok(Some(Target::Relay)));
    }
    if let Some(outer) = outer {
        return (mode, Ok(Some(Target::Listen(outer))));
    }
    let ip = if mode == TAILSCALE {
        pair::tailscale_ip().ok_or(TAILSCALE_DOWN)
    } else {
        lan_ip().ok_or(NO_NETWORK)
    };
    let target = ip.map(|ip| Some(Target::Listen(SocketAddr::from((ip, port)))));
    (mode, target.map_err(String::from))
}

/// Resolves when the pending code expires; never, when none is pending.
async fn expiry() {
    match pair::pending_until() {
        Some(at) => {
            let left = at.saturating_duration_since(std::time::Instant::now());
            // A little past it, so the code reads as expired when the decision is made.
            tokio::time::sleep(left + BIND_PAUSE).await;
        }
        None => std::future::pending().await,
    }
}

/// Owns the network listener: the only place it is opened or closed.
///
/// Decides again whenever something says it might have changed (a code asked for, redeemed or
/// cancelled, a device revoked, the reach chosen), when the pending code expires, and on a tick
/// for an address that moved. Each decision is published, so a request can wait for it.
async fn reach(gateway: Gateway) {
    let mut open: Option<Open> = None;
    loop {
        // Read before looking: whatever was asked up to here is what this decision answers.
        let answered = gateway.0.asked.load(std::sync::atomic::Ordering::SeqCst);
        let (port, outer) = (gateway.0.options.port, gateway.0.options.outer);
        let relay = gateway.0.options.relay.is_some();
        let (mode, target) = in_blocking(move || wanted(port, outer, relay)).await;
        let (target, mut why) = match target {
            Ok(target) => (target, None),
            Err(why) => (None, Some(why)),
        };
        if open.as_ref().map(|o| o.target) != target {
            if let Some(was) = open.take() {
                gateway.close(was);
            }
            if let Some(target) = target {
                match gateway.open(target).await {
                    Ok(now) => open = Some(now),
                    Err(e) => why = Some(e),
                }
            }
        }
        let next = Reach {
            mode: mode.to_string(),
            listening: open.as_ref().and_then(|o| match o.target {
                Target::Listen(addr) => Some(addr),
                Target::Relay => None,
            }),
            why,
            answered,
        };
        let was = gateway.0.reach.send_replace(next.clone());
        if (was.mode, was.listening, was.why) != (next.mode, next.listening, next.why) {
            gateway.touch();
        }
        tokio::select! {
            _ = gateway.0.wake.notified() => {}
            _ = expiry() => {}
            _ = tokio::time::sleep(TICK) => {}
        }
    }
}

/// The app's door: this machine, not a web page, and holding the app's token. Nothing is
/// tokenless here.
async fn local_guard(req: Request, next: Next) -> Result<Response, Refusal> {
    // no-blocking: header comparisons only.
    pair::local_ok(req.uri().path(), req.headers(), &[])?;
    Ok(next.run(req).await)
}

/// The epoch as it stood before a request's device was checked; see [`remote_guard`].
#[derive(Clone)]
struct Cut(watch::Receiver<u64>);

/// Splits `/p/<id>/<rest>` into the project's id and the path its daemon is asked for.
fn forwarded(path: &str) -> Option<(&str, &str)> {
    let after = path.strip_prefix("/p/")?;
    let slash = after.find('/')?;
    Some((&after[..slash], &after[slash..]))
}

/// Removes the mark of a relayed session from a request that arrived on the network listener.
///
/// The mark is a header (`pair::RELAY_SESSION`) that `session.rs` sets on every relayed request
/// and that decides which reach a token or a code is good for, and what confirmation code a
/// pairing shows. A phone's own copy is dropped inside a session; without this, anything on the
/// Wi-Fi or the tailnet could send one and be taken for a relayed phone.
async fn unrelayed(mut req: Request, next: Next) -> Response {
    // no-blocking: removes a header.
    req.headers_mut().remove(pair::RELAY_SESSION);
    next.run(req).await
}

/// A phone's door: a paired device's token, except to redeem the code that earns one.
async fn remote_guard(
    State(gateway): State<Gateway>,
    mut req: Request,
    next: Next,
) -> Result<Response, Refusal> {
    // no-blocking: the device list is read off the executor.
    // Subscribed before the device is checked: a revoke that lands after the check then still
    // ends this request's stream, where a subscription taken later never saw it.
    req.extensions_mut()
        .insert(Cut(gateway.0.epoch.subscribe()));
    let path = req.uri().path();
    // Redeeming a code, and the page that does it: a phone has no token until these work.
    if path == "/api/pair/complete" || page::public(path) {
        return Ok(next.run(req).await);
    }
    // No daemon routes these any more; this is the sentence, not the lock.
    if forwarded(path).is_some_and(|(_, rest)| rest.starts_with("/api/pair")) {
        return Err((StatusCode::FORBIDDEN, PAIRING_IS_LOCAL.to_string()));
    }
    let headers = req.headers().clone();
    if !in_blocking(move || pair::device_ok(&headers)).await {
        return Err((StatusCode::UNAUTHORIZED, NOT_PAIRED.to_string()));
    }
    Ok(next.run(req).await)
}

/// The computer's name, for the phone to label what it paired with.
fn computer_name() -> String {
    hostname::get()
        .ok()
        .and_then(|n| n.into_string().ok())
        .map(|n| n.trim_end_matches(".local").to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "This computer".to_string())
}

/// Percent-encodes everything but the characters a query value may always carry.
fn encoded(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// What the QR says: the page on this gateway that redeems the code, and the code.
///
/// An ordinary address, so a phone's camera opens it in the browser with nothing installed;
/// a link of Oya Factory's own kind was a code nothing could read. The code is in the
/// fragment, which a browser keeps to itself. Versioned, so a client can tell what it has.
fn pairing_url(code: &str, addr: SocketAddr, name: &str) -> String {
    format!("http://{addr}/pair#v=1&c={code}&n={}", encoded(name))
}

fn qr(url: &str) -> Result<String, String> {
    use qrcode::render::svg::Color;
    let code = qrcode::QrCode::new(url.as_bytes()).map_err(|e| e.to_string())?;
    Ok(code
        .render::<Color>()
        .min_dimensions(QR_SIDE, QR_SIDE)
        .dark_color(Color(QR_DARK))
        .light_color(Color(QR_LIGHT))
        .build())
}

/// What a relay pairing link says: where the relay is, which computer, the fingerprint of the
/// key that computer must prove it holds, and the secret that pairs. All of it after the `#`,
/// which a browser never sends to a server — the relay serves the page and learns none of it.
fn relay_link(origin: &str, keys: &relay::Keys, secret: &str, name: &str) -> String {
    format!(
        "{origin}/pair#v=2&r={}&k={}&s={secret}&n={}",
        keys.id,
        keys.identity.fingerprint(),
        encoded(name)
    )
}

/// A code nobody can redeem must not sit there holding the reach open.
fn abandon(gateway: &Gateway, why: String) -> Refusal {
    pair::cancel();
    gateway.0.wake.notify_one();
    (StatusCode::SERVICE_UNAVAILABLE, why)
}

/// `POST /api/pair/begin`: a code, and the QR that carries it — once the way in is really open.
async fn begin(State(gateway): State<Gateway>) -> Result<Json<Begun>, Refusal> {
    // no-blocking: the preference is read off the executor; the rest is memory and a channel.
    let relay = gateway.0.options.relay.clone();
    let offered = relay.is_some();
    let mode = in_blocking(move || mode(offered)).await;
    if mode == OFF {
        return Err((StatusCode::CONFLICT, NO_REACH.to_string()));
    }
    if let (RELAY, Some(relay)) = (mode, relay) {
        return begin_relayed(&gateway, &relay).await;
    }
    let code = pair::begin().await?.0;
    let reach = gateway.opened().await;
    let Some(addr) = reach.listening else {
        let why = reach.why.unwrap_or_else(|| NOT_LISTENING.to_string());
        return Err(abandon(&gateway, why));
    };
    let url = pairing_url(&code.code, addr, &computer_name());
    let svg = qr(&url).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    gateway.touch();
    Ok(Json(Begun {
        code: Some(code.code),
        expires_in: code.expires_in,
        version: *gateway.0.changes.borrow(),
        address: addr.to_string(),
        url,
        svg,
    }))
}

/// Pairing through the relay: a link instead of digits, once the relay connection is up.
async fn begin_relayed(gateway: &Gateway, relay: &str) -> Result<Json<Begun>, Refusal> {
    let keys = gateway
        .keys()
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let code = pair::begin_secret().await?.0;
    let state = gateway.relayed().await;
    if !state.connected() {
        let why = match state.state {
            "refused" => match state.reason.as_deref() {
                Some("signed-out") => RELAY_SIGNED_OUT,
                Some("unchecked") => RELAY_UNCHECKED,
                _ => RELAY_REFUSED,
            },
            _ => RELAY_UNREACHABLE,
        };
        return Err(abandon(gateway, why.to_string()));
    }
    let url = relay_link(
        &relay::link_origin(relay),
        &keys,
        &code.code,
        &computer_name(),
    );
    let svg = qr(&url).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    gateway.touch();
    Ok(Json(Begun {
        code: None,
        expires_in: code.expires_in,
        version: *gateway.0.changes.borrow(),
        address: RELAY_THROUGH.to_string(),
        url,
        svg,
    }))
}

/// `DELETE /api/pair/begin`: the dialog was closed, so the code and its open port go now.
async fn cancel(State(gateway): State<Gateway>) -> Json<View> {
    // no-blocking: memory, then a wait on the listener's channel.
    pair::cancel();
    gateway.decided().await;
    Json(gateway.view().await)
}

/// `DELETE /api/pair/devices/{id}`: the device loses access at once, open streams included.
async fn revoke(State(gateway): State<Gateway>, id: Path<String>) -> Result<Json<View>, Refusal> {
    // no-blocking: `pair::revoke` does its own work off the executor.
    let _removed = pair::revoke(id).await?;
    gateway.cut();
    gateway.decided().await;
    gateway.touch();
    Ok(Json(gateway.view().await))
}

/// `POST /api/pair/devices/{id}/confirm`: the person checked the code on both screens, and
/// this is their phone. Until then a device paired through the relay can do nothing.
async fn confirm(
    State(gateway): State<Gateway>,
    Path(id): Path<String>,
) -> Result<Json<View>, Refusal> {
    in_blocking(move || pair::confirm(&id)).await?;
    gateway.0.wake.notify_one();
    gateway.touch();
    Ok(Json(gateway.view().await))
}

#[derive(Deserialize)]
struct ReachBody {
    reach: String,
}

/// `POST /api/reach`: choose how phones reach this computer. Takes effect now, not at a restart.
async fn set_reach(
    State(gateway): State<Gateway>,
    Json(body): Json<ReachBody>,
) -> Result<Json<View>, Refusal> {
    let stored = match body.reach.as_str() {
        OFF => "loopback",
        TAILSCALE => TAILSCALE,
        LAN => LAN,
        RELAY if gateway.0.options.relay.is_some() => RELAY,
        _ => return Err((StatusCode::BAD_REQUEST, "No such reach.".to_string())),
    };
    in_blocking(move || Prefs::set_bind(stored)).await;
    // A code made for one reach is not left redeemable on another.
    pair::cancel();
    gateway.0.redial.notify_one();
    gateway.decided().await;
    Ok(Json(gateway.view().await))
}

/// `POST /api/account/sign-in`: open oyabrowser.com in the person's browser and wait for it to
/// come back. Answers at once; the view says how it went.
async fn sign_in(State(gateway): State<Gateway>) -> Json<View> {
    // no-blocking: binds a loopback port; opening the browser is done off the executor.
    let runtime = tokio::runtime::Handle::current();
    let open = move |url: String| {
        if account::stubbed() {
            // A test's stand-in for oyabrowser.com is asked for the page; nothing is opened.
            runtime.spawn(reqwest::get(url));
        } else {
            let _ = open::that_detached(url);
        }
    };
    gateway.0.account.sign_in(open).await;
    Json(gateway.view().await)
}

/// `DELETE /api/account/sign-in`: give up a sign-in under way.
async fn cancel_sign_in(State(gateway): State<Gateway>) -> Json<View> {
    // no-blocking: ends a task and changes a value in memory.
    gateway.0.account.cancel();
    Json(gateway.view().await)
}

/// `DELETE /api/account`: forget the account's key on this computer. The relay connection ends
/// with it; paired phones stay paired and connect again after the next sign-in.
async fn sign_out(State(gateway): State<Gateway>) -> Json<View> {
    // no-blocking: the keychain is written off the executor, inside `sign_out`.
    gateway.0.account.sign_out().await;
    Json(gateway.view().await)
}

/// `POST /api/account/check`: ask the relay about the plan again now, for a person who has just
/// come back from the billing page.
async fn check_account(State(gateway): State<Gateway>) -> Json<View> {
    // no-blocking: a bounded wait on the relay connection's state.
    gateway.relayed().await;
    Json(gateway.view().await)
}

#[derive(Deserialize)]
struct After {
    after: Option<u64>,
}

/// `GET /api/gateway[?after=<version>]`: what the Devices section draws. With `after`, the
/// answer is held until something changes, so the section follows a phone pairing without
/// asking every second.
async fn status(State(gateway): State<Gateway>, Query(q): Query<After>) -> Json<View> {
    // no-blocking: a wait on a channel; the device list is read off the executor.
    if let Some(after) = q.after {
        let mut changes = gateway.0.changes.subscribe();
        let _ = tokio::time::timeout(HELD, changes.wait_for(|v| *v > after)).await;
    }
    Json(gateway.view().await)
}

/// `POST /api/pair/complete`, from the phone: a code for a token.
async fn complete(
    State(gateway): State<Gateway>,
    headers: axum::http::HeaderMap,
    body: Json<pair::CompleteBody>,
) -> Result<Json<pair::Paired>, Refusal> {
    // no-blocking: `pair::complete` does its own work off the executor.
    let session = headers
        .get(pair::RELAY_SESSION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let paired = pair::complete(body, session).await;
    // When the code is gone, however it went: redeemed opens the list, and five wrong guesses
    // must close the port and the dialog as surely. A guess that changed nothing wakes nothing —
    // this route needs no token, and must not be a way to keep the gateway busy.
    if pair::pending_until().is_none() {
        gateway.0.wake.notify_one();
        gateway.touch();
    }
    paired
}

/// `GET /api/projects`, from the phone: what is open.
async fn projects(State(gateway): State<Gateway>) -> Json<Vec<ProjectView>> {
    // no-blocking: a list in memory.
    let list = gateway.0.projects.locked().clone();
    Json(
        list.into_iter()
            .map(|p| ProjectView {
                id: p.id,
                name: p.name,
            })
            .collect(),
    )
}

/// `/p/<id>/…`, from the phone: that request, made of that project's daemon.
async fn forward(State(gateway): State<Gateway>, req: Request) -> Response {
    // no-blocking: forwarding is I/O the executor is for.
    let path = req.uri().path().to_string();
    let Some((id, rest)) = forwarded(&path) else {
        return (StatusCode::NOT_FOUND, NOT_OPEN).into_response();
    };
    let Some(project) = gateway.project(id) else {
        return (StatusCode::NOT_FOUND, NOT_OPEN).into_response();
    };
    let target = proxy::Target {
        port: project.port,
        token: &project.token,
        rest,
    };
    let cut = match req.extensions().get::<Cut>() {
        Some(Cut(cut)) => cut.clone(),
        None => gateway.0.epoch.subscribe(),
    };
    proxy::forward(&gateway.0.client, target, req, cut, proxy::HEADERS).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A phone is told a project's name and an id, and never where it is on disk.
    #[test]
    fn a_project_id_names_no_path() {
        let id = project_id("/Users/someone/Secret Client/app");
        assert_eq!(id.len(), ID_LENGTH);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(id, project_id("/Users/someone/Secret Client/app"));
        assert_ne!(id, project_id("/Users/someone/Secret Client/api"));
    }

    #[test]
    fn a_forwarded_path_splits_into_project_and_rest() {
        assert_eq!(forwarded("/p/abc/api/state"), Some(("abc", "/api/state")));
        assert_eq!(forwarded("/p/abc/"), Some(("abc", "/")));
        assert_eq!(forwarded("/p/abc"), None);
        assert_eq!(forwarded("/api/projects"), None);
    }

    /// The QR is one address, one code, and a name that cannot break the query.
    #[test]
    fn the_pairing_url_carries_one_host_and_an_encoded_name() {
        let addr: SocketAddr = "100.64.0.7:7787".parse().unwrap();
        let url = pairing_url("482913", addr, "Mo's MacBook & co");
        assert_eq!(
            url,
            "http://100.64.0.7:7787/pair#v=1&c=482913&n=Mo%27s%20MacBook%20%26%20co"
        );
        let svg = qr(&url).unwrap();
        assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"));
        assert!(svg.contains(QR_DARK) && svg.contains(QR_LIGHT));
    }
}
