//! The local IDE server.
//!
//! A JSON and SSE API, and nothing else — the Swift app in `app/` is the only thing that draws it.
//! There was a web UI compiled in here, with Monaco alongside it; both are gone, and with them the
//! handlers that existed only to feed an editor (`/api/file`, `/api/file/original`, `/api/save`).
//!
//! Binds to loopback by default, and only leaves it when a device has been paired — see `pair.rs`,
//! which also owns the bearer token that anything off this machine has to carry. Keel reads the
//! developer's repositories, their Claude Code sessions and their cloud credentials, so reaching
//! any of that from another machine is a decision, never a default.

use crate::lock::Locked;
use anyhow::{Context, Result};
use axum::{
    Json, Router,
    extract::{Query, State},
    http::header,
    routing::get,
};
use camino::{Utf8Path, Utf8PathBuf};
use keel_workspace::Real;
use serde::Serialize;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;

pub struct AppState {
    pub(crate) deliveries:
        std::sync::Mutex<std::collections::HashMap<String, Arc<crate::delivery::Service>>>,
    check_operations: std::sync::Mutex<std::collections::HashMap<String, (String, u64)>>,
    pub(crate) chats: crate::chat::Chats,
    pub(crate) runtimes: crate::runtime::Runtimes,
    /// A `Mutex`, not an `RwLock`: every reader clones it immediately and holds it for
    /// nanoseconds, so there is no reader concurrency to win — and `lock::Locked` exists for
    /// `Mutex` alone, which is the rule that keeps a panic from bricking every later request.
    repo: std::sync::Mutex<Utf8PathBuf>,
    /// Whether `repo` is a project someone chose, or the empty stand-in used before one is open.
    open: std::sync::atomic::AtomicBool,
    /// The port this Keel is serving on. The approval hook is spawned by `claude`, in a separate
    /// process, and this is how it finds its way back.
    port: std::sync::atomic::AtomicU16,
    /// The turn each conversation is currently running, so Stop can signal it — and so that
    /// starting one can be refused.
    ///
    /// Keyed by conversation for the same reason the approval queue is: two lanes are two turns,
    /// and stopping one must not touch the other.
    running: std::sync::Mutex<std::collections::HashMap<String, Turn>>,
    /// Hands out a token per claim, so a turn that ends late releases its own slot and never a
    /// newer turn's.
    tokens: std::sync::atomic::AtomicU64,
    /// The last turn each lane ran, as `(session, turn key)`, kept past the claim's release so a
    /// fact that arrives after the turn — the manual "Run checks", a late design verdict — still
    /// has a turn to belong to.
    last_turn: std::sync::Mutex<std::collections::HashMap<String, (String, String)>>,
    /// How many tail streams are following each session. A followed session's terminal claim
    /// belongs to its follower, which finishes the turn; an unfollowed one's belongs to the
    /// sessions watcher, which only holds the tree.
    followers: std::sync::Mutex<std::collections::HashMap<String, usize>>,
    /// Terminal sessions writing a checkout whose claim someone else holds: session → checkout.
    /// A terminal `claude` cannot be refused the way a Keel turn can — it writes whether or not
    /// it got the claim — so the holder's checkpoint must know it is there, or its `git add -A`
    /// commits this one's half-written files under the holder's prompt.
    contending: std::sync::Mutex<std::collections::HashMap<String, Utf8PathBuf>>,
    /// A writer claim was given back. The automatic setup (`setup.rs`) waits on it: a tree a
    /// turn is writing is left alone, and this is how it learns the turn ended without polling.
    /// `notify_one` keeps a permit when nobody is waiting, so a release mid-pass is not lost.
    pub(crate) freed: tokio::sync::Notify,
}

/// One running turn: which checkout it is in, whether it can write to it, and what to signal.
///
/// The checkout and the flag are here because "one turn per lane" was never the whole invariant.
/// The other half — one *writer* per working tree — was kept in one window's Swift array, and a
/// window cannot see another window. Each daemon tracks its lanes here, and the checkout's
/// advisory lock coordinates writers across daemons used by detached windows.
/// How long a stopped agent that detaches its tools has to exit on its own before it is ended.
#[cfg(unix)]
const STOP_GRACE: std::time::Duration = std::time::Duration::from_millis(1500);

/// What Stop and a turn's task share about an agent that detaches its tools: what was running
/// under it when Stop was pressed, and whether the agent has since been reaped — after which its
/// pid is the system's to reuse and is never signalled again.
#[derive(Default)]
pub(crate) struct Detached {
    pub(crate) left: std::sync::Mutex<Vec<u32>>,
    pub(crate) reaped: std::sync::atomic::AtomicBool,
}

struct Turn {
    token: u64,
    /// `None` until the child is spawned. The slot is reserved first so two requests arriving
    /// together cannot both get past the check.
    pid: Option<u32>,
    /// Stop also applies while the turn is preparing and has no child to signal yet.
    interrupted: bool,
    /// The child is reaped before checks/commit release the checkout claim. Never signal its
    /// old PID during that finishing phase; the OS can already have reused it.
    finished: bool,
    /// Stop pressed while the turn was settling: the checks end and nothing is committed. Kept
    /// apart from `interrupted`, which a stop before the child exits also sets and which must not
    /// stop a turn's gate from running.
    checks_stopped: bool,
    /// The agent's descendants when Stop was pressed (`signal_if_running`).
    stragglers: Option<Arc<Detached>>,
    checkout: Utf8PathBuf,
    /// An advisory lock on the checkout directory's inode. Separate windows can use separate
    /// daemons, so the in-memory map alone cannot enforce one writer. Closing the descriptor
    /// releases the lock, including on panic or daemon exit; no stale lock file remains.
    _writer_lock: Option<CheckoutWriter>,
    _activity: crate::checkout_activity::Activity,
    exclusive: bool,
    /// False for a plan turn, which writes nothing and may sit beside one that does.
    writes: bool,
    /// The conversation the turn is in, once the provider has said (`system/init`).
    session: Option<String>,
    /// The `uuid` of the transcript record that opened the turn, once it has been read.
    key: Option<String>,
    /// Facts that arrived before the turn was keyed, with when they did.
    early: Vec<(String, crate::turns::Fact)>,
}

struct CheckoutWriter(std::fs::File);

/// The file whose lock says "a Keel turn is writing this tree", shared by every daemon on the
/// machine.
///
/// It used to be the checkout directory itself, opened and locked — which Windows refuses
/// outright (a directory is not a file there), so every write turn would have been refused. Not a
/// file inside the checkout either: an untracked lock file is a change, and the turn's own
/// auto-commit would sweep it in. Not `/tmp`: on Linux that is every user's, and another user
/// could hold the name or plant a link at it. A private directory of this user's, named by the
/// tree's path, hashed.
fn writer_lock(checkout: &Utf8Path) -> Result<std::fs::File, String> {
    use sha2::{Digest, Sha256};
    // Resolved first: a symlinked parent or another letter case on a case-insensitive disk is
    // the same tree, and must be the same lock.
    let real = checkout.real().unwrap_or_else(|_| checkout.to_path_buf());
    let name = format!("{:x}.lock", Sha256::digest(real.as_str().as_bytes()));
    crate::permissions::private_lock(&name)
}

impl Drop for CheckoutWriter {
    fn drop(&mut self) {
        // A concurrent fork can temporarily inherit our descriptor until exec closes it.
        // Explicit unlock releases this claim even while that inherited copy still exists.
        let _ = self.0.unlock();
    }
}

impl AppState {
    pub fn new(repo: Utf8PathBuf) -> Self {
        Self {
            deliveries: Default::default(),
            check_operations: Default::default(),
            chats: Default::default(),
            runtimes: Default::default(),
            repo: std::sync::Mutex::new(repo),
            open: std::sync::atomic::AtomicBool::new(true),
            port: std::sync::atomic::AtomicU16::new(7777),
            running: std::sync::Mutex::new(std::collections::HashMap::new()),
            tokens: std::sync::atomic::AtomicU64::new(1),
            last_turn: std::sync::Mutex::new(std::collections::HashMap::new()),
            followers: std::sync::Mutex::new(std::collections::HashMap::new()),
            contending: std::sync::Mutex::new(std::collections::HashMap::new()),
            freed: tokio::sync::Notify::new(),
        }
    }

    /// Launched with nothing open — from the Dock, on a first run, or with a remembered project
    /// that has since moved.
    pub fn empty() -> Self {
        Self {
            deliveries: Default::default(),
            check_operations: Default::default(),
            chats: Default::default(),
            runtimes: Default::default(),
            repo: std::sync::Mutex::new(crate::prefs::no_project()),
            open: std::sync::atomic::AtomicBool::new(false),
            port: std::sync::atomic::AtomicU16::new(7777),
            running: std::sync::Mutex::new(std::collections::HashMap::new()),
            tokens: std::sync::atomic::AtomicU64::new(1),
            last_turn: std::sync::Mutex::new(std::collections::HashMap::new()),
            followers: std::sync::Mutex::new(std::collections::HashMap::new()),
            contending: std::sync::Mutex::new(std::collections::HashMap::new()),
            freed: tokio::sync::Notify::new(),
        }
    }

    pub fn project_open(&self) -> bool {
        self.open.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Includes preparation and final checks, so a task cannot dispatch over its own settling turn.
    pub(crate) fn has_turn(&self, lane: &str) -> bool {
        self.running.locked().contains_key(lane)
    }

    /// A cancellation receipt owns one claim generation, never whichever work later occupies its lane.
    pub(crate) fn register_check(&self, id: &str, lane: &str, token: u64) {
        self.check_operations
            .locked()
            .insert(id.into(), (lane.into(), token));
    }

    /// Cleanup cannot remove a newer operation that happens to reuse the same receipt key.
    pub(crate) fn finish_check(&self, id: &str, token: u64) {
        let mut checks = self.check_operations.locked();
        if checks.get(id).is_some_and(|(_, current)| *current == token) {
            checks.remove(id);
        }
    }

    /// A late Stop is harmless after its exact check claim has ended, even when the lane is busy again.
    pub(crate) fn stop_check(&self, id: &str) -> bool {
        let checks = self.check_operations.locked();
        let Some((lane, token)) = checks.get(id) else {
            return false;
        };
        let mut running = self.running.locked();
        let Some(turn) = running.get_mut(lane).filter(|turn| turn.token == *token) else {
            return false;
        };
        turn.checks_stopped = true;
        true
    }

    pub fn port(&self) -> u16 {
        self.port.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// The repository currently open. Cloned rather than borrowed so no handler holds the lock
    /// across an await point.
    pub fn repo(&self) -> Utf8PathBuf {
        self.repo.locked().clone()
    }

    /// The checkout a request is about: the project, or one of its lane worktrees.
    ///
    /// Permissions, trust and approvals never come through here — they are decisions about the
    /// repository and read `repo()` — so a lane cannot carry a different allowlist than its
    /// project, by construction rather than by care.
    pub fn checkout(&self, wt: Option<&str>) -> Result<Utf8PathBuf, String> {
        let root = self.repo();
        match wt.filter(|s| !s.is_empty()) {
            None => Ok(root),
            Some(name) => {
                let path = crate::worktree::path_of(&root, name)?;
                if path.is_dir() {
                    Ok(path)
                } else {
                    Err(format!(
                        "The feature “{name}” has no checkout in this project. Its worktree was \
                         removed, or it belongs to a project that was open before this one."
                    ))
                }
            }
        }
    }

    /// The directory a session was launched from, when it is not the repository: a parent
    /// (at most two up, never home) or a subdirectory. Anything else is the repository.
    pub fn session_dir(&self, cwd: Option<&str>) -> Utf8PathBuf {
        self.session_dir_checked(cwd).unwrap_or_else(|| self.repo())
    }

    /// The same question, with the refusal kept rather than swallowed.
    ///
    /// `None` means the session was started somewhere this project cannot reach — another
    /// project's checkout, most often, because History lists sessions from a shared parent
    /// directory and two repositories under `~/Dev` are each other's neighbours.
    ///
    /// Resuming one anyway is what `session_dir` used to do, quietly, by returning the current
    /// repository: the conversation came back holding a hundred paths in a directory the agent
    /// could no longer read, and every `Read` came back "you haven't granted permissions to read
    /// from …". Verified in a real transcript — one session id, `cwd` changing from one project's
    /// worktree to another's mid-file, and every tool call after the switch refused.
    pub fn session_dir_checked(&self, cwd: Option<&str>) -> Option<Utf8PathBuf> {
        let repo = self.repo();
        let Some(cwd) = cwd.filter(|c| !c.is_empty()).map(Utf8PathBuf::from) else {
            return Some(repo);
        };
        let Ok(cwd) = cwd.real() else {
            return Some(repo);
        };
        let home = keel_workspace::claude_home().unwrap_or_else(|| "/nonexistent".into());
        let allowed = keel_workspace::session_dirs(&repo, &home)
            .into_iter()
            .any(|(d, scope)| scope != "below" && d == cwd)
            || cwd.starts_with(&repo);
        allowed.then_some(cwd)
    }

    /// Resolve all ways a session can refer to the same working tree. A resumed session may
    /// run in a subdirectory or an allowed parent of the selected project; neither gets a
    /// separate writer slot. A linked worktree's own `.git` file is the nearest boundary.
    fn claim_checkout(&self, checkout: &Utf8Path) -> Result<Utf8PathBuf, String> {
        let mut checkout = checkout
            .real()
            .map_err(|e| format!("Could not open this working tree: {e}"))?;
        if let Ok(project) = self.repo().real()
            && project.starts_with(&checkout)
        {
            checkout = project;
        }
        for ancestor in checkout.ancestors() {
            if std::fs::symlink_metadata(ancestor.join(".git")).is_ok() {
                return Ok(ancestor.to_owned());
            }
        }
        Ok(checkout)
    }

    /// Take the lane, and the right to write its checkout, for one turn.
    ///
    /// Both refusals were previously guarded only in `SessionModel.start`, which is one window's
    /// view:
    ///
    /// * **Two turns in one lane** is two agents on one checkout with one of them invisible to
    ///   Stop — `running` held one pid per lane and the second `insert` simply overwrote the
    ///   first, so the first `claude` ran on with nothing left that could signal it.
    /// * **Two writers in one working tree** is the multi-agent pillar's load-bearing constraint.
    ///   Both of the things that end a turn are tree-wide — the auto-commit is `git add -A` and a
    ///   rewind restores the whole tree — so whichever finishes first sweeps the other's
    ///   half-written files into a commit labelled with the wrong prompt. Tearing a lane into its
    ///   own window is a first-class gesture here, and the moment it is used the Swift check is
    ///   looking at the wrong array.
    ///
    /// Returns the token that releases it.
    pub fn claim(&self, lane: &str, checkout: &Utf8Path, writes: bool) -> Result<u64, String> {
        self.claim_kind(lane, checkout, writes, false)
    }

    /// A checkout switch excludes readers too; ordinary agent claims keep their existing concurrency.
    pub fn reserve_checkout(&self, lane: &str, checkout: &Utf8Path) -> Result<u64, String> {
        self.claim_kind(lane, checkout, true, true)
    }

    fn claim_kind(
        &self,
        lane: &str,
        checkout: &Utf8Path,
        writes: bool,
        exclusive: bool,
    ) -> Result<u64, String> {
        let checkout = self.claim_checkout(checkout)?;
        let mut map = self.running.locked();
        if map.contains_key(lane) {
            return Err("This feature already has a turn running.".into());
        }
        if let Some((holder, turn)) = map.iter().find(|(_, t)| {
            t.checkout == checkout && (exclusive || t.exclusive || (writes && t.writes))
        }) {
            if exclusive || turn.exclusive {
                return Err("An agent or Git operation is using this checkout. Wait for it to finish or stop its turn before switching.".into());
            }
            // Who holds it changes what the person can do about it: a lane can be finished, a
            // terminal session goes idle on its own.
            let who = if holder.starts_with("term:") {
                "A session running in a terminal is editing this working tree right now."
            } else {
                "Another feature is already editing this working tree — in this window or in \
                 another one."
            };
            let wait = if holder.starts_with("term:") {
                "wait for that session to go idle"
            } else {
                "wait for the other to finish"
            };
            return Err(format!(
                "{who} Two agents writing one checkout commit each other's half-finished files, \
                 so this turn has not started. Give this one its own branch, or {wait}."
            ));
        }
        let activity = crate::checkout_activity::hold(&checkout, exclusive)?;
        if !lane.starts_with("keel:") {
            crate::tasks::guard(&self.repo(), lane, &checkout)?;
        }
        let writer_lock = if writes {
            let lock = writer_lock(&checkout)
                .map_err(|e| format!("Could not reserve this working tree for editing: {e}"))?;
            lock.try_lock().map_err(|e| match e {
                std::fs::TryLockError::WouldBlock => {
                    "Another Keel window is already editing this working tree. Give this \
                     feature its own branch, or wait for the other turn and its checks to finish."
                        .to_string()
                }
                std::fs::TryLockError::Error(e) => {
                    format!("Could not reserve this working tree for editing: {e}")
                }
            })?;
            Some(CheckoutWriter(lock))
        } else {
            None
        };
        let token = self
            .tokens
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        map.insert(
            lane.to_string(),
            Turn {
                token,
                pid: None,
                interrupted: false,
                finished: false,
                checks_stopped: false,
                stragglers: None,
                checkout,
                _writer_lock: writer_lock,
                _activity: activity,
                exclusive,
                writes,
                session: None,
                key: None,
                early: Vec::new(),
            },
        );
        Ok(token)
    }

    /// The conversation a lane's turn is in, once the provider has said.
    pub fn bound(&self, lane: &str, token: u64, session: &str) {
        if let Some(turn) = self.running.locked().get_mut(lane)
            && turn.token == token
        {
            turn.session = Some(session.to_string());
        }
    }

    /// The conversation the lane's running turn is in, if it has said. A call from a different
    /// conversation in the same lane is a subagent the turn started.
    pub fn lane_session(&self, lane: &str) -> Option<String> {
        self.running
            .locked()
            .get(lane)
            .filter(|t| !t.finished)
            .and_then(|t| t.session.clone())
    }

    /// The turn has a key: the `uuid` of the transcript record that opened it. Returns the facts
    /// that arrived before there was one, for the caller to write down.
    pub fn keyed(
        &self,
        lane: &str,
        token: u64,
        session: &str,
        key: &str,
    ) -> Vec<(String, crate::turns::Fact)> {
        let mut map = self.running.locked();
        let Some(turn) = map.get_mut(lane).filter(|t| t.token == token) else {
            return Vec::new();
        };
        turn.session = Some(session.to_string());
        turn.key = Some(key.to_string());
        self.last_turn
            .locked()
            .insert(lane.to_string(), (session.to_string(), key.to_string()));
        std::mem::take(&mut turn.early)
    }

    /// `(session, turn)` for a lane: its running turn once keyed, else the last turn it ran.
    pub fn turn_key(&self, lane: &str) -> Option<(String, String)> {
        if let Some(turn) = self.running.locked().get(lane)
            && let (Some(session), Some(key)) = (&turn.session, &turn.key)
        {
            return Some((session.clone(), key.clone()));
        }
        self.last_turn.locked().get(lane).cloned()
    }

    /// Hold a fact for a turn that has no key yet. False when the lane has no turn running, or
    /// holds as many as it may.
    pub fn hold_early(&self, lane: &str, fact: crate::turns::Fact) -> bool {
        let mut map = self.running.locked();
        match map.get_mut(lane) {
            Some(turn) if turn.key.is_none() && turn.early.len() < crate::turns::MAX_EARLY => {
                turn.early.push((crate::turns::now(), fact));
                true
            }
            _ => false,
        }
    }

    /// A terminal's claim on the tree its session runs in, under `term:<session>`. Idempotent:
    /// the turn after the first finds its claim already held and gets the same token.
    pub fn claim_terminal(&self, session: &str, checkout: &Utf8Path) -> Result<u64, String> {
        let lane = crate::turns::terminal_lane(session);
        if let Some(turn) = self.running.locked().get(&lane) {
            return Ok(turn.token);
        }
        let token = self.claim(&lane, checkout, true)?;
        if let Some(turn) = self.running.locked().get_mut(&lane) {
            turn.session = Some(session.to_string());
        }
        Ok(token)
    }

    pub fn attach_follower(&self, session: &str) {
        *self
            .followers
            .locked()
            .entry(session.to_string())
            .or_insert(0) += 1;
    }

    pub fn detach_follower(&self, session: &str) {
        let mut map = self.followers.locked();
        if let Some(n) = map.get_mut(session) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                map.remove(session);
            }
        }
    }

