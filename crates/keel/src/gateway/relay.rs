//! The gateway's connection out to the relay: how a phone on any network reaches a computer
//! that accepts no connections at all.
//!
//! Both sides dial out — this computer here, the phone from wherever it is — and the relay
//! carries bytes between them. So "4G" opens no port, raises no firewall prompt and needs
//! nothing installed; what it needs is this one socket, kept up for exactly as long as the
//! reach rule says a phone may reach the computer, and not a moment longer.
//!
//! Each phone the relay announces becomes a sealed session (`session.rs`) on a numbered
//! channel. This file only keeps the socket: dialling, the heartbeat that tells a dead relay
//! from a quiet one, backing off when it drops, and saying which of those is happening.

use super::{Gateway, seal::Identity, session};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

/// How long the relay has to accept the connection.
const DIAL: Duration = Duration::from_secs(10);
/// How often a heartbeat is sent, and how long its answer may take. A relay that says nothing
/// for this long is gone, whatever the socket claims.
const BEAT: Duration = Duration::from_secs(25);
const BEAT_ANSWER: Duration = Duration::from_secs(10);
/// The wait before dialling again: it starts here and doubles to the ceiling.
const RETRY_FIRST: Duration = Duration::from_secs(1);
const RETRY_CEILING: Duration = Duration::from_secs(60);
/// An account with no paid plan is asked about again this often, or sooner when something
/// wakes it.
const REFUSED_RETRY: Duration = Duration::from_secs(300);
/// When the relay could not reach oyabrowser.com to ask: soon, because nothing is wrong here.
const UNCHECKED_RETRY: Duration = Duration::from_secs(30);
/// How often the account's key is shown to the relay again. The relay keeps the key nowhere,
/// so this is how a plan that lapsed is noticed; pinned to `relay/protocol.json` by test.
const RECHECK: Duration = Duration::from_secs(900);
/// The header the account's key is presented in. `Authorization` carries this computer's own.
/// Its name ends in `key` on purpose: Cloudflare's tail and trace events redact a header whose
/// name contains `key`, `token`, `secret` or `auth`, and print any other in full.
const ACCOUNT_HEADER: &str = "x-oya-account-key";
/// The relay's reasons for refusing (`relay/src/plan.ts`).
const SIGNED_OUT: &str = "signed-out";
const UNCHECKED: &str = "unchecked";
/// Messages waiting to be written to the relay, and waiting for one phone's session. A phone
/// that fills its queue is flooding and is closed, rather than holding up every other phone.
const QUEUE: usize = 64;
/// Sealed messages waiting for one phone's session. A phone that keeps to the flow control and
/// sends bodies in frames of 4 KiB or more (`docs/mobile-api.md`) has at most 64 in flight on a
/// stream; this leaves room for several streams at once.
const PHONE_QUEUE: usize = 256;
/// How a relayed message names its phone: four bytes before the sealed bytes.
const CHANNEL: usize = 4;
/// How much of a secret's hash is the rendezvous id. Pinned to `relay/protocol.json` by test.
const ID_LENGTH: usize = 22;
/// The relay's close code for a computer whose account may not use it, and its heartbeat.
const REFUSED: u16 = 4403;
const PING: &str = "ping";
const PONG: &str = "pong";
const SECRET_BYTES: usize = 32;
/// The most phones held at once. The relay allows a computer this many, and the gateway does
/// not take the relay's word for it: one that announced 200,000 phones had this process at
/// 1.1 GB, measured, a session and its queues for each.
const PHONES: usize = 8;

/// What the connection is doing, as the app shows it.
#[derive(Clone, Default, PartialEq, Serialize)]
pub struct State {
    /// `idle`, `connecting`, `connected`, `reconnecting` or `refused`.
    pub state: &'static str,
    /// Why the relay refused: `no-plan`, `signed-out`, or `unchecked` when the plan could not
    /// be asked about.
    pub reason: Option<String>,
    /// How many dials have ended, so a request can wait for the answer to one made after it
    /// asked rather than take an older answer for a new one.
    #[serde(skip)]
    pub tries: u64,
}

impl State {
    fn of(state: &'static str) -> Self {
        Self {
            state,
            reason: None,
            tries: 0,
        }
    }