    pub fn is_followed(&self, session: &str) -> bool {
        self.followers.locked().get(session).is_some_and(|n| *n > 0)
    }

    /// Give back every unfollowed terminal claim whose session is not in `busy`. A `claude` killed
    /// mid-turn (closing the terminal, ⌃C twice) never says idle: its pid file goes, the session
    /// leaves the listing, and a claim released only on "idle" held the tree until the daemon
    /// restarted.
    pub fn release_terminal_except(&self, busy: &std::collections::HashSet<&str>) {
        // Contention ends with the session's turn, whoever was watching it — except a session a
        // follower holds, which says its own turn ended (`uncontend`). Claude's session list is
        // all `busy` is built from, so a Codex turn's contention was wiped within 5 s and a lane's
        // checkpoint swept in its half-written files. Keys first, since `is_followed` locks too.
        let contending: Vec<String> = self.contending.locked().keys().cloned().collect();
        let over: std::collections::HashSet<String> = contending
            .into_iter()
            .filter(|s| !busy.contains(s.as_str()) && !self.is_followed(s))
            .collect();
        self.contending
            .locked()
            .retain(|session, _| !over.contains(session));
        // Keys first and the lock let go, because `is_followed` takes a lock of its own.
        let lanes: Vec<String> = self.running.locked().keys().cloned().collect();
        let stale: Vec<String> = lanes
            .iter()
            .filter_map(|lane| crate::turns::terminal_session(lane))
            .filter(|s| !busy.contains(s) && !self.is_followed(s))
            .map(str::to_string)
            .collect();
        for session in stale {
            self.release_terminal_unfollowed(&session);
        }
    }

    /// Give back a terminal session's claim, unless a follower holds it: the follower finishes
    /// the turn and releases it itself.
    pub fn release_terminal_unfollowed(&self, session: &str) {
        if self.is_followed(session) {
            return;
        }
        self.running
            .locked()
            .remove(&crate::turns::terminal_lane(session));
        self.freed.notify_one();
    }

    /// Whether a lane in some window is driving this session. A follower of such a session
    /// forwards what it sees and runs no lifecycle of its own: the lane's chat task owns it.
    pub fn owns_session(&self, session: &str) -> bool {
        self.running
            .locked()
            .iter()
            .any(|(lane, t)| !lane.starts_with("term:") && t.session.as_deref() == Some(session))
    }

    /// Who else is writing this working tree right now, if anyone: `terminal` for a session typed
    /// in a terminal, `lane` for another of Keel's lanes. The lane asking is never its own answer.
    /// What a chat lane checks before it sends, so it can wait or move instead of being refused.
    pub fn writer_on(&self, checkout: &Utf8Path, lane: &str) -> Option<&'static str> {
        let checkout = self
            .claim_checkout(checkout)
            .unwrap_or_else(|_| checkout.to_owned());
        self.running
            .locked()
            .iter()
            .find(|(holder, t)| t.writes && t.checkout == checkout && holder.as_str() != lane)
            .map(|(holder, _)| {
                if holder.starts_with("term:") {
                    "terminal"
                } else {
                    "lane"
                }
            })
    }

    /// Whether a turn *other than this session's* is allowed to write this checkout. Read by
    /// the automatic commit, which holds its own claim and must not refuse itself.
    pub fn writer_in_other(&self, checkout: &Utf8Path, session: &str) -> bool {
        let checkout = self
            .claim_checkout(checkout)
            .unwrap_or_else(|_| checkout.to_owned());
        self.running
            .locked()
            .values()
            .any(|t| t.writes && t.checkout == checkout && t.session.as_deref() != Some(session))
            || self
                .contending
                .locked()
                .iter()
                .any(|(other, tree)| other != session && *tree == checkout)
    }

    /// A terminal session's turn opened on a tree another writer holds: it writes anyway, so it
    /// is recorded where `writer_in_other` will see it until the turn closes.
    pub fn contend(&self, session: &str, checkout: &Utf8Path) {
        let checkout = self
            .claim_checkout(checkout)
            .unwrap_or_else(|_| checkout.to_owned());
        self.contending
            .locked()
            .insert(session.to_string(), checkout);
    }

    pub fn uncontend(&self, session: &str) {
        self.contending.locked().remove(session);
    }

    /// Record the process, so Stop has something to signal.
    pub fn started(&self, lane: &str, token: u64, pid: u32) {
        if let Some(turn) = self.running.locked().get_mut(lane)
            && turn.token == token
        {
            turn.pid = Some(pid);
            // Close the race between the final cancellation check and registering the child.
            if turn.interrupted {
                crate::signals::group(pid, crate::signals::INTERRUPT);
            }
        }
    }

    /// Whether the person pressed Stop on this turn — so its ending is a stop, not a failure.
    pub fn was_interrupted(&self, lane: &str, token: u64) -> bool {
        self.running
            .locked()
            .get(lane)
            .is_some_and(|turn| turn.token == token && turn.interrupted)
    }

    /// A stopped or superseded preparation must never start another agent.
    pub fn cancelled(&self, lane: &str, token: u64) -> bool {
        self.running
            .locked()
            .get(lane)
            .is_none_or(|turn| turn.token != token || turn.interrupted || turn.finished)
    }

    /// Forget the reaped child while retaining exclusive access for checks and auto-commit.
    pub fn finished(&self, lane: &str, token: u64) {
        if let Some(turn) = self.running.locked().get_mut(lane)
            && turn.token == token
        {
            turn.pid = None;
            turn.finished = true;
        }
    }

    /// Give the lane back, but only if it is still ours: a turn that ends after the next one has
    /// started must not release the new turn's slot.
    pub fn release(&self, lane: &str, token: u64) {
        let mut map = self.running.locked();
        if map.get(lane).map(|t| t.token) == Some(token) {
            map.remove(lane);
            drop(map);
            // A turn or a terminal leaving is what the setup watcher waits for. Keel's own holds
            // (`writes::hold`) are not: the watcher's own write rang the bell it was about to
            // sleep on, and a pass that could not write re-ran itself without end.
            if !lane.starts_with("keel:") {
                self.freed.notify_one();
            }
        }
    }

    /// Whether any turn is currently allowed to write this checkout.
    ///
    /// Read by the auto-commit, which is `git add -A` in the whole tree: committing while another
    /// lane's agent is mid-write is how one turn's commit comes to hold another turn's
    /// half-finished files under the wrong message.
    #[cfg(test)]
    pub fn writer_in(&self, checkout: &Utf8Path) -> bool {
        self.writer_of(checkout).is_some()
    }

    /// Any claim — a lane's turn, a terminal session, one of Keel's own writes — on this checkout
    /// or one under it, by its key: what a move of the whole folder has to wait for.
    pub fn holder_under(&self, root: &Utf8Path) -> Option<String> {
        let root = self
            .claim_checkout(root)
            .unwrap_or_else(|_| root.to_owned());
        self.running
            .locked()
            .iter()
            .find(|(_, t)| t.checkout.starts_with(&root))
            .map(|(lane, _)| lane.clone())
    }

    /// Who holds this checkout's writer claim — a lane, `term:<session>`, or one of Keel's own
    /// writes (`writes::hold`) — so a refusal can say which of those to wait for.
    pub fn writer_of(&self, checkout: &Utf8Path) -> Option<String> {
        let checkout = self
            .claim_checkout(checkout)
            .unwrap_or_else(|_| checkout.to_owned());
        self.running
            .locked()
            .iter()
            .find(|(_, t)| t.writes && t.checkout == checkout)
            .map(|(lane, _)| lane.clone())
    }

    /// Stop the turn in one conversation, the way ⌃C would.
    ///
    /// SIGINT, not SIGTERM and not SIGKILL: `claude` handles an interrupt by finishing the turn it
    /// is in and writing its transcript. SIGTERM abandons the turn, and the transcript is the whole
    /// record of what the agent did — losing it is losing the evidence Keel exists to show.
    /// Returns whether there was a running or preparing turn to stop.
    /// The process for a live daemon-owned turn, excluding reaped children finishing their checks.
    pub(crate) fn owned_pid(&self, lane: &str) -> Option<u32> {
        self.running
            .locked()
            .get(lane)
            .filter(|t| !t.finished)
            .and_then(|t| t.pid)
    }

    pub fn interrupt(&self, lane: &str) -> bool {
        let Some((token, _)) = self.mark_interrupted(lane) else {
            return false;
        };
        self.signal_if_running(lane, token);
        true
    }

    /// Mark the lane's turn as stopped without signalling anything, returning its token and
    /// whether a child is attached. A runtime lane asks its helper to interrupt the turn itself —
    /// a signal would end the helper, its session and every background agent with it — and
    /// signals only if that does not land (`signal_if_running`).
    pub(crate) fn mark_interrupted(&self, lane: &str) -> Option<(u64, bool)> {
        let mut map = self.running.locked();
        let turn = map.get_mut(lane).filter(|turn| !turn.finished)?;
        turn.interrupted = true;
        Some((turn.token, turn.pid.is_some()))
    }

    /// Stop pressed after the child was reaped, while the checks run. Nothing is signalled (the
    /// pid may already be reused); the checks are asked to end, and the commit never happens.
    pub(crate) fn stop_settling(&self, lane: &str) -> bool {
        match self.running.locked().get_mut(lane) {
            Some(turn) if turn.finished => {
                turn.checks_stopped = true;
                true
            }
            _ => false,
        }
    }

    /// Whether Stop reached this turn's checks. The gate asks it once a second.
    pub(crate) fn checks_stopped(&self, lane: &str, token: u64) -> bool {
        self.running
            .locked()
            .get(lane)
            .is_some_and(|turn| turn.token == token && turn.checks_stopped)
    }

    /// SIGINT the turn's process group if that same turn is still running.
    pub(crate) fn signal_if_running(&self, lane: &str, token: u64) {
        let map = self.running.locked();
        // The group, not the process: `claude` spawns the tools it runs, and a bare `kill(pid)`
        // leaves a `cargo test` it started alive and holding the terminal. See `crate::signals`.
        if let Some(pid) = map
            .get(lane)
            .filter(|t| t.token == token && !t.finished)
            .and_then(|t| t.pid)
        {
            // An agent whose tool shells lead groups of their own (`detaches`): everything
            // under it is taken while it is alive to be walked from, then it is interrupted.
            // One `ps`, on a thread of its own — Stop is a handler, and this is not memory.
            #[cfg(unix)]
            if let Some(found) = map.get(lane).and_then(|t| t.stragglers.clone()) {
                std::thread::spawn(move || {
                    let left = crate::signals::descendants(pid);
                    *found.left.locked() = left.clone();
                    crate::signals::group(pid, crate::signals::INTERRUPT);
                    // Asked first, then ended: measured on OpenCode 1.18.30, an interrupt while
                    // a tool runs is ignored — twice, for six seconds, with the tool alive.
                    let deadline = std::time::Instant::now() + STOP_GRACE;
                    while std::time::Instant::now() < deadline {
                        if found.reaped.load(std::sync::atomic::Ordering::Acquire) {
                            return;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(50));
                    }
                    crate::signals::end_all(pid, &left);
                });
                return;
            }
            crate::signals::group(pid, crate::signals::INTERRUPT);
        }
    }

    /// This turn's agent starts its tools in process groups of their own, so Stop must walk its
    /// tree before interrupting it. Returns where Stop will leave what it found.
    pub(crate) fn detaches(&self, lane: &str, token: u64) -> Arc<Detached> {
        let found = Arc::new(Detached::default());
        if let Some(turn) = self.running.locked().get_mut(lane)
            && turn.token == token
        {
            turn.stragglers = Some(found.clone());
        }
        found
    }

    pub fn set_repo(&self, path: Utf8PathBuf) {
        crate::prefs::Prefs::remember(&path);
        *self.repo.locked() = path;
        self.open.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

/// The checkout a request names with `?wt=<lane>`, or the project when it names none.
///
/// One extractor rather than a `wt` field on every query struct: the handlers that take a
/// checkout are the ones that read or change files, and they all resolve it the same way.
pub struct Checkout(pub Utf8PathBuf);

impl axum::extract::FromRequestParts<Arc<AppState>> for Checkout {
    type Rejection = (axum::http::StatusCode, String);

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &Arc<AppState>,
    ) -> Result<Self, Self::Rejection> {
        let wt = parts
            .uri
            .query()
            .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("wt=")));
        state
            .checkout(wt)
            .map(Checkout)
            .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
    }
}