    pub fn idle() -> Self {
        Self::of("idle")
    }

    pub fn connected(&self) -> bool {
        self.state == "connected"
    }

    /// Whether dialling has reached an answer, of either kind.
    pub fn settled(&self) -> bool {
        matches!(self.state, "connected" | "reconnecting" | "refused")
    }
}

/// What this computer is to the relay: a secret only it holds, the id made from it, and the
/// key a phone pins at pairing.
pub struct Keys {
    secret: String,
    pub id: String,
    pub identity: Arc<Identity>,
}

#[derive(Serialize, Deserialize)]
struct Stored {
    secret: String,
    key: String,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

/// The rendezvous id for a secret: a hash of it, so the id can be shown to a phone and the
/// relay can still tell the computer that owns it from anyone who merely knows the id.
fn rendezvous(secret: &[u8]) -> String {
    use base64::Engine;
    let hash = Sha256::digest(secret);
    let mut id = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash);
    id.truncate(ID_LENGTH);
    id
}

impl Keys {
    /// The secret that proves this computer owns its rendezvous id, for the relay alone.
    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// This computer's keys, made on first use and kept in `~/.keel/relay.json`.
    pub fn load() -> Result<Self, String> {
        let dir = crate::prefs::dir().ok_or("no home directory")?;
        let path = dir.join("relay.json");
        let path = std::path::Path::new(path.as_str());
        crate::writes::locked(path, || {
            let stored = std::fs::read_to_string(path)
                .ok()
                .and_then(|text| serde_json::from_str::<Stored>(&text).ok());
            let stored = match stored {
                Some(stored) => stored,
                None => {
                    let fresh = Self::fresh()?;
                    let body = serde_json::to_string_pretty(&fresh).map_err(|e| e.to_string())?;
                    crate::writes::replace(path, body.as_bytes())?;
                    fresh
                }
            };
            Self::from(stored)
        })?
    }

    fn fresh() -> Result<Stored, String> {
        let mut secret = [0u8; SECRET_BYTES];
        getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
        let key = Identity::generate().map_err(|_| "could not make a key")?;
        Ok(Stored {
            secret: hex(&secret),
            key: hex(&key),
        })
    }

    fn from(stored: Stored) -> Result<Self, String> {
        let unreadable = "relay.json is damaged; delete it and pair again";
        let secret = unhex(&stored.secret).ok_or(unreadable)?;
        let key = unhex(&stored.key).ok_or(unreadable)?;
        Ok(Self {
            id: rendezvous(&secret),
            secret: stored.secret,
            identity: Arc::new(Identity::from_pkcs8(&key).map_err(|_| unreadable)?),
        })
    }
}

/// Where a pairing link points: the relay's own address, over the web's scheme for it.
pub fn link_origin(relay: &str) -> String {
    let web = relay
        .strip_prefix("wss://")
        .map(|rest| format!("https://{rest}"))
        .or_else(|| {
            relay
                .strip_prefix("ws://")
                .map(|rest| format!("http://{rest}"))
        })
        .unwrap_or_else(|| relay.to_string());
    web.trim_end_matches('/').to_string()
}

/// Whether `url` is an address the gateway may dial: `wss://`, or — in a development build
/// only — `ws://` to this machine, for a relay running locally.
pub fn dialable(url: &str) -> bool {
    // The host itself, not what the address begins with: `ws://localhost.example.com` is not
    // this machine.
    let local = url.strip_prefix("ws://").is_some_and(|rest| {
        let authority = rest.split('/').next().unwrap_or_default();
        let host = match authority.strip_prefix('[') {
            Some(v6) => v6.split(']').next().unwrap_or_default(),
            None => authority.split(':').next().unwrap_or_default(),
        };
        matches!(host, "127.0.0.1" | "localhost" | "::1")
    });
    url.starts_with("wss://") || (cfg!(debug_assertions) && local)
}

/// How one connection ended.
enum Ended {
    /// Told to stop: the reach no longer wants it.
    Stopped,
    /// The relay will not serve this computer, and said why.
    Refused(String),
    /// It dropped, or never came up. `true` if it had been connected.
    Dropped(bool),
    /// The account changed: signed out, or signed in as someone else. Dial again as it is now.
    Changed,
}