/// A claim that is given back however the turn ends.
///
/// The turn task has five ways out — a refusal, a failed spawn, a hung-up client, the child
/// exiting, a panic — and releasing at each of them is a list that only has to be wrong once. A
/// lane left claimed can never take another turn: the window looks idle and every send is
/// refused, which is the "never stuck" failure with the worst shape, because nothing on screen
/// says what is holding it.
pub struct Held {
    state: Arc<AppState>,
    lane: String,
    token: u64,
}

impl Held {
    pub fn new(state: Arc<AppState>, lane: String, token: u64) -> Self {
        Self { state, lane, token }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.state.release(&self.lane, self.token);
    }
}

/// Everything the UI needs, in one request.
///
/// A single round trip rather than four keeps the first paint honest: the page never renders a
/// half-populated view where one pane has loaded and another has not.
#[derive(Serialize)]
struct StateResponse {
    repo: String,
    /// `false` until a project is opened. The UI shows the welcome flow instead of the IDE, and
    /// asks for nothing that needs a repository until there is one.
    project_open: bool,
    /// Whether the welcome flow has ever been completed on this machine.
    onboarded: bool,
    scan: keel_scanner::Report,
    workspace: keel_workspace::Workspace,
    policy: crate::policy::Policy,
}

pub async fn run(repo: Utf8PathBuf, port: u16) -> Result<()> {
    // no-blocking: the daemon's entry point, before any executor work is shared.
    serve(AppState::new(repo), port).await
}

/// Start with whatever was open last, or with nothing.
///
/// This is how the application is launched from the Dock, where there is no working directory to
/// infer a project from — the Finder hands a process `/` and it would be a strange thing to open.
pub async fn run_app(port: u16) -> Result<()> {
    // no-blocking: the daemon's entry point, before any executor work is shared.
    let state = match crate::prefs::Prefs::load().resume() {
        Some(project) => AppState::new(project),
        None => AppState::empty(),
    };
    serve(state, port).await
}

/// Whether a Keel is already answering on this port.
///
/// Asked before binding rather than after failing: something else on 7777 is a different problem
/// from a second launch, and the two deserve different messages.
fn already_running(port: u16) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    // A hand-written request rather than an HTTP client: this runs before the server exists and
    // asks one question of one loopback port. A dependency for that would be the larger cost.
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut sock) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = sock.set_read_timeout(Some(Duration::from_millis(700)));
    if sock
        .write_all(b"GET /api/state HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
        .is_err()
    {
        return false;
    }

    let mut buf = [0u8; 2048];
    let mut seen = Vec::new();
    while let Ok(n) = sock.read(&mut buf) {
        if n == 0 {
            break;
        }
        seen.extend_from_slice(&buf[..n]);
        // Enough to tell Keel from whatever else might hold the port. The field is Keel's own.
        if seen.len() > 8192 {
            break;
        }
    }
    let body = String::from_utf8_lossy(&seen);
    body.starts_with("HTTP/1.") && body.contains("project_open")
}

// Nothing here opens a window any more, and nothing should. The page these used to open —
// `Launch`, `open_ui` and a list of Chromium bundles to run in app mode — was deleted with `ui/`,
// but the code that navigated to it was kept, so `keel serve` greeted you with a 404 and `keel
// app` did the same inside a WKWebView. The daemon is an HTTP surface; the window is the Mac app.

async fn serve(state: AppState, port: u16) -> Result<()> {
    state.port.store(port, std::sync::atomic::Ordering::Relaxed);
    let url = format!("http://127.0.0.1:{port}");

    // Launching a second time from the Dock must raise the window that is already open, not fail
    // with "address in use" behind an icon that then does nothing.
    if already_running(port) {
        println!("\n  Keel is already running — {url}\n");
        return Ok(());
    }

    let state = Arc::new(state);
    let delivery_state = state.clone();
    tokio::spawn(async move {
        let _ = in_blocking(move || crate::delivery::service(&delivery_state)).await;
    });

    let app = Router::new()
        .route("/api/state", get(api_state))
        .route("/api/events", get(crate::events::stream))
        .route("/api/sessions", get(api_sessions))
        .route(
            "/api/session/register",
            axum::routing::post(crate::names::register),
        )
        .route("/api/tree", get(api_tree))
        .route(
            "/api/references/validate",
            axum::routing::post(crate::references::check),
        )
        .route(
            "/api/file",
            get(api_file)
                .post(crate::editor::save)
                .layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024)),
        )
        .route(
            "/api/editor/complete",
            axum::routing::post(crate::completion::complete),
        )
        .route("/api/frontend/importers", get(api_importers))
        .route("/api/session/tail", get(api_session_tail))
        .route("/api/session/subagents", get(crate::subagents::live))
        .route(
            "/api/session/subagent/output",
            get(crate::subagents::output),
        )
        .route(
            "/api/session/subagents/output",
            axum::routing::post(crate::subagents::batch).layer(
                axum::extract::DefaultBodyLimit::max(crate::subagents::BATCH_REQUEST_BYTES),
            ),
        )
        .route(
            "/api/session/rename",
            axum::routing::post(crate::names::rename),
        )
        .route("/api/raw", get(api_raw))
        .route("/api/task", get(crate::tasks::inspect))
        .route("/api/tasks", get(crate::delivery::list))
        .route("/api/tasks/{id}", get(crate::delivery::task))
        .route(
            "/api/tasks/{id}/recover",
            axum::routing::get(crate::delivery::recover).post(crate::delivery::recover),
        )
        .route(
            "/api/tasks/{id}/checks",
            axum::routing::post(crate::delivery::checks),
        )
        .route(
            "/api/tasks/{id}/corrections",
            axum::routing::post(crate::delivery::add_correction),
        )
        .route(
            "/api/tasks/{id}/corrections/{correction}",
            axum::routing::post(crate::delivery::edit_correction),
        )
        .route(
            "/api/tasks/{id}/batches",
            axum::routing::post(crate::delivery::send_batch),
        )
        .route(
            "/api/tasks/{id}/feedback",
            axum::routing::post(crate::delivery::refresh_feedback),
        )
        .route(
            "/api/tasks/{id}/form",
            axum::routing::post(crate::delivery::save_form),
        )
        .route(
            "/api/tasks/{id}/form/seed",
            axum::routing::post(crate::delivery::form),
        )
        .route(
            "/api/tasks/{id}/publication",
            axum::routing::post(crate::delivery::publish),
        )
        .route(
            "/api/tasks/{id}/publication/{receipt}/retry",
            axum::routing::post(crate::delivery::retry_publication),
        )
        .route(
            "/api/delivery/schedules",
            axum::routing::get(crate::delivery::schedules).post(crate::delivery::save_schedule),
        )
        .route(
            "/api/delivery/schedules/{id}",
            axum::routing::post(crate::delivery::schedule_action),
        )
        .route(
            "/api/tasks/{id}/checks/{receipt}/stop",
            axum::routing::post(crate::delivery::stop_checks),
        )
        .route("/api/delivery/by-lane", get(crate::delivery::by_lane))
        .route(
            "/api/delivery/issues/preview",
            axum::routing::post(crate::delivery::preview),
        )
        .route(
            "/api/delivery/tasks/start",
            axum::routing::post(crate::delivery::start),
        )
        .route("/api/delivery/receipts/{id}", get(crate::delivery::receipt))
        .route("/api/task/save", axum::routing::post(crate::tasks::save))
        .route("/api/task/stop", axum::routing::post(crate::tasks::stop))
        .route(
            "/api/task/continue",
            axum::routing::post(crate::tasks::continue_task),
        )
        .route(
            "/api/browser/preference",
            get(crate::browser::preference_status).post(crate::browser::preference_save),
        )
        .route(
            "/api/browser/show-local",
            axum::routing::post(crate::browser::show_local),
        )
        .route(
            "/api/browser/reconnect",
            axum::routing::post(crate::browser::reconnect),
        )
        .route(
            "/api/browser/lane",
            axum::routing::post(crate::browser::set_lane),
        )
        .route("/api/context", get(crate::context::inspect))
        .route("/api/context/source", get(crate::context::source))
        .route("/api/chat", get(crate::agent::chat))
        .route("/api/chat/send", axum::routing::post(crate::chat::send))
        .route("/api/chat/busy", get(crate::chat::busy))
        .route("/api/chat/events", get(crate::chat::events))
        .route(
            "/api/chat/control",
            axum::routing::post(crate::runtime::control),
        )
        .route("/api/chat/stop", axum::routing::post(crate::agent::stop))
        .route(
            "/api/attach",
            axum::routing::post(crate::agent::attach)
                // No route overrides axum's 2 MB default, which a phone screenshot clears easily.
                // Scoped to this route: the limit exists for attachments, not for every handler.
                .layer(axum::extract::DefaultBodyLimit::max(10 * 1024 * 1024)),
        )
        .route("/api/git/status", get(api_git_status))
        .route("/api/git/diff", get(api_git_diff))
        .route("/api/git/act", axum::routing::post(api_git_act))
        .route("/api/git/init", axum::routing::post(api_git_init))
        .route("/api/git/log", get(api_git_log))
        .route("/api/git/graph", get(api_git_graph))
        .route("/api/git/commit/diff", get(api_git_commit_diff))
        .route("/api/git/branches", get(api_git_branches))
        .route("/api/git/branch", axum::routing::post(api_git_branch))
        .route("/api/git/remote", axum::routing::post(api_git_remote))
        .route(
            "/mcp",
            axum::routing::post(crate::askmcp::post).get(crate::askmcp::get),
        )
        .route(
            "/api/memory",
            axum::routing::post(crate::review::api_memory),
        )
        .route("/api/readiness/ignore", axum::routing::post(api_ignore))
        .route("/api/git/ignore", axum::routing::post(api_git_ignore))
        .route("/api/review", get(crate::review::api_review))
        .route(
            "/api/review/save",
            axum::routing::post(crate::review::api_review_save),
        )
        .route("/api/adopt", axum::routing::post(crate::review::api_adopt))
        .route("/api/team", get(crate::team::api_team))
        .route("/api/setup", get(crate::setup::api_status))
        .route(
            "/api/project/move",
            get(crate::relocate::api_plan).post(crate::relocate::api_move),
        )
        .route("/api/setup/run", axum::routing::post(crate::setup::api_run))
        .route(
            "/api/team/update",
            axum::routing::post(crate::team::api_update),
        )
        .route("/api/git/stage-all", axum::routing::post(api_git_stage_all))
        .route(
            "/api/git/discard-all",
            axum::routing::post(api_git_discard_all),
        )
        .route(
            "/api/git/commit-staged",
            axum::routing::post(api_git_commit_staged),
        )
        .route("/api/git/push", axum::routing::post(api_git_push))
        .route("/api/git/uncommit", axum::routing::post(api_git_uncommit))
        .route(
            "/api/git/commit",
            axum::routing::post(crate::worktree::api_commit),
        )
        .route("/api/worktree", get(crate::worktree::api_list))
        .route(
            "/api/worktree/create",
            axum::routing::post(crate::worktree::api_create),
        )
        .route(
            "/api/worktree/finish",
            axum::routing::post(crate::worktree::api_finish),
        )
        .route(
            "/api/worktree/discard",
            axum::routing::post(crate::worktree::api_discard),
        )
        .route(
            "/api/git/restore",
            axum::routing::post(crate::snapshot::put_back),
        )
        .route("/api/turns", axum::routing::post(crate::turns::record))
        .route("/api/permissions", get(crate::permissions::list))
        .route(
            "/api/permissions/trust",
            axum::routing::post(crate::permissions::trust),
        )
        .route(
            "/api/permissions/add",
            axum::routing::post(crate::permissions::add),
        )
        .route(
            "/api/permissions/remove",
            axum::routing::post(crate::permissions::remove),
        )
        .route("/api/fs/create", axum::routing::post(crate::fsops::create))
        .route("/api/fs/rename", axum::routing::post(crate::fsops::rename))
        .route("/api/fs/stat", axum::routing::post(crate::fsops::stat))
        .route("/api/fs/delete", axum::routing::post(crate::fsops::delete))
        .route("/api/fs/reveal", axum::routing::post(crate::fsops::reveal))
        .route("/api/term/ws", get(crate::term::ws))
        .route("/api/term/send", axum::routing::post(crate::term::send))
        .route("/api/stream", get(crate::tunnel::ws))
        .route("/api/monitors", get(crate::monitor::api_list))
        .route(
            "/api/monitors/stop",
            axum::routing::post(crate::monitor::api_stop),
        )
        .route(
            "/api/monitors/ack",
            axum::routing::post(crate::monitor::api_ack),
        )
        .route("/api/dev", get(crate::dev::status))
        .route("/api/dev/start", axum::routing::post(crate::dev::start))
        .route("/api/dev/stop", axum::routing::post(crate::dev::stop))
        .route("/api/verify", get(crate::verify::run))
        .route("/api/verify/plan", get(crate::verify::plan))
        .route("/api/connections", get(crate::connect::status))
        .route(
            "/api/connect/github",
            axum::routing::post(crate::connect::connect_github),
        )
        .route(
            "/api/connect/cloudflare",
            axum::routing::post(crate::connect::connect_cloudflare),
        )
        .route(
            "/api/disconnect",
            axum::routing::post(crate::connect::disconnect),
        )
        .route("/api/github/repos", get(crate::connect::repos))
        .route("/api/github/pr", get(crate::pr::create))
        .route("/api/prereview", get(crate::prereview::api_get))
        .route(
            "/api/prereview/start",
            axum::routing::post(crate::prereview::api_start),
        )
        .route(
            "/api/prereview/stop",
            axum::routing::post(crate::prereview::api_stop),
        )
        .route(
            "/api/browser/result",
            axum::routing::post(crate::browser::api_result).layer(
                axum::extract::DefaultBodyLimit::max(crate::browser::SCREENSHOT_WIRE_BYTES),
            ),
        )
        .route(
            "/api/prereview/dismiss",
            axum::routing::post(crate::prereview::api_dismiss),
        )
        .route("/api/plugins", get(crate::plugins::list))
        .route("/api/plugins/install", get(crate::plugins::install))
        .route("/api/plugins/action", get(crate::plugins::action))
        .route("/api/plugins/details", get(crate::plugins::details))
        .route(
            "/api/plugins/marketplaces",
            get(crate::plugins::marketplaces),
        )
        .route(
            "/api/plugins/refresh",
            get(crate::plugins::refresh_marketplaces),
        )
        .route("/api/approve/ask", axum::routing::post(crate::approve::ask))
        .route(
            "/api/lanes",
            get(crate::lanes::list).post(crate::lanes::publish),
        )
        .route("/api/approve/poll", get(crate::approve::poll))
        .route("/api/approve/open", get(crate::approve::open))
        .route(
            "/api/approve/answer",
            axum::routing::post(crate::approve::answer),
        )
        .route(
            "/api/agents/create",
            axum::routing::post(crate::agents::create),
        )
        .route(
            "/api/agents/profiles",
            get(crate::agent_profiles::list).post(crate::agent_profiles::save),
        )
        .route(
            "/api/commands/create",
            axum::routing::post(crate::agents::create_command),
        )
        .route("/api/skills/catalog", get(crate::skills::catalog))
        .route("/api/skills/add", axum::routing::post(crate::skills::add))
        .route(
            "/api/skills/create",
            axum::routing::post(crate::skills::create),
        )
        .route(
            "/api/skills/remove",
            axum::routing::post(crate::skills::remove),
        )
        .route("/api/skills/files", get(crate::skills::files))
        .route(
            "/api/skills/revise",
            axum::routing::post(crate::skills::revise),
        )
        .route("/api/skills/save", axum::routing::post(crate::skills::save))
        .route(
            "/api/skills/move",
            axum::routing::post(crate::skills::relocate),
        )
        .route(
            "/api/skills/generate",
            axum::routing::post(crate::skills::generate),
        )
        .route("/api/mcp/add", get(crate::mcp::add))
        .route("/api/mcp/remove", get(crate::mcp::remove))
        .route(
            "/api/aws/sso",
            axum::routing::post(crate::aws::configure_sso),
        )
        .route("/api/open-url", axum::routing::post(crate::fsops::open_url))
        .route("/api/claude", get(crate::clitools::claude_status))
        // POST: it runs a downloaded script, so it is never a GET, on top of `pair::guard`'s refusal of
        // any cross-site or unauthenticated caller.
        .route(
            "/api/claude/install",
            axum::routing::post(crate::clitools::install_claude),
        )
        .route("/api/claude/login", get(crate::clitools::login_claude))
        .route("/api/cli", get(crate::clitools::status))
        .route("/api/cli/install", get(crate::clitools::install))
        .route("/api/cli/install-all", get(crate::clitools::install_all))
        .route("/api/cli/login", get(crate::clitools::login))
        .route(
            "/api/kubernetes/contexts",
            get(crate::clitools::kubernetes_contexts).post(crate::clitools::kubernetes_select),
        )
        .route(
            "/api/github/clone",
            axum::routing::post(crate::connect::clone),
        )
        .route("/api/open", axum::routing::post(crate::connect::open_repo))
        .route("/api/browse", get(crate::connect::browse))
        .route("/api/browse-files", get(crate::connect::browse_files))
        .route(
            "/api/project/new",
            axum::routing::post(crate::project::create),
        )
        // Every request passes this. Pairing is not routed here at all: it lives on the gateway
        // (`gateway.rs`), because a phone forwarded to a daemon arrives from loopback as the app.
        .layer(axum::middleware::from_fn(crate::pair::guard))
        .layer(axum::middleware::from_fn(report_failures))
        .layer(axum::middleware::from_fn(crate::events::after_mutation))
        .layer(axum::middleware::from_fn(cors))
        .with_state(state.clone());
    crate::tunnel::install(app.clone());

    // What happens outside Keel — a session started in a terminal, a file saved in an editor —
    // reaches the window through these.
    crate::events::watch(state.clone());
    // A trusted project keeps Keel's own team, skills and suggested plugins current on its own.
    crate::setup::watch(state);

    // Loopback, whatever any preference says: a phone reaches a project through the gateway.
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .with_context(|| format!("binding {addr} (is another keel already running?)"))?;

    println!("\n  Keel — {url}\n  Ctrl-C to stop\n");

    // `ConnectInfo` is what lets the guard tell a loopback caller from a stranger. Without it the
    // guard cannot answer its only question, so this is not an optional flourish.
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .context("serving")?;
    Ok(())
}

/// The desktop app's webview, and only it, may read responses from another origin
/// ([`crate::pair::APP_ORIGINS`]). Echoing those exact origins — never `*` — is what lets it read
/// the answers without letting an ordinary web page in a browser do the same.
pub(crate) async fn cors(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    // no-blocking: a header comparison.
    use axum::http::{HeaderValue, Method, StatusCode, header};
    use axum::response::IntoResponse;
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|o| o.to_str().ok())
        .filter(|o| crate::pair::APP_ORIGINS.contains(o))
        .map(str::to_string);
    let preflight = req.method() == Method::OPTIONS;
    let mut response = match (&origin, preflight) {
        (Some(_), true) => StatusCode::NO_CONTENT.into_response(),
        _ => next.run(req).await,
    };
    if let Some(origin) = origin
        && let Ok(value) = HeaderValue::from_str(&origin)
    {
        let h = response.headers_mut();
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
        h.insert(header::VARY, HeaderValue::from_static("Origin"));
        if preflight {
            h.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST, DELETE"),
            );
            h.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("content-type, authorization"),
            );
            h.insert(
                header::ACCESS_CONTROL_MAX_AGE,
                HeaderValue::from_static("600"),
            );
        }
    }
    response
}

/// Every failure the daemon returns, reported once, from one place.
///
/// Sixty handlers each returned `(StatusCode, String)` to the app and to nobody else, so the only
/// evidence that a tester's Keel was failing was the tester saying so — and by then they have
/// stopped trusting it. This is the cheapest possible fix for that: one layer, every route.
///
/// The matched route *pattern* travels, never the concrete path — `/api/pair/devices/{id}` would
/// otherwise carry a device id — and the body never travels at all, because a handler's message
/// quotes paths, branch names and the person's own text.
pub(crate) async fn report_failures(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    // No `MatchedPath` means no such route — a probe, a favicon, a stale client, a typo in a
    // curl. That is the caller being wrong, not Keel failing, and reporting it means anything
    // that touches the port fills the issue list with 404s nobody can act on.
    let route = req
        .extensions()
        .get::<axum::extract::MatchedPath>()
        .map(|m| m.as_str().to_string());
    let response = next.run(req).await;
    let status = response.status();
    if let (Some(route), true) = (route, status.is_client_error() || status.is_server_error()) {
        sentry::with_scope(
            |scope| {
                scope.set_tag("route", &route);
                scope.set_tag("status", status.as_u16().to_string());
            },
            || {
                sentry::capture_message(
                    &format!("{route} failed with {}", status.as_u16()),
                    if status.is_server_error() {
                        sentry::Level::Error
                    } else {
                        sentry::Level::Warning
                    },
                )
            },
        );
    }
    response
}

/// Walking a repository is filesystem work, not async work.
///
/// Every handler here used to do its work directly on the executor. A `git clone` of a real
/// repository takes seconds to minutes, and for all of it Keel served nothing at all — reported as
/// the screen freezing after cloning a project. The same was true, less dramatically, of walking a
/// large tree or running the scanner.
async fn api_tree(Checkout(repo): Checkout) -> Json<Vec<crate::tree::Node>> {
    Json(blocking(move || crate::tree::tree(&repo), Vec::new()).await)
}

async fn api_file(
    Checkout(repo): Checkout,
    Query(query): Query<crate::tree::FileQuery>,
) -> Result<Json<crate::tree::FileContent>, (axum::http::StatusCode, String)> {
    in_blocking(move || crate::tree::read_file(&repo, &query.path))
        .await
        .map(Json)
        .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

#[derive(serde::Deserialize)]
struct ImportersQuery {
    file: String,
}

async fn api_importers(
    Checkout(repo): Checkout,
    Query(query): Query<ImportersQuery>,
) -> Json<Vec<String>> {
    Json(
        blocking(
            move || crate::imports::importers_of(&repo, &query.file),
            Vec::new(),
        )
        .await,
    )
}

/// Run blocking work off the executor, so one slow call cannot stall the whole server.
///
/// The caller supplies what to return if the task panics, rather than the helper requiring
/// `Default` — a scan report has no meaningful empty value, and inventing one to satisfy a
/// signature is the wrong way round.
/// A handler's whole body, off the executor, handing back what it returns — for a body with
/// no natural fallback value. A panic in it panics here, as it would have inline.
pub(crate) async fn in_blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    match tokio::task::spawn_blocking(work).await {
        Ok(v) => v,
        Err(e) if e.is_panic() => std::panic::resume_unwind(e.into_panic()),
        Err(_) => panic!("a blocking handler was cancelled by runtime shutdown"),
    }
}

pub(crate) async fn blocking<T, F>(work: F, fallback: T) -> T
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(work).await.unwrap_or(fallback)
}

async fn api_raw(
    Checkout(repo): Checkout,
    Query(query): Query<crate::tree::FileQuery>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    // Whatever the person clicked on: a screenshot, a PDF, a video the agent put in the tree.
    // Reading it is a blocking read of an arbitrary number of bytes.
    let read = blocking(
        move || crate::tree::read_raw(&repo, &query.path),
        Err("could not read that file".to_string()),
    )
    .await;
    match read {
        Ok((bytes, mime)) => ([(header::CONTENT_TYPE, mime)], bytes).into_response(),
        Err(e) => (axum::http::StatusCode::BAD_REQUEST, e).into_response(),
    }
}

#[derive(serde::Deserialize)]
struct TailQuery {
    id: String,
    /// The directory the session was launched from, when not the repository.
    cwd: Option<String>,
    /// Where the last read stopped. `0` for the whole transcript.
    #[serde(default)]
    from: u64,
    /// `1` for decoded `turn` ops in place of raw `msg` records (`keel_workspace::conversation`).
    /// Absent, the stream is exactly what it has always been, so the Swift app is untouched.
    ops: Option<String>,
    /// Whose transcript: `claude` (the default, what every older client meant) or `codex`.
    agent: Option<String>,
    /// `1` for a stream that only watches: a paired phone. The window that has the lane already
    /// follows the session, and a second follower would run the turn's checks, facts and commit
    /// twice and end a running turn when the phone locks and its stream drops.
    reader: Option<String>,
}

impl TailQuery {
    fn ops(&self) -> bool {
        matches!(self.ops.as_deref(), Some("1" | "true"))
    }

    /// Whether this stream takes on a session's lifecycle (follower, task memory) at catch-up:
    /// never for a reader, and never for a session a lane in this daemon is driving.
    fn drives(&self, owned: bool) -> bool {
        !owned && !matches!(self.reader.as_deref(), Some("1" | "true"))
    }
}

/// One `turn` event: the ops a record or a batch produced, as one frame.
fn turn_event(
    frames: &[keel_workspace::conversation::Frame],
) -> Option<axum::response::sse::Event> {
    if frames.is_empty() {
        return None;
    }
    let json = serde_json::to_string(frames).ok()?;
    Some(
        axum::response::sse::Event::default()
            .event("turn")
            .data(json),
    )
}