/// Keep the connection up until `stopped` resolves. Every drop ends the streams that came
/// through it (`Gateway::cut`), and every change of state is shown.
pub async fn run(gateway: Gateway, url: String, keys: Arc<Keys>, stopped: oneshot::Receiver<()>) {
    // no-blocking: a long-lived task, not a handler; network I/O and timers only.
    tokio::pin!(stopped);
    let mut wait = RETRY_FIRST;
    let mut tries = 0;
    let mut state = State::of("connecting");
    let mut account = gateway.0.account.key();
    loop {
        gateway.relay_is(state.clone());
        let key = account.borrow_and_update().clone();
        let ended = tokio::select! {
            _ = &mut stopped => Ended::Stopped,
            ended = connect(&gateway, &url, &keys, key, tries) => ended,
            _ = account.changed() => Ended::Changed,
        };
        tries += 1;
        let pause = match ended {
            // The reach closed it, and cut its streams as it did.
            Ended::Stopped => break,
            Ended::Refused(reason) => {
                // Signed out waits for a sign-in and nothing else: asking again cannot help.
                let pause = match reason.as_str() {
                    SIGNED_OUT => None,
                    UNCHECKED => Some(UNCHECKED_RETRY),
                    _ => Some(REFUSED_RETRY),
                };
                // Shown as refused until an answer says otherwise, the next dial included: a
                // re-check every few minutes must not read as the network failing.
                state = State {
                    state: "refused",
                    reason: Some(reason),
                    tries,
                };
                pause
            }
            Ended::Changed => {
                state = State {
                    tries,
                    ..State::of("connecting")
                };
                Some(Duration::ZERO)
            }
            Ended::Dropped(was_up) => {
                if was_up {
                    wait = RETRY_FIRST;
                }
                state = State {
                    tries,
                    ..State::of("reconnecting")
                };
                let pause = wait;
                wait = (wait * 2).min(RETRY_CEILING);
                Some(pause)
            }
        };
        gateway.cut();
        gateway.relay_is(state.clone());
        let paused = async {
            match pause {
                Some(pause) => tokio::time::sleep(pause).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = &mut stopped => break,
            _ = paused => {}
            // Signed in, or out: what the relay is told has changed, and the reason shown for
            // the last answer is no longer about this account.
            _ = account.changed() => {
                wait = RETRY_FIRST;
                state = State { tries, ..State::of("connecting") };
            }
            // The person asked for something that needs the relay now: do not make them wait
            // out a backoff, or five minutes after fixing their account.
            _ = gateway.0.redial.notified() => wait = RETRY_FIRST,
        }
    }
    gateway.relay_is(State::idle());
}

/// One phone's session and the task that carries its sealed bytes back to the relay.
struct Phone {
    to: mpsc::Sender<Vec<u8>>,
    task: tokio::task::AbortHandle,
}

/// Dial once and serve until the connection ends.
async fn connect(
    gateway: &Gateway,
    url: &str,
    keys: &Arc<Keys>,
    account: Option<String>,
    tries: u64,
) -> Ended {
    // Nobody signed in: the relay would say so, and there is no reason to ask it.
    let Some(account) = account else {
        return Ended::Refused(SIGNED_OUT.to_string());
    };
    let address = format!("{}/c/{}", url.trim_end_matches('/'), keys.id);
    let Ok(mut request) = address.into_client_request() else {
        return Ended::Dropped(false);
    };
    let Ok(bearer) = format!("Bearer {}", keys.secret).parse() else {
        return Ended::Dropped(false);
    };
    request.headers_mut().insert("authorization", bearer);
    let Ok(presented) = account.parse() else {
        return Ended::Refused(SIGNED_OUT.to_string());
    };
    request.headers_mut().insert(ACCOUNT_HEADER, presented);
    let dialled = tokio::time::timeout(DIAL, tokio_tungstenite::connect_async(request)).await;
    let Ok(Ok((socket, _))) = dialled else {
        return Ended::Dropped(false);
    };
    let (mut write, mut read) = socket.split();
    let (out, mut queued) = mpsc::channel::<Message>(QUEUE);
    let mut phones: HashMap<u32, Phone> = HashMap::new();
    let mut tasks = tokio::task::JoinSet::new();
    // Its first tick is at once: the first heartbeat is how the connection is known to be up.
    let mut beat = tokio::time::interval(BEAT);
    // The dial itself presented the key; the first re-presentation is one interval on.
    let mut recheck = tokio::time::interval_at(tokio::time::Instant::now() + RECHECK, RECHECK);
    let again = serde_json::json!({ "account": account }).to_string();
    let mut answer_due: Option<tokio::time::Instant> = None;
    // Connected is said only once the relay has answered something: a relay that accepts and
    // then refuses the plan closes at once, and "connected" must not flash before "refused".
    let mut up = false;
    loop {
        let late = async {
            match answer_due {
                Some(due) => tokio::time::sleep_until(due).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            message = read.next() => match message {
                Some(Ok(Message::Text(text))) if text.as_str() == PONG => {
                    answer_due = None;
                    if !up {
                        up = true;
                        gateway.relay_is(State {
                            tries,
                            ..State::of("connected")
                        });
                    }
                }
                Some(Ok(Message::Text(text))) => {
                    control(text.as_str(), gateway, keys, &out, &mut phones, &mut tasks);
                }
                Some(Ok(Message::Binary(bytes))) => deliver(&bytes, &out, &mut phones),
                Some(Ok(Message::Close(Some(frame)))) if u16::from(frame.code) == REFUSED => {
                    return Ended::Refused(frame.reason.to_string());
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
                _ => return Ended::Dropped(up),
            },
            // A write waits on the network, and nothing else here is looked at while it does:
            // so it has the heartbeat's own deadline, or a dead network would read as
            // "connected" for as long as TCP took to give up.
            Some(message) = queued.recv() => {
                if !written(write.send(message)).await {
                    return Ended::Dropped(up);
                }
            }
            _ = beat.tick() => {
                if !written(write.send(Message::Text(PING.into()))).await {
                    return Ended::Dropped(up);
                }
                answer_due.get_or_insert(tokio::time::Instant::now() + BEAT_ANSWER);
            }
            _ = recheck.tick() => {
                if !written(write.send(Message::Text(again.clone().into()))).await {
                    return Ended::Dropped(up);
                }
            }
            _ = late => return Ended::Dropped(up),
        }
        while tasks.try_join_next().is_some() {}
    }
}

/// Whether a write to the relay finished in time.
async fn written<E>(write: impl Future<Output = Result<(), E>>) -> bool {
    matches!(tokio::time::timeout(BEAT_ANSWER, write).await, Ok(Ok(())))
}

#[derive(Deserialize)]
struct Control {
    open: Option<u32>,
    close: Option<u32>,
}

/// The relay's word that a phone has connected or gone.
fn control(
    text: &str,
    gateway: &Gateway,
    keys: &Arc<Keys>,
    out: &mpsc::Sender<Message>,
    phones: &mut HashMap<u32, Phone>,
    tasks: &mut tokio::task::JoinSet<()>,
) {
    let Ok(control) = serde_json::from_str::<Control>(text) else {
        return;
    };
    if let Some(channel) = control.close
        && let Some(phone) = phones.remove(&channel)
    {
        phone.task.abort();
    }
    let Some(channel) = control.open else { return };
    if phones.len() >= PHONES && !phones.contains_key(&channel) {
        // Told to let it go, in the order everything else is sent. If even that queue is full
        // the relay is not reading, and the heartbeat will end the connection.
        let refused = format!(r#"{{"close":{channel}}}"#);
        let _ = out.try_send(Message::Text(refused.into()));
        return;
    }
    let (to, incoming) = mpsc::channel(PHONE_QUEUE);
    let (outgoing, mut sealed) = mpsc::channel::<Vec<u8>>(QUEUE);
    let session = session::run(
        gateway.remote(),
        keys.identity.clone(),
        keys.id.clone(),
        incoming,
        outgoing,
    );
    let out = out.clone();
    let task = tasks.spawn(async move {
        let carry = async {
            while let Some(bytes) = sealed.recv().await {
                let mut framed = channel.to_be_bytes().to_vec();
                framed.extend_from_slice(&bytes);
                if out.send(Message::Binary(framed.into())).await.is_err() {
                    return;
                }
            }
        };
        tokio::join!(session, carry);
        // The session is over, by whichever path: the relay may let the phone go.
        let closed = format!(r#"{{"close":{channel}}}"#);
        let _ = out.send(Message::Text(closed.into())).await;
    });
    if let Some(old) = phones.insert(channel, Phone { to, task }) {
        old.task.abort();
    }
}

/// Sealed bytes from the relay, to the phone's session they are for.
fn deliver(bytes: &[u8], out: &mpsc::Sender<Message>, phones: &mut HashMap<u32, Phone>) {
    let Some((channel, sealed)) = bytes.split_at_checked(CHANNEL) else {
        return;
    };
    let Ok(channel) = <[u8; CHANNEL]>::try_from(channel).map(u32::from_be_bytes) else {
        return;
    };
    let flooding = phones
        .get(&channel)
        .is_some_and(|phone| phone.to.try_send(sealed.to_vec()).is_err());
    if flooding && let Some(phone) = phones.remove(&channel) {
        // The relay is told before the session is ended: ended alone, the phone would keep
        // its place at the relay and hang, with no close and nothing answering it.
        let closed = format!(r#"{{"close":{channel}}}"#);
        let _ = out.try_send(Message::Text(closed.into()));
        phone.task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The computer and the relay must agree on these without either importing the other.
    #[test]
    fn the_constants_are_the_relays() {
        let protocol: serde_json::Value =
            serde_json::from_str(include_str!("../../../../relay/protocol.json")).unwrap();
        assert_eq!(protocol["closes"]["refused"], REFUSED);
        assert_eq!(protocol["id_length"], ID_LENGTH);
        assert_eq!(protocol["ping"], PING);
        assert_eq!(protocol["pong"], PONG);
        assert_eq!(protocol["max_phones"], PHONES);
        assert_eq!(protocol["account_header"], ACCOUNT_HEADER);
        assert_eq!(protocol["recheck_seconds"], RECHECK.as_secs());
        // What a check is good for must outlast the gap between two of them, with room to spare.
        assert!(protocol["good_for_seconds"].as_u64().unwrap() >= 2 * RECHECK.as_secs());
        let largest = super::super::frame::PAYLOAD + CHANNEL + super::super::seal::TAG + 8;
        assert!(largest as u64 <= protocol["max_message"].as_u64().unwrap());
    }

    #[test]
    fn an_id_is_made_from_the_secret_and_says_nothing_of_it() {
        let id = rendezvous(&[7u8; SECRET_BYTES]);
        assert_eq!(id.len(), ID_LENGTH);
        assert_eq!(id, rendezvous(&[7u8; SECRET_BYTES]));
        assert_ne!(id, rendezvous(&[8u8; SECRET_BYTES]));
        assert!(
            id.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        );
    }

    #[test]
    fn stored_keys_come_back_as_the_same_computer() {
        let stored = Keys::fresh().unwrap();
        let again = Stored {
            secret: stored.secret.clone(),
            key: stored.key.clone(),
        };
        let (a, b) = (Keys::from(stored).unwrap(), Keys::from(again).unwrap());
        assert_eq!(a.id, b.id);
        assert_eq!(a.identity.fingerprint(), b.identity.fingerprint());
        let damaged = Stored {
            secret: "zz".into(),
            key: "00".into(),
        };
        assert!(Keys::from(damaged).is_err());
    }

    #[test]
    fn a_pairing_link_points_at_the_relay_over_the_web() {
        assert_eq!(link_origin("wss://relay.example/"), "https://relay.example");
        assert_eq!(link_origin("ws://127.0.0.1:8787"), "http://127.0.0.1:8787");
    }

    /// Only an encrypted relay, or one on this machine while developing.
    #[test]
    fn only_a_safe_address_is_dialled() {
        assert!(dialable("wss://relay.example"));
        assert!(!dialable("ws://relay.example"));
        assert!(!dialable("https://relay.example"));
        assert_eq!(dialable("ws://127.0.0.1:8787"), cfg!(debug_assertions));
        assert_eq!(dialable("ws://localhost"), cfg!(debug_assertions));
        assert_eq!(dialable("ws://[::1]:8787/"), cfg!(debug_assertions));
        // Beginning like this machine is not being it.
        assert!(!dialable("ws://localhost.example.com"));
        assert!(!dialable("ws://127.0.0.1.example.com:8787"));
    }
}