/// Follow one session's transcript, live.
///
/// This is what makes a session running somewhere else — a terminal, another editor — visible
/// here. Claude Code appends every record to `~/.claude/projects/<key>/<id>.jsonl` as it goes,
/// whoever started it, so the file is already the live feed; nothing was reading it as one.
///
/// Read-only, and deliberately so: two processes driving one conversation is a claim problem, and
/// `AppState::claim` is about lanes and working trees rather than sessions.
///
/// The events are the **same `msg` events `/api/chat` emits**, because the records are the same
/// shape the app's decoder already reads. That is the whole reason this is cheap: replaying a
/// session and following one become one path, and it is the path that has always drawn a live
/// turn — so a reopened conversation gets its reasoning, its tool arguments and its raw lines
/// back, none of which the two-endpoint replay ever carried.
///
/// Polled rather than watched. `notify` would be a dependency and a platform-specific one, and
/// what it would buy over a `stat` every 400 ms is latency nobody can see.
async fn api_session_tail(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
    Query(query): Query<TailQuery>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    use axum::response::sse::{Event, KeepAlive, Sse};

    let agent = match keel_workspace::Follows::from_query(query.agent.as_deref()) {
        Ok(agent) => agent,
        Err(why) => return (axum::http::StatusCode::BAD_REQUEST, why).into_response(),
    };
    let home = keel_workspace::claude_home().unwrap_or_else(|| "/nonexistent".into());
    let dir = if query.cwd.is_some() {
        state.session_dir(query.cwd.as_deref())
    } else {
        repo
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Event, std::convert::Infallible>>(256);
    let store = state.repo();

    // Facts as they are emitted about this session, from whoever is driving it: a lane in this
    // window or another, or the daemon itself. Ends when the poll below ends — `stop` is dropped
    // with it — or when the window goes.
    let (stop, mut stopped) = tokio::sync::oneshot::channel::<()>();
    {
        let tx = tx.clone();
        let session = query.id.clone();
        tokio::spawn(async move {
            let mut facts = crate::turns::subscribe(&session);
            loop {
                let emitted = tokio::select! {
                    _ = &mut stopped => return,
                    e = facts.recv() => match e {
                        Ok(e) => e,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                    },
                };
                let Ok(json) = serde_json::to_string(&*emitted) else {
                    continue;
                };
                if tx
                    .send(Ok(Event::default().event("fact").data(json)))
                    .await
                    .is_err()
                {
                    return;
                }
            }
        });
    }

    let watched = state.clone();
    let ops = query.ops();
    tokio::spawn(async move {
        let _stop = stop;
        let mut from = query.from;
        // Decoded here rather than in every client, when asked for. Lives as long as the stream:
        // it holds the one open turn and nothing else.
        let mut decoder = ops.then(|| agent.decoder());
        // The first read is the catch-up; every one after it is the few hundred bytes that were
        // appended.
        let mut first = true;
        // The replay's last prompt: the turn that may still be running when the window opened. A
        // terminal lane's prompt reaches task memory only through this stream, so it is fed once,
        // after the replay, while earlier prompts are history (`input` ignores a repeat).
        let mut replayed_prompt: Option<String> = None;
        // Found once: Codex's is a walk of its sessions folder. Not there yet — a conversation
        // whose first message has not been written — is the `fatal` below, and the window asks
        // again.
        let transcript = {
            let (d, sid) = (dir.clone(), query.id.clone());
            blocking(move || agent.locate(&d, &sid), None).await
        };
        let child_reader = transcript
            .clone()
            .map(|t| crate::subagents::watch(t, &dir, &query.id));
        let mut children = None;
        // What Keel knew about these turns, keyed by the record that opened each. Sent right
        // after that record on the first pass, so a replayed turn carries its files, gate, commit
        // and cost exactly where a live one would have.
        let mut known: std::collections::HashMap<String, crate::turns::Record> = {
            let (store, id) = (store.clone(), query.id.clone());
            blocking(
                move || {
                    crate::turns::read(&store, &id)
                        .into_iter()
                        .map(|r| (r.turn.clone(), r))
                        .collect()
                },
                std::collections::HashMap::new(),
            )
            .await
        };
        // Woken by the file rather than by a clock. A watch on the transcript and on Claude
        // Code's pid files; the sleep below is the fallback for a watcher that could not be made.
        let (wake_tx, mut wake) = tokio::sync::mpsc::channel::<()>(1);
        let _watcher = watch_session(transcript.as_ref(), &home, wake_tx);
        let mut follower: Option<crate::turns::Follower> = None;
        // The turn in flight when the window arrives: the last prompt of the replay with no
        // turn-end after it. A follower that starts at catch-up would otherwise never see that
        // turn open, and a window relaunched mid-turn — every `make dev` — lost the turn's
        // files, gate and commit for good.
        let mut inflight: Option<(String, String, Option<String>, String)> = None;
        let mut alive = session_status(agent, &home, &query.id, false).is_some();
        let mut last_bytes = std::time::Instant::now();
        let mut said_ended = false;
        let mut observation = None;
        loop {
            if tx.is_closed() {
                break;
            }
            let t = transcript.clone();
            // Every read is off the executor, and bounded: the first is the tail of the file,
            // not the file, and none takes more than `MAX_READ` in one go.
            let read: Option<(Vec<String>, u64, u64)> = if first && from == 0 {
                blocking(move || t?.tail_last(keel_workspace::MAX_READ), None).await
            } else {
                blocking(move || t?.tail(from).map(|(l, n)| (l, n, 0)), None).await
            };
            let Some((lines, next, started_at)) = read else {
                if let Some(d) = decoder.as_mut()
                    && let Some(e) =
                        turn_event(&d.close(keel_workspace::conversation::Ending::Interrupted))
                {
                    let _ = tx.send(Ok(e)).await;
                }
                let _ = tx
                    .send(Ok(Event::default()
                        .event("fatal")
                        .data("that session's transcript is not on this machine")))
                    .await;
                break;
            };
            // A read only succeeds with a transcript to read.
            let Some(t) = transcript.as_ref() else { break };

            // A very long history sent whole is a wall of records the app has to decode on its
            // main actor before it can draw anything. The tail is what a person opening a
            // conversation is looking for, so the head is dropped and the app is told.
            let (lines, dropped) = if first && lines.len() > MAX_REPLAY {
                let dropped = lines.len() - MAX_REPLAY;
                (lines[dropped..].to_vec(), dropped)
            } else {
                (lines, 0)
            };
            if first && (dropped > 0 || started_at > 0) {
                let _ = tx
                    .send(Ok(Event::default().event("truncated").data(
                        serde_json::json!({ "records": dropped, "bytes": started_at }).to_string(),
                    )))
                    .await;
            }
            // Decoded off the executor: the first pass is up to `MAX_READ` of JSON, and the source
            // test that guards handlers cannot see inside a spawned task. One frame per record,
            // in step with the lines below, plus whatever the batch's end flushes.
            let mut decoded: std::collections::VecDeque<Vec<keel_workspace::conversation::Frame>> =
                Default::default();
            if let Some(d) = decoder.take() {
                // No per-record offsets: `tail` has already dropped the records nobody is shown,
                // so they cannot be rebuilt from what is left, and a wrong one is worse than none.
                // A client resumes from `caught-up`, which is the reader's own.
                let batch = lines.clone();
                let done = blocking(
                    move || {
                        let mut d = d;
                        let now = std::time::Instant::now();
                        let mut out: Vec<Vec<keel_workspace::conversation::Frame>> =
                            batch.iter().map(|l| d.feed(l, None, now)).collect();
                        if let Some(last) = out.last_mut() {
                            last.extend(d.flush_all());
                        }
                        Some((d, out))
                    },
                    None,
                )
                .await;
                let Some((d, out)) = done else {
                    let _ = tx
                        .send(Ok(Event::default()
                            .event("fatal")
                            .data("the transcript could not be read")))
                        .await;
                    break;
                };
                decoder = Some(d);
                decoded = out.into();
            }
            let mut wrote = false;
            for line in lines {
                wrote = true;
                let frames = decoded.pop_front();
                let kind = match t.kind_of(&line) {
                    // Codex records no working directory per prompt; the conversation's is this
                    // one, and without it the turn would claim and photograph the project root.
                    keel_workspace::Kind::Opener {
                        uuid,
                        prompt,
                        at,
                        cwd: None,
                    } if agent != keel_workspace::Follows::Claude => keel_workspace::Kind::Opener {
                        uuid,
                        prompt,
                        at,
                        cwd: Some(dir.to_string()),
                    },
                    kind => kind,
                };
                let opener = if first && !known.is_empty() {
                    t.opener_of(&line)
                } else {
                    None
                };
                // A task notification is Claude Code's note to itself. It is read here, as a
                // job finishing, and never drawn: drawn, it was a blue bubble attributed to the
                // person that split the turn.
                let event = match frames {
                    Some(frames) => turn_event(&frames),
                    None if matches!(kind, keel_workspace::Kind::JobDone { .. }) => None,
                    None => Some(Event::default().event("msg").data(line)),
                };
                if let Some(event) = event
                    && tx.send(Ok(event)).await.is_err()
                {
                    break; // The window closed, or the lane opened something else.
                }
                // Once per turn: a Codex turn opens again with every word typed into it.
                if let Some(record) = opener.and_then(|uuid| known.remove(&uuid)) {
                    for fact in record.facts() {
                        let Ok(json) = serde_json::to_string(&fact) else {
                            continue;
                        };
                        if tx
                            .send(Ok(Event::default().event("fact").data(json)))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
                // Live prompts only: the first pass replays the history, and feeding it again on
                // every reopen pushed old prompts back as fresh steering, rewriting the store each.
                if let keel_workspace::Kind::Opener { prompt, .. } = &kind
                    && first
                {
                    replayed_prompt = Some(prompt.clone());
                } else if let keel_workspace::Kind::Opener { prompt, .. } = &kind
                    && query.drives(false)
                {
                    let (task_repo, task_session, task_provider, task_prompt) = (
                        store.clone(),
                        query.id.clone(),
                        query.agent.clone().unwrap_or_else(|| "claude".into()),
                        prompt.clone(),
                    );
                    let _ = in_blocking(move || {
                        crate::tasks::input(&task_repo, &task_provider, &task_session, &task_prompt)
                    })
                    .await;
                }
                if follower.is_none() {
                    match &kind {
                        keel_workspace::Kind::Opener {
                            uuid,
                            prompt,
                            cwd,
                            at,
                        } if inflight.as_ref().is_none_or(|i| &i.0 != uuid) => {
                            inflight = Some((uuid.clone(), prompt.clone(), cwd.clone(), at.clone()))
                        }
                        keel_workspace::Kind::TurnEnd => inflight = None,
                        _ => {}
                    }
                }
                if let Some(f) = &mut follower {
                    match kind {
                        keel_workspace::Kind::Opener {
                            uuid,
                            prompt,
                            cwd,
                            at,
                        } => f.opened(uuid, prompt, cwd, Some(at)).await,
                        keel_workspace::Kind::TurnEnd => f.turn_ended(),
                        keel_workspace::Kind::JobStarted { id, command } => {
                            f.job(crate::turns::Fact::JobStarted { id, command }).await
                        }
                        keel_workspace::Kind::JobDone { id } => {
                            f.job(crate::turns::Fact::JobDone { id }).await
                        }
                        keel_workspace::Kind::Other => {}
                    }
                    f.wrote();
                }
            }
            if tx.is_closed() {
                break;
            }
            if wrote {
                last_bytes = std::time::Instant::now();
                said_ended = false;
            }
            // Display state has its own cursor: an unsettled timer can precede later responses.
            // It never drives the follower's checks, commits, or completion decisions.
            if let Some(reader) = &child_reader
                && let Some(current) = crate::subagents::snapshot(
                    reader.clone(),
                    if said_ended {
                        Some(false)
                    } else if alive {
                        Some(true)
                    } else {
                        None
                    },
                    crate::term::live_since(&query.id),
                )
                .await
                && children.as_ref() != Some(&current)
            {
                let json = serde_json::to_string(&current).expect("child activity");
                if tx
                    .send(Ok(Event::default().event("subagents").data(json)))
                    .await
                    .is_err()
                {
                    break;
                }
                children = Some(current);
            }
            let reader = t.clone();
            if let Some(current) = blocking(move || reader.observation(), None).await {
                let current =
                    terminal_observation(current, crate::term::live_since(&query.id).as_deref());
                if observation.as_ref() != Some(&current) {
                    let json = serde_json::to_string(&current).expect("observation");
                    if tx
                        .send(Ok(Event::default().event("observation").data(json)))
                        .await
                        .is_err()
                    {
                        break;
                    }
                    observation = Some(current);
                }
            }
            if first {
                first = false;
                if let Some(task_prompt) = replayed_prompt.take()
                    && query.drives(false)
                {
                    let (task_repo, task_session, task_provider) = (
                        store.clone(),
                        query.id.clone(),
                        query.agent.clone().unwrap_or_else(|| "claude".into()),
                    );
                    let _ = in_blocking(move || {
                        crate::tasks::input(&task_repo, &task_provider, &task_session, &task_prompt)
                    })
                    .await;
                }
                // A replay that ends inside a turn nobody is still writing: that turn is over,
                // and every call in it that never answered is answered now. A busy one stays open
                // and belongs to the follower.
                if let Some(d) = decoder.as_mut()
                    && d.is_open()
                    && !in_flight(
                        agent,
                        &home,
                        &query.id,
                        inflight.as_ref().map(|i| i.3.as_str()),
                    )
                    && let Some(e) =
                        turn_event(&d.close(keel_workspace::conversation::Ending::CaughtUp))
                    && tx.send(Ok(e)).await.is_err()
                {
                    break;
                }
                // "Everything that already happened has been sent." Turns before this are a
                // replay; turns after it are the session running now.
                // The offset, not an empty string — axum writes no `data:` line at all for an
                // empty payload, which makes the frame a name with nothing under it and leaves
                // every client's parser to decide whether that is an event. Somewhere useful to
                // resume from is better than nothing to say.
                if tx
                    .send(Ok(Event::default()
                        .event("caught-up")
                        .data(next.to_string())))
                    .await
                    .is_err()
                {
                    break;
                }
                // From here, a session nobody in Keel is driving gets the lifecycle a lane's
                // turn gets. One a lane is driving is that lane's chat task's business.
                if query.drives(watched.owns_session(&query.id)) {
                    watched.attach_follower(&query.id);
                    let mut f = match agent {
                        keel_workspace::Follows::Claude => crate::turns::Follower::new(
                            watched.clone(),
                            store.clone(),
                            home.clone(),
                            query.id.clone(),
                        ),
                        _ => crate::turns::Follower::from_transcript(
                            watched.clone(),
                            store.clone(),
                            query.id.clone(),
                            t.clone(),
                        ),
                    };
                    // Busy, with a prompt nothing has closed: that turn is running now, and it
                    // is this follower's from here. The photograph is late — the turn may have
                    // written already — which beats no record of the turn at all.
                    if let Some((uuid, prompt, cwd, at)) = inflight.take()
                        && in_flight(agent, &home, &query.id, Some(&at))
                    {
                        f.opened(uuid, prompt, cwd, Some(at)).await;
                    }
                    follower = Some(f);
                }
            }
            from = next;
            if let Some(f) = &mut follower {
                f.read_to(next);
                f.tick().await;
            }
            // The process went away and the file went quiet: the session is over, and the app
            // is told so a turn cut short by ⌃C in the terminal does not stay "running".
            let open = match &follower {
                Some(f) => f.is_open(),
                None => decoder.as_ref().is_some_and(|d| d.is_open()),
            };
            let now_alive = session_status(agent, &home, &query.id, open).is_some();
            if alive
                && !now_alive
                && !said_ended
                && last_bytes.elapsed() >= std::time::Duration::from_secs(5)
            {
                if let Some(f) = &mut follower {
                    f.close().await;
                }
                if let Some(d) = decoder.as_mut()
                    && let Some(e) =
                        turn_event(&d.close(keel_workspace::conversation::Ending::Gone))
                {
                    let _ = tx.send(Ok(e)).await;
                }
                let _ = tx
                    .send(Ok(Event::default().event("ended").data("gone")))
                    .await;
                said_ended = true;
            }
            // Lowered only once the end is said: a process that went within 5 s of its last write
            // — which is how a Codex CLI usually goes — left `alive` false before the quiet was up,
            // the edge above never fired, and the lane read as working for good.
            alive = still_alive(alive, now_alive, said_ended);
            // The stream stays open for a session that is not being written: waiting on the
            // watcher costs nothing, and a session resumed in a terminal later is picked up here.
            let fallback = std::time::Duration::from_secs(if alive { 2 } else { 5 });
            tokio::select! {
                _ = tx.closed() => break,
                _ = wake.recv() => {}
                _ = tokio::time::sleep(fallback) => {}
            }
        }
        if let Some(f) = &mut follower {
            f.close().await;
            watched.detach_follower(&query.id);
        }
    });

    Sse::new(tokio_stream::wrappers::ReceiverStream::new(rx))
        .keep_alive(KeepAlive::default())
        .into_response()
}

/// What the process running a followed session says it is doing, or `None` when none has it
/// open. Claude Code's pid file says; for Codex there is no such file, and a live Codex is always
/// a Keel terminal, so the terminal is the answer and the open turn is what it is doing.
fn session_status(
    agent: keel_workspace::Follows,
    home: &Utf8Path,
    id: &str,
    open: bool,
) -> Option<keel_workspace::Status> {
    match agent {
        keel_workspace::Follows::Claude => keel_workspace::status(home, id),
        _ => crate::term::live(id).then_some(if open {
            keel_workspace::Status::Busy
        } else {
            keel_workspace::Status::Idle
        }),
    }
}

/// Whether a session counts as alive for the next pass: it goes on counting until its end has
/// been said, so the "gone and quiet" edge can still fire once the quiet is up.
fn still_alive(was: bool, now: bool, said_ended: bool) -> bool {
    now || (was && !said_ended)
}

/// Preserve reported usage after process exit while discarding activity from its old lifetime.
fn terminal_observation(
    mut current: keel_workspace::Observation,
    since: Option<&str>,
) -> keel_workspace::Observation {
    current.running &=
        since.is_some_and(|since| current.at.as_deref().is_some_and(|at| at >= since));
    if since.is_none() {
        current.background.clear();
    }
    current
}

/// Whether the turn a replay ended inside is still being written. Claude Code's pid file says.
/// For Codex, a live terminal is not enough: a terminal resumed after a relaunch is live and idle
/// at its prompt, and the turn its last process died in is over. Only a turn asked after the
/// running terminal started is that terminal's. Both stamps are the same fixed-width UTC form, so
/// they compare as text.
fn in_flight(agent: keel_workspace::Follows, home: &Utf8Path, id: &str, at: Option<&str>) -> bool {
    match agent {
        keel_workspace::Follows::Claude => matches!(
            keel_workspace::status(home, id),
            Some(keel_workspace::Status::Busy | keel_workspace::Status::Unknown)
        ),
        _ => crate::term::live_since(id)
            .is_some_and(|since| at.is_some_and(|at| at >= since.as_str())),
    }
}

/// Records sent when catching up on a conversation that was already long.
const MAX_REPLAY: usize = 1_500;

/// Watch a session's transcript and Claude Code's pid files, waking `wake` on any change.
///
/// A watch per file (FSEvents with no latency on macOS, `ReadDirectoryChangesW` on Windows):
/// instant, and never a recursive walk. `None` when a watcher cannot be made,
/// in which case the poll's fallback sleep is the whole of it.
fn watch_session(
    transcript: Option<&keel_workspace::Transcript>,
    home: &Utf8Path,
    wake: tokio::sync::mpsc::Sender<()>,
) -> Option<notify::RecommendedWatcher> {
    use notify::Watcher;
    let mut watcher =
        notify::recommended_watcher(move |_: Result<notify::Event, notify::Error>| {
            // A full slot means a wake is already pending, which is the same thing.
            let _ = wake.try_send(());
        })
        .ok()?;
    for path in transcript.map(|t| t.watched()).unwrap_or_default() {
        let _ = watcher.watch(path.as_std_path(), notify::RecursiveMode::NonRecursive);
    }
    // Claude Code's pid files; the others have none.
    if transcript.is_none_or(|t| t.agent() == keel_workspace::Follows::Claude) {
        let _ = watcher.watch(
            home.join("sessions").as_std_path(),
            notify::RecursiveMode::NonRecursive,
        );
    }
    Some(watcher)
}

async fn api_git_status(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
) -> Json<crate::repo::GitStatus> {
    Json(
        blocking(
            move || {
                let mut status = crate::repo::git_status(&repo);
                // One repository at the opened folder: a workspace has no single branch to share.
                if matches!(status.repos.as_slice(), [one] if one.dir.is_empty()) {
                    (status.head, status.ahead, status.pr) =
                        crate::pr::sharing(&state.repo(), &repo, status.branch.as_deref());
                    let kept = |c: &&crate::repo::Change| !crate::worktree::kept_out(&c.path);
                    status.unsaved = Some(status.changes.iter().filter(kept).count());
                }
                status
            },
            Default::default(),
        )
        .await,
    )
}

async fn api_git_diff(
    Checkout(repo): Checkout,
    Query(query): Query<GitDiffQuery>,
) -> Json<crate::repo::DiffResponse> {
    Json(
        blocking(
            move || {
                let before = crate::delivery::capture(&repo).ok();
                let mut diff = query
                    .staged
                    .map(|staged| crate::repo::git_diff_area(&repo, &query.path, Some(staged)))
                    .unwrap_or_else(|| crate::repo::git_diff(&repo, &query.path));
                if before == crate::delivery::capture(&repo).ok() {
                    diff.identity = before;
                }
                diff
            },
            Default::default(),
        )
        .await,
    )
}

#[derive(serde::Deserialize)]
struct GitDiffQuery {
    path: String,
    staged: Option<bool>,
}

#[derive(serde::Deserialize)]
struct GitActRequest {
    action: String,
    path: String,
    /// For `stage-hunk` and `discard-hunk`: the hunk's id as the diff reported it — its content,
    /// so a file that moved since it was shown is refused rather than acted on at the wrong place.
    hunk: Option<String>,
}

/// Stage, unstage or discard one file, from the Changes panel.
/// `git init`, for a project that is not one yet.
#[derive(serde::Deserialize)]
struct LogQuery {
    #[serde(default = "twenty")]
    n: usize,
}
fn twenty() -> usize {
    20
}

async fn api_git_log(
    Checkout(repo): Checkout,
    Query(q): Query<LogQuery>,
) -> Json<Vec<crate::repo::Commit>> {
    Json(
        blocking(
            move || crate::repo::git_log(&repo, q.n.min(100)),
            Vec::new(),
        )
        .await,
    )
}

#[derive(serde::Deserialize)]
struct GraphQuery {
    #[serde(default = "twenty")]
    n: usize,
    #[serde(default)]
    all: bool,
}

async fn api_git_graph(
    Checkout(repo): Checkout,
    Query(q): Query<GraphQuery>,
) -> Result<Json<Vec<crate::repo::GraphCommit>>, (axum::http::StatusCode, String)> {
    in_blocking(move || {
        crate::repo::git_graph(&repo, q.n, q.all)
            .map(Json)
            .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
    })
    .await
}

async fn api_git_branches(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
) -> Result<Json<crate::repo::Branches>, (axum::http::StatusCode, String)> {
    in_blocking(move || {
        let mut branches = crate::repo::git_branches(&repo).map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))?;
        branches.restriction = if repo.real().ok() != state.repo().real().ok() {
            Some("This lane owns its branch. Switch branches from a project-workspace lane.".into())
        // Asked of the claims in memory, never by taking the checkout's exclusive lock: this runs
        // on every git event, and a turn whose claim landed in that instant was refused. The switch
        // itself still takes the lock, so this is the label and that is the guarantee.
        } else if state.writer_of(&repo).is_some() {
            Some("An agent is using this checkout. Wait for it to finish or stop its turn before switching.".into())
        } else { None };
        Ok(Json(branches))
    }).await
}

#[derive(serde::Deserialize)]
struct BranchBody {
    action: String,
    name: String,
    kind: Option<String>,
}

/// Offline lifecycle tests exercise the real branch handler without starting a listening daemon.
#[cfg(test)]
pub(crate) async fn fixture_switch_branch(
    state: Arc<AppState>,
    repo: Utf8PathBuf,
) -> Result<Json<String>, (axum::http::StatusCode, String)> {
    api_git_branch(
        State(state),
        Checkout(repo),
        Json(BranchBody {
            action: "checkout".into(),
            name: "other".into(),
            kind: Some("local".into()),
        }),
    )
    .await
}

async fn api_git_branch(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
    Json(b): Json<BranchBody>,
) -> Result<Json<String>, (axum::http::StatusCode, String)> {
    // Switching the tree under a turn moves every file the agent is in the middle of.
    in_blocking(move || {
        let _held = if matches!(b.action.as_str(), "create" | "checkout") {
            if repo.real().ok() != state.repo().real().ok() {
                return Err((
                    axum::http::StatusCode::CONFLICT,
                    "This lane owns its branch. Switch branches from a project-workspace lane."
                        .into(),
                ));
            }
            let key = format!("keel:branch:{repo}");
            let token = state
                .reserve_checkout(&key, &repo)
                .map_err(|e| (axum::http::StatusCode::CONFLICT, e))?;
            Some(Held::new(state.clone(), key, token))
        } else {
            None
        };
        let result = match b.kind.as_deref() {
            None => crate::repo::git_branch_act(&repo, &b.action, &b.name),
            kind => crate::repo::git_branch_target(&repo, &b.action, &b.name, kind),
        };
        result
            .map(Json)
            .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
    })
    .await
}

#[derive(serde::Deserialize)]
struct RemoteBody {
    action: String,
    url: Option<String>,
}

async fn api_git_remote(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
    Json(b): Json<RemoteBody>,
) -> Result<Json<String>, (axum::http::StatusCode, String)> {
    in_blocking(move || {
        // A pull changes source files: keep a writer claim until git has finished, across windows.
        let _held = if b.action == "pull" {
            Some(crate::writes::hold(&state, &repo, "git pull")?)
        } else {
            None
        };
        crate::repo::git_remote_act(&repo, &b.action, b.url.as_deref())
            .map(Json)
            .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
    })
    .await
}

/// A commit or a discard while an agent is mid-turn in this tree takes its half-written files with
/// it — into the commit, or into the bin. Rewind refused this case from the start; these did not.
pub(crate) fn not_mid_turn(
    state: &AppState,
    checkout: &Utf8Path,
) -> Result<(), (axum::http::StatusCode, String)> {
    match state.writer_of(checkout) {
        Some(who) => Err((
            axum::http::StatusCode::CONFLICT,
            format!(
                "{} is writing this working tree right now. Wait for it to finish — doing this now \
                 would take its half-written files with it.",
                if who.starts_with("term:") {
                    "An agent in a terminal".to_string()
                } else {
                    format!("“{who}”")
                }
            ),
        )),
        None => Ok(()),
    }
}

async fn api_git_discard_all(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
) -> Result<Json<(u32, u32)>, (axum::http::StatusCode, String)> {
    not_mid_turn(&state, &repo)?;
    blocking(
        move || crate::repo::git_discard_all(&repo),
        Err("timed out".into()),
    )
    .await
    .map(Json)
    .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

#[derive(serde::Deserialize)]
struct StageAllBody {
    stage: bool,
}

async fn api_git_stage_all(
    Checkout(repo): Checkout,
    Json(b): Json<StageAllBody>,
) -> Result<Json<bool>, (axum::http::StatusCode, String)> {
    blocking(
        move || crate::repo::git_stage_all(&repo, b.stage),
        Err("timed out".into()),
    )
    .await
    .map(|()| Json(true))
    .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

async fn api_git_commit_staged(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
    Json(b): Json<crate::worktree::CommitBody>,
) -> Result<Json<bool>, (axum::http::StatusCode, String)> {
    not_mid_turn(&state, &repo)?;
    blocking(
        move || crate::repo::git_commit_staged(&repo, &b.message),
        Err("timed out".into()),
    )
    .await
    .map(|()| Json(true))
    .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

#[derive(serde::Deserialize)]
struct ShaQuery {
    sha: String,
    /// One file of the commit rather than all of them.
    path: Option<String>,
}

async fn api_git_commit_diff(
    Checkout(repo): Checkout,
    Query(q): Query<ShaQuery>,
) -> Result<Json<Vec<crate::repo::DiffResponse>>, (axum::http::StatusCode, String)> {
    blocking(
        move || crate::repo::git_commit_diff(&repo, &q.sha, q.path.as_deref()),
        Err("timed out".into()),
    )
    .await
    .map(Json)
    .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

async fn api_git_push(
    Checkout(repo): Checkout,
) -> Result<Json<String>, (axum::http::StatusCode, String)> {
    blocking(
        move || crate::repo::git_push(&repo),
        Err("timed out".into()),
    )
    .await
    .map(Json)
    .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

async fn api_git_uncommit(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
) -> Result<Json<bool>, (axum::http::StatusCode, String)> {
    not_mid_turn(&state, &repo)?;
    blocking(
        move || crate::repo::git_uncommit(&repo),
        Err("timed out".into()),
    )
    .await
    .map(|()| Json(true))
    .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

async fn api_git_init(
    Checkout(repo): Checkout,
) -> Result<Json<bool>, (axum::http::StatusCode, String)> {
    blocking(
        move || crate::repo::git_init(&repo),
        Err("timed out".into()),
    )
    .await
    .map(|()| Json(true))
    .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

async fn api_git_act(
    State(state): State<Arc<AppState>>,
    Checkout(repo): Checkout,
    Json(req): Json<GitActRequest>,
) -> Result<Json<bool>, (axum::http::StatusCode, String)> {
    // A lane's checkout does not hold every file the panel can show — a session edit may have
    // been made in the project itself, or in a nested repository — and "no such file" for a
    // path the person is looking at is the least useful error there is. The project root is
    // the second place to look, and `resolve` still refuses anything outside it.
    if req.action.starts_with("discard") {
        not_mid_turn(&state, &repo)?;
    }
    let root = state.repo();
    blocking(
        move || {
            let first = crate::repo::git_act(&repo, &req.action, &req.path, req.hunk.as_deref());
            match first {
                // Staging and unstaging only. `discard` and `discard-hunk` throw work away, and
                // looking somewhere else for a file to throw away is not a helpful second guess —
                // it is a different tree than the one the person is looking at.
                Err(e)
                    if e.contains("no such file")
                        && root != repo
                        && matches!(req.action.as_str(), "stage" | "unstage") =>
                {
                    crate::repo::git_act(&root, &req.action, &req.path, req.hunk.as_deref())
                }
                other => other,
            }
        },
        Err("timed out".into()),
    )
    .await
    .map(|()| Json(true))
    .map_err(|e| {
        let status = if e == crate::repo::HUNK_CHANGED {
            axum::http::StatusCode::CONFLICT
        } else {
            axum::http::StatusCode::BAD_REQUEST
        };
        (status, e)
    })
}

#[derive(serde::Deserialize)]
struct GitIgnoreBody {
    path: String,
}

async fn api_git_ignore(
    Checkout(repo): Checkout,
    Json(b): Json<GitIgnoreBody>,
) -> Result<Json<bool>, (axum::http::StatusCode, String)> {
    blocking(
        move || crate::repo::git_ignore_path(&repo, &b.path),
        Err("timed out".into()),
    )
    .await
    .map(|()| Json(true))
    .map_err(|e| (axum::http::StatusCode::BAD_REQUEST, e))
}

#[derive(serde::Deserialize)]
struct IgnoreBody {
    id: String,
    ignored: bool,
    #[serde(default)]
    why: String,
}

async fn api_ignore(
    State(state): State<Arc<AppState>>,
    Json(b): Json<IgnoreBody>,
) -> Result<Json<bool>, (axum::http::StatusCode, String)> {
    // A small file, but a read-modify-write of one all the same, and the rule is the rule: no
    // filesystem on the executor. The next one to be added here will be small too.
    let repo = state.repo();
    blocking(
        move || crate::ignored::set(&repo, &b.id, b.ignored, &b.why),
        Err("could not record that".to_string()),
    )
    .await
    .map(|()| Json(true))
    .map_err(|e| (axum::http::StatusCode::INTERNAL_SERVER_ERROR, e))
}

/// The session list alone, for the History panel to poll while it is open.
///
/// `/api/state` carries it too, but that one runs a full scan of the repository, which is
/// seconds on a large one — too much to pay every few seconds for a list of titles. This is the
/// one `stat` per transcript the summary cache already makes cheap, and it is what keeps
/// "● running" honest: `live` is a fact about the transcript's mtime, so a panel that never asks
/// again shows a session running for as long as it stays open.
async fn api_sessions(State(state): State<Arc<AppState>>) -> Json<Vec<keel_workspace::Session>> {
    if !state.project_open() {
        return Json(Vec::new());
    }
    let repo = state.repo();
    let sessions = blocking(
        move || {
            let home = keel_workspace::claude_home().unwrap_or_else(|| "/nonexistent".into());
            crate::names::discover(&repo, &home)
        },
        Vec::new(),
    )
    .await;
    Json(sessions)
}

async fn api_state(State(state): State<Arc<AppState>>) -> Json<StateResponse> {
    let repo = state.repo();
    let prefs = crate::prefs::Prefs::load();

    // Nothing open means nothing to scan or inventory. Skipping both is not only faster — running
    // them would report on an empty scratch directory as though it were the user's work.
    if !state.project_open() {
        return Json(StateResponse {
            repo: String::new(),
            project_open: false,
            onboarded: prefs.onboarded,
            scan: keel_scanner::Report::new(Vec::new()),
            workspace: keel_workspace::Workspace::default(),
            policy: crate::policy::Policy::default(),
        });
    }

    // Re-read on every request. The developer is editing this repository in another window, and a
    // cached view of a tree that has moved on is worse than a slightly slower one.
    //
    // Off the executor, because it is a full scan and a walk of every Claude Code session in the
    // project — seconds on a large repository, during which nothing else Keel serves could answer.
    // The two side by side: the scan alone is half a second, and it ran before the workspace
    // read began, on every turn end.
    let scanning = repo.clone();
    let scan = blocking(
        move || {
            let report = keel_scanner::RepoContext::load(&scanning)
                .map(|ctx| keel_scanner::scan(&ctx))
                .unwrap_or_else(|_| keel_scanner::Report::new(Vec::new()));
            // What the team set aside leaves the panel; the score and `keel scan` are untouched.
            crate::ignored::apply(&scanning, report)
        },
        keel_scanner::Report::new(Vec::new()),
    );

    let discovering = repo.clone();
    let workspace = blocking(
        move || match keel_workspace::claude_home() {
            Some(home) => keel_workspace::Workspace::discover(&discovering, &home),
            None => keel_workspace::Workspace::discover(&discovering, "/nonexistent".into()),
        },
        keel_workspace::Workspace::default(),
    );
    let (scan, mut workspace) = tokio::join!(scan, workspace);
    // Resolve the same native names and pending intents as History polling and SSE.
    let naming_repo = repo.clone();
    workspace.sessions = blocking(
        move || {
            let home = keel_workspace::claude_home().unwrap_or_else(|| "/nonexistent".into());
            crate::names::discover(&naming_repo, &home)
        },
        Vec::new(),
    )
    .await;

    Json(StateResponse {
        repo: repo.to_string(),
        project_open: true,
        onboarded: prefs.onboarded,
        scan,
        workspace,
        policy: crate::policy::Policy::load(&repo),
    })
}

#[cfg(test)]
mod tests {
    /// Every route handler here keeps its blocking work off the executor.
    ///
    /// This is the rule with the worst failure mode of any in the file, because breaking it fails
    /// no other test: axum's executor has a small worker pool, so one handler that shells out to
    /// git or reads a transcript on it delays *every other request the window has in flight* —
    /// the approval poll and the chat stream included. What that looks like is a window that is
    /// intermittently slow for reasons nobody can reproduce, which is the exact complaint this
    /// codebase is trying to stop hearing.
    ///
    /// Read off the source rather than the behaviour, because there is no way to observe "did not
    /// occupy a worker" from a test. A handler that genuinely touches nothing outside memory can
    /// say so with `// no-blocking:` and a reason.
    #[test]
    fn every_handler_keeps_blocking_work_off_the_executor() {
        // Every module, read from disk, not a list: the rule with the worst failure mode in the
        // daemon was kept for `serve.rs` alone, and `dev::status` walked a checkout's
        // `package.json`s on the executor for its whole life; a hand-kept list later missed
        // thirteen modules, `project::create` among them.
        // Recursive: the subfolders (`pr/`, `browser/`, `runtime/` …) hold handlers too.
        fn collect(dir: &std::path::Path, root: &std::path::Path, out: &mut Vec<(String, String)>) {
            let mut entries: Vec<_> = std::fs::read_dir(dir)
                .unwrap()
                .filter_map(|e| e.ok().map(|e| e.path()))
                .collect();
            entries.sort();
            for p in entries {
                if p.is_dir() {
                    collect(&p, root, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    let name = p.strip_prefix(root).unwrap().to_string_lossy().into_owned();
                    out.push((name, std::fs::read_to_string(&p).unwrap()));
                }
            }
        }
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut sources = Vec::new();
        collect(&dir, &dir, &mut sources);
        sources.sort();
        assert!(
            sources.iter().any(|(f, _)| f == "serve.rs"),
            "read the wrong folder"
        );
        let mut offenders = Vec::new();
        for (file, source) in &sources {
            let (file, source) = (file.as_str(), source.as_str());
            // The test module, not the first `#[cfg(test)]`: a test-only method in the middle of
            // `serve.rs` once cut the check off there, and nothing after line 460 was read.
            // `cfg(all(test, unix))` too: a test module that only runs where its stubs do is
            // still a test module.
            let cut = ["\n#[cfg(test)]\nmod ", "\n#[cfg(all(test, unix))]\nmod "]
                .iter()
                .filter_map(|m| source.find(m))
                .min()
                .unwrap_or(source.len());
            let body = &source[..cut];
            for part in body.split("async fn ").skip(1) {
                let name = part
                    .split(['(', '<', ' '])
                    .next()
                    .unwrap_or_default()
                    .to_string();
                // A handler is a function axum routes to: `api_*` here, and every `pub async fn`
                // in the modules that register their own. The private helpers between them are
                // the handlers' own business.
                // A method (`&self`, `&mut self`) is never routed: the browser's client types
                // have `pub async fn` methods that were read as handlers. Excluded by signature.
                let signature = part.split('{').next().unwrap_or_default();
                let handler = name.starts_with("api_")
                    || (source.contains(&format!("pub async fn {name}"))
                        && !signature.contains("self"));
                if !handler {
                    continue;
                }
                // Its own body only: up to the next `fn` at column zero, so a well-behaved
                // handler cannot vouch for the one after it.
                let own = part.split("\n}\n").next().unwrap_or(part);
                // `tokio::spawn(` used to count here, and it is not off the executor: a spawned
                // task runs on the same pool. `pr::create` ran three gits inline before its
                // spawn and passed for that reason. A handler that spawns says why it is safe.
                if own.contains("blocking(")
                    || own.contains("spawn_blocking(")
                    || own.contains("off_thread(")
                    || own.contains("// no-blocking:")
                {
                    continue;
                }
                offenders.push(format!("{file}::{name}"));
            }
        }
        assert!(
            offenders.is_empty(),
            "these handlers do their work on the executor: {offenders:?}. \
             Wrap it in `blocking(…)`, or say `// no-blocking: <reason>` if it truly only \
             touches memory."
        );
    }

    use super::*;
    use crate::signals::Leads;

    fn temporary_checkout() -> (tempfile::TempDir, Utf8PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let checkout = Utf8Path::from_path(dir.path()).unwrap().to_owned();
        (dir, checkout)
    }

    #[tokio::test]
    async fn pulling_refuses_a_checkout_held_by_an_agent() {
        let state = Arc::new(AppState::empty());
        let (_dir, checkout) = temporary_checkout();
        let token = state.claim("active-agent", &checkout, true).unwrap();
        let result = api_git_remote(
            State(state.clone()),
            Checkout(checkout.clone()),
            Json(RemoteBody {
                action: "pull".into(),
                url: None,
            }),
        )
        .await;
        assert_eq!(result.unwrap_err().0, axum::http::StatusCode::CONFLICT);
        assert_eq!(state.writer_of(&checkout).as_deref(), Some("active-agent"));
        state.release("active-agent", token);
    }

    /// A child in its own process group, so `interrupt` has something a signal can reach.
    fn spawn_sleeper() -> std::process::Child {
        let mut command = std::process::Command::new("sleep");
        command.arg("30");
        command.lead_group();
        command.spawn().expect("could not spawn `sleep`")
    }

    /// The one this file exists for. Non-negotiable #6 said "Stop sends SIGINT" and nothing sent
    /// any signal at all — the daemon noticed a hung-up client only when the *next* output line
    /// arrived, so a quiet turn kept running after Stop. A budget that cannot fail reads as proof,
    /// so this signals a real process and waits for it to actually die.
    #[test]
    fn interrupt_stops_the_process_it_recorded() {
        let state = AppState::empty();
        let (_dir, checkout) = temporary_checkout();
        let mut child = spawn_sleeper();
        let token = state.claim("lane-a", &checkout, true).unwrap();
        state.started("lane-a", token, child.id());

        assert!(state.interrupt("lane-a"), "nothing was signalled");

        let status = child.wait().expect("could not wait for the child");
        assert!(
            !status.success(),
            "`sleep` finished normally — it was not interrupted"
        );
    }

    #[test]
    fn stop_during_preparation_is_acknowledged() {
        let state = AppState::empty();
        let (_dir, path) = temporary_checkout();
        let checkout = path.as_path();
        let token = state.claim("preparing", checkout, true).unwrap();

        assert!(
            state.interrupt("preparing"),
            "Stop was lost because the reserved turn had not spawned its agent yet"
        );
        assert!(state.claim("replacement", checkout, true).is_err());
        state.release("preparing", token);
        assert!(state.claim("replacement", checkout, true).is_ok());
    }

    /// Stop during a chat turn's checks must end them: the gate used to ignore Stop once the child
    /// was reaped, so a Stop pressed while the tests ran did nothing until the tests finished.
    #[tokio::test]
    async fn a_chat_lanes_checks_end_when_stopped() {
        let state = Arc::new(AppState::empty());
        let (_dir, checkout) = temporary_checkout();
        std::fs::write(checkout.join("Makefile"), "check:\n\tsleep 30\n").unwrap();
        let token = state.claim("lane-a", &checkout, true).unwrap();
        state.finished("lane-a", token);

        let stopper = state.clone();
        let stop = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            stopper.stop_settling("lane-a")
        });
        let started = std::time::Instant::now();
        let verdict =
            crate::verify::run_all(&checkout, |_| {}, || state.checks_stopped("lane-a", token))
                .await;

        assert!(stop.await.unwrap(), "Stop found no settling turn");
        assert_eq!(verdict.status, "aborted");
        assert!(started.elapsed() < std::time::Duration::from_secs(20));
        state.release("lane-a", token);
    }

    #[test]
    fn a_stop_before_pid_registration_still_interrupts_the_child() {
        let state = AppState::empty();
        let (_dir, checkout) = temporary_checkout();
        let token = state.claim("preparing", &checkout, true).unwrap();
        assert!(state.interrupt("preparing"));
        assert!(state.cancelled("preparing", token));

        // Stop can land between the last cancellation checkpoint and registering the PID.
        let mut child = spawn_sleeper();
        state.started("preparing", token, child.id());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let exited = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if std::time::Instant::now() >= deadline {
                break None;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        };
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            exited.is_some_and(|status| !status.success()),
            "the newly registered child ignored the Stop recorded during preparation"
        );
    }

    #[test]
    fn finishing_keeps_the_checkout_claim_but_forgets_the_process() {
        let state = AppState::empty();
        let (_dir, path) = temporary_checkout();
        let checkout = path.as_path();
        let token = state.claim("finishing", checkout, true).unwrap();
        state.started("finishing", token, 5678);
        state.finished("finishing", token);

        assert!(state.writer_in(checkout));
        assert!(state.claim("replacement", checkout, true).is_err());
        assert_eq!(state.running.locked().get("finishing").unwrap().pid, None);
        assert!(!state.interrupt("finishing"));

        state.release("finishing", token);
        let replacement = state.claim("finishing", checkout, true).unwrap();
        state.started("finishing", replacement, 6789);
        state.finished("finishing", token);
        assert_eq!(
            state.running.locked().get("finishing").unwrap().pid,
            Some(6789),
            "a late completion must not clear a newer turn's process"
        );
        assert!(!state.cancelled("finishing", replacement));
    }

    /// A question belongs to one conversation, and so does a Stop. Two lanes are two turns, and
    /// stopping one while the other is mid-build would be the same class of bug as the approval
    /// queue that drained every window's questions.
    #[test]
    fn interrupt_leaves_other_conversations_alone() {
        let state = AppState::empty();
        let (_mine_dir, mine_checkout) = temporary_checkout();
        let (_their_dir, their_checkout) = temporary_checkout();
        let mut mine = spawn_sleeper();
        let mut theirs = spawn_sleeper();
        let a = state.claim("mine", &mine_checkout, true).unwrap();
        let b = state.claim("theirs", &their_checkout, true).unwrap();
        state.started("mine", a, mine.id());
        state.started("theirs", b, theirs.id());

        state.interrupt("mine");
        mine.wait()
            .expect("could not wait for the interrupted child");

        assert!(
            theirs
                .try_wait()
                .expect("could not poll the other child")
                .is_none(),
            "the other conversation's turn was stopped too"
        );
        let _ = theirs.kill();
        let _ = theirs.wait();
    }

    /// Pressing Stop on a turn that already finished is not an error, and must not signal whatever
    /// process happens to hold that pid next.
    #[test]
    fn interrupt_with_nothing_running_signals_nothing() {
        let state = AppState::empty();
        assert!(!state.interrupt("lane-a"));

        let (_dir, checkout) = temporary_checkout();
        let mut child = spawn_sleeper();
        let token = state.claim("lane-a", &checkout, true).unwrap();
        state.started("lane-a", token, child.id());
        state.release("lane-a", token);
        assert!(!state.interrupt("lane-a"));
        let _ = child.kill();
        let _ = child.wait();
    }

    /// A turn that ends after the next one has started must not release the new turn's slot, or
    /// the second Stop finds nothing and the agent runs on.
    #[test]
    fn a_late_ending_turn_does_not_forget_the_new_one() {
        let state = AppState::empty();
        let (_dir, path) = temporary_checkout();
        let lane = path.as_path();
        let first = state.claim("lane-a", lane, true).unwrap();
        state.release("lane-a", first);
        let second = state.claim("lane-a", lane, true).unwrap();
        state.started("lane-a", second, 5678);

        state.release("lane-a", first);
        assert_eq!(
            state.running.locked().get("lane-a").and_then(|t| t.pid),
            Some(5678),
            "the finished turn released the running turn's slot"
        );
    }

    /// Two `claude -p` in one lane is two agents on one checkout with one of them invisible to
    /// Stop: `running` held a single pid per lane and the second registration simply overwrote
    /// the first. The guard lived in `SessionModel.start`, which is one window's view.
    #[test]
    fn one_lane_takes_one_turn() {
        let state = AppState::empty();
        let (_dir, path) = temporary_checkout();
        let lane = path.as_path();
        let token = state.claim("lane-a", lane, true).unwrap();
        assert!(
            state.claim("lane-a", lane, true).is_err(),
            "a second turn started in a lane that already had one"
        );

        state.release("lane-a", token);
        assert!(
            state.claim("lane-a", lane, true).is_ok(),
            "the lane never became usable again"
        );
    }

    /// The multi-agent pillar's load-bearing constraint, kept where every window can be seen.
    ///
    /// Both of the things that end a turn are tree-wide — the auto-commit is `git add -A`, a
    /// rewind restores the whole tree — so two lanes writing one checkout means whichever
    /// finishes first commits the other's half-written files under the wrong prompt. Tearing a
    /// lane into its own window is a gesture this app offers, and it puts the two lanes in
    /// different arrays, so the Swift check cannot see the pair it exists to refuse.
    /// Two terminal sessions on one tree: the second is refused the claim and writes anyway,
    /// because a `claude` in a terminal cannot be stopped by a refusal. The first's checkpoint
    /// must see it, or it commits the second's half-written files under its own prompt.
    /// Commit and discard while an agent is writing the tree took its half-written files with
    /// them. They wait now, and say who for.
    #[test]
    fn commit_and_discard_wait_for_a_writer() {
        let state = AppState::empty();
        let (_dir, path) = temporary_checkout();
        assert!(not_mid_turn(&state, &path).is_ok());
        state.claim_terminal("s", &path).unwrap();
        let (code, why) = not_mid_turn(&state, &path).unwrap_err();
        assert_eq!(code, axum::http::StatusCode::CONFLICT);
        assert!(why.contains("agent in a terminal"), "{why}");
    }

    #[test]
    fn a_refused_terminal_writer_stops_the_holders_commit() {
        let state = AppState::empty();
        let (_dir, path) = temporary_checkout();
        let tree = path.as_path();
        state
            .claim_terminal("a", tree)
            .expect("the first takes the tree");
        assert!(state.claim_terminal("b", tree).is_err());
        assert!(
            !state.writer_in_other(tree, "a"),
            "nobody else is writing yet"
        );
        state.contend("b", tree);
        assert!(
            state.writer_in_other(tree, "a"),
            "a's commit cannot see b writing"
        );
        state.uncontend("b");
        assert!(!state.writer_in_other(tree, "a"));
        // A session that went idle without its follower closing the turn stops contending.
        state.contend("b", tree);
        state.release_terminal_except(&std::collections::HashSet::from(["a"]));
        assert!(
            !state.writer_in_other(tree, "a"),
            "contention outlived the session's turn"
        );
    }

    /// A lane can ask who else writes its tree: a terminal session is named as one, and the
    /// lane's own turn is never the answer.
    #[test]
    fn a_lane_can_see_who_else_writes_its_tree() {
        let state = AppState::empty();
        let (_dir, path) = temporary_checkout();
        let repo = path.as_path();
        assert_eq!(state.writer_on(repo, "chat"), None);
        let held = state.claim("term:abc", repo, true).unwrap();
        assert_eq!(state.writer_on(repo, "chat"), Some("terminal"));
        state.release("term:abc", held);
        let mine = state.claim("chat", repo, true).unwrap();
        assert_eq!(state.writer_on(repo, "chat"), None);
        assert_eq!(state.writer_on(repo, "other"), Some("lane"));
        state.release("chat", mine);
    }

    #[test]
    fn one_working_tree_takes_one_writer() {
        let state = AppState::empty();
        let (_dir, path) = temporary_checkout();
        let shared = path.as_path();
        let isolated = shared.join(".keel/worktrees/x");
        std::fs::create_dir_all(&isolated).unwrap();
        let held = state.claim("window-one", shared, true).unwrap();

        assert!(
            state.claim("window-two", shared, true).is_err(),
            "two lanes are writing one working tree"
        );
        // A lane for reading and planning beside one that is editing is what a shared lane is
        // for, and it writes nothing.
        assert!(
            state.claim("reader", shared, false).is_ok(),
            "a plan turn was refused beside a writing one"
        );
        // Its own checkout is the whole point of a lane having one.
        assert!(
            state.claim("isolated", &isolated, true).is_ok(),
            "a lane with its own checkout was refused"
        );
        assert!(
            state.writer_in(shared),
            "the auto-commit cannot see the writer"
        );

        state.release("window-one", held);
        assert!(!state.writer_in(shared));
        assert!(
            state.claim("window-two", shared, true).is_ok(),
            "the tree was never handed back"
        );
    }

    #[test]
    fn independent_daemons_cannot_claim_the_same_checkout_for_writing() {
        let dir = tempfile::tempdir().unwrap();
        let checkout = Utf8Path::from_path(dir.path()).unwrap();
        let first = AppState::new(checkout.to_owned());
        let second = AppState::new(checkout.to_owned());
        let token = first.claim("first-window", checkout, true).unwrap();

        assert!(
            second.claim("detached-window", checkout, true).is_err(),
            "a separate daemon acquired a checkout that another daemon is writing"
        );
        assert!(second.claim("planning", checkout, false).is_ok());
        first.finished("first-window", token);
        assert!(second.claim("detached-window", checkout, true).is_err());
        first.release("first-window", token);
        assert!(second.claim("detached-window", checkout, true).is_ok());
    }

    #[test]
    fn a_branch_reservation_excludes_readers_and_writers_across_daemons_then_releases() {
        let dir = tempfile::tempdir().unwrap();
        let root = Utf8Path::from_path(dir.path()).unwrap();
        let first = AppState::new(root.to_owned());
        let second = AppState::new(root.to_owned());
        let reader = first.claim("reader", root, false).unwrap();
        assert!(second.reserve_checkout("switch", root).is_err());
        first.release("reader", reader);
        let exclusive = second.reserve_checkout("switch", root).unwrap();
        assert!(first.claim("reader", root, false).is_err());
        assert!(first.claim("writer", root, true).is_err());
        second.release("switch", exclusive);
        assert!(first.claim("reader", root, false).is_ok());
        assert!(first.claim("writer", root, true).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn checkout_aliases_share_a_lock_but_linked_worktrees_are_independent() {
        let (_dir, folder) = temporary_checkout();
        let project = folder.join("project");
        let nested = project.join("src");
        let isolated = project.join(".keel/worktrees/feature");
        std::fs::create_dir_all(project.join(".git")).unwrap();
        std::fs::create_dir(&nested).unwrap();
        std::fs::create_dir_all(&isolated).unwrap();
        std::fs::write(isolated.join(".git"), "gitdir: unused-test-fixture\n").unwrap();
        let alias = folder.join("project-alias");
        std::os::unix::fs::symlink(&project, &alias).unwrap();

        let first = AppState::new(project.clone());
        let second = AppState::new(project.clone());
        first.claim("root", &project, true).unwrap();
        for (n, checkout) in [&nested, &folder, &alias].into_iter().enumerate() {
            assert!(
                second.claim("second", checkout, true).is_err(),
                "{checkout} bypassed the root checkout's writer lock"
            );
            assert!(second.claim(&format!("plan-{n}"), checkout, false).is_ok());
            assert!(first.writer_in_other(checkout, "another-session"));
        }
        assert!(second.claim("isolated", &isolated, true).is_ok());
    }

    #[test]
    fn writer_claim_child_process() {
        use std::io::Write;
        let Some(checkout) = std::env::var_os("KEEL_TEST_CLAIM_CHECKOUT") else {
            return;
        };
        let checkout = Utf8PathBuf::from_path_buf(checkout.into()).unwrap();
        let state = AppState::new(checkout.clone());
        state.claim("child", &checkout, true).unwrap();
        println!("keel-writer-claimed");
        std::io::stdout().flush().unwrap();
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).unwrap();
    }

    #[tokio::test]
    async fn a_writer_lock_excludes_another_process_and_recovers_after_exit() {
        use tokio::io::AsyncBufReadExt;
        let (_dir, checkout) = temporary_checkout();
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "serve::tests::writer_claim_child_process",
                "--nocapture",
            ])
            .env("KEEL_TEST_CLAIM_CHECKOUT", &checkout)
            .env(
                "KEEL_TEST_PERMISSIONS_DIR",
                crate::permissions::permissions_dir().unwrap(),
            )
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
        let ready = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while let Some(line) = lines.next_line().await.unwrap() {
                if line == "keel-writer-claimed" {
                    return true;
                }
            }
            false
        })
        .await;
        assert!(
            matches!(ready, Ok(true)),
            "the helper did not acquire its lock"
        );

        let state = AppState::new(checkout.clone());
        let blocked = state.claim("parent", &checkout, true).is_err();
        let planning = state.claim("planning", &checkout, false).is_ok();
        // Abrupt termination proves recovery does not depend on a Rust destructor running.
        child.kill().await.unwrap();
        child.wait().await.unwrap();
        assert!(blocked, "a different process acquired the held checkout");
        assert!(planning, "a writer blocked a read-only plan");
        assert!(state.claim("parent", &checkout, true).is_ok());
    }

    /// Every way out of the turn task gives the lane back. A lane left claimed can take no
    /// further turn, and nothing on screen says what is holding it.
    #[test]
    fn a_turn_that_ends_any_way_at_all_gives_the_lane_back() {
        let state = Arc::new(AppState::empty());
        let (_dir, path) = temporary_checkout();
        let lane = path.as_path();
        let token = state.claim("lane-a", lane, true).unwrap();
        {
            let _held = Held::new(state.clone(), "lane-a".into(), token);
            assert!(state.claim("lane-a", lane, true).is_err());
        }
        assert!(
            state.claim("lane-a", lane, true).is_ok(),
            "the guard did not release the lane"
        );
    }

    /// A conversation with no transcript on this machine is said, for every agent, and the stream
    /// ends — the window retries on that word. A stream that panicked instead sent nothing at all,
    /// and the lane sat waiting on it forever.
    #[tokio::test]
    async fn a_missing_transcript_is_said_not_hung() {
        let dir = tempfile::tempdir().unwrap();
        let repo = Utf8PathBuf::from_path_buf(dir.path().to_path_buf()).unwrap();
        let state = Arc::new(AppState::new(repo.clone()));
        for agent in [None, Some("codex".to_string())] {
            let query = TailQuery {
                id: "no-such-session".into(),
                cwd: None,
                from: 0,
                ops: Some("1".into()),
                agent: agent.clone(),
                reader: None,
            };
            let response =
                api_session_tail(State(state.clone()), Checkout(repo.clone()), Query(query)).await;
            let body = tokio::time::timeout(
                std::time::Duration::from_secs(10),
                axum::body::to_bytes(response.into_body(), 1 << 20),
            )
            .await
            .expect("the stream ends")
            .unwrap();
            let text = String::from_utf8_lossy(&body);
            assert!(text.contains("event: fatal"), "{agent:?}: {text}");
        }
    }

    /// A phone's stream only watches: it starts no follower and writes no task memory, so a
    /// turn is finished once, by the window that has the lane, and a locked phone ends nothing.
    #[test]
    fn a_reader_tail_drives_no_lifecycle() {
        let query = |reader: Option<&str>| TailQuery {
            id: "s".into(),
            cwd: None,
            from: 0,
            ops: Some("1".into()),
            agent: None,
            reader: reader.map(str::to_owned),
        };
        assert!(query(None).drives(false), "the window's stream follows");
        assert!(
            !query(None).drives(true),
            "a lane's own session is its chat task's"
        );
        assert!(!query(Some("1")).drives(false), "a reader never follows");
    }

    /// A process that went within 5 s of its last write is still ended: "alive" holds until the
    /// end is said, rather than dropping before the quiet is up and never firing.
    #[test]
    fn a_session_that_went_soon_after_writing_is_still_ended() {
        assert!(
            still_alive(true, false, false),
            "gone, not yet quiet: still waiting to say so"
        );
        assert!(!still_alive(true, false, true), "said");
        assert!(still_alive(false, true, true), "back again");
        assert!(!still_alive(false, false, false));
    }

    /// Closed decoders still have independent children; exit clears them without losing totals.
    #[test]
    fn terminal_observations_ignore_stale_parent_work_and_clear_children_on_exit() {
        let observed = keel_workspace::Observation {
            running: true,
            at: Some("2026-10-24T12:00:00.000Z".into()),
            background: [("c".into(), Some("pm".into()))].into(),
            usage: Some(keel_workspace::ReportedUsage {
                input: 100,
                ..Default::default()
            }),
            truncated: false,
        };
        assert!(terminal_observation(observed.clone(), Some("2026-10-24T11:00:00.000Z")).running);
        assert!(!terminal_observation(observed.clone(), Some("2026-10-24T13:00:00.000Z")).running);
        let ended = terminal_observation(observed.clone(), None);
        assert!(!ended.running);
        assert!(ended.background.is_empty());
        assert_eq!(ended.usage, observed.usage);
    }

    /// A resumed Codex terminal is live and idle: the turn its last process died in is over, and
    /// only a turn asked after this terminal took the conversation is running.
    #[test]
    fn a_codex_turn_older_than_its_terminal_is_not_in_flight() {
        let home = Utf8PathBuf::from("/nonexistent");
        let codex = keel_workspace::Follows::Codex;
        let before = crate::turns::now();
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert!(
            !in_flight(codex, &home, "inflight-test", Some(&before)),
            "no terminal"
        );
        let _live = crate::term::Live::hold("inflight-test");
        assert!(
            !in_flight(codex, &home, "inflight-test", Some(&before)),
            "asked before it"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert!(in_flight(
            codex,
            &home,
            "inflight-test",
            Some(&crate::turns::now())
        ));
        assert!(!in_flight(codex, &home, "inflight-test", None));
        // A new terminal: its first turn is asked before its id is found, and is its own.
        let launched = crate::turns::now();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let first = crate::turns::now();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let _found = crate::term::Live::since("inflight-new", launched);
        assert!(in_flight(codex, &home, "inflight-new", Some(&first)));
    }

    /// Following a session is woken by its transcript, not by the 2 s fallback: an append is on
    /// screen at once. Pinned on the real backend, because the backend moved from kqueue to
    /// FSEvents and a watch on a single file is exactly the case that could quietly stop firing.
    #[tokio::test]
    async fn appending_to_a_transcript_wakes_its_follower_at_once() {
        let repo = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let repo =
            Utf8PathBuf::from_path_buf(keel_workspace::real_std(repo.path()).unwrap()).unwrap();
        let home =
            Utf8PathBuf::from_path_buf(keel_workspace::real_std(home.path()).unwrap()).unwrap();
        let project = home
            .join("projects")
            .join(keel_workspace::project_key(&repo));
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(home.join("sessions")).unwrap();
        let file = project.join("s-1.jsonl");
        std::fs::write(&file, "{}\n").unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let t = keel_workspace::Transcript::at(keel_workspace::Follows::Claude, file.clone());
        let _w = watch_session(Some(&t), &home, tx).expect("a watcher");
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        while rx.try_recv().is_ok() {}
        use std::io::Write;
        std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap()
            .write_all(b"{}\n")
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_millis(1_000), rx.recv())
            .await
            .expect("woken well inside the 2 s fallback");
    }
}
