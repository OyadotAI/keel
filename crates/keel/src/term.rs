//! A real terminal.
//!
//! Not a command runner: a PTY running the user's own shell. Anything less fails the moment you
//! need an interactive prompt, a pager, colour, or a long-running process — which is most of what a
//! terminal is for.
//!
//! The socket is bidirectional and byte-oriented. Terminal output is not line-structured, and
//! buffering it into lines would break every progress bar and prompt.

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::{IntoResponse, Response};
use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};

/// The shell to run. Honour the user's own, since their prompt, aliases and PATH live there.
#[cfg(unix)]
fn shell() -> String {
    std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())
}

/// When the lane's agent is not installed, install it in this terminal — where the person watches
/// it happen — and then start it as it would have started. "Could not start it: is it installed?"
/// left them to go and find the installer themselves. Through `install::run`, the one place that
/// knows each agent's installer per OS, so Windows gets the same path. `false` means the install
/// failed and the terminal already says why; the agent is not started.
fn install_first(program: &std::ffi::OsStr, out: &tokio::sync::mpsc::Sender<Out>) -> bool {
    let Some(name) = program.to_str() else {
        return true;
    };
    crate::install::needed(name)
        .into_iter()
        .all(|needed| install_one(needed, out))
}

/// One program from [`install_first`], said in the terminal as it happens.
fn install_one(name: &str, out: &tokio::sync::mpsc::Sender<Out>) -> bool {
    let Some(installer) = crate::install::missing(name) else {
        return true;
    };
    let say = |text: &str| {
        let _ = out.blocking_send(Out::Bytes(format!("{text}\r\n").into_bytes()));
    };
    say(&format!(
        "{} is not installed on this machine, so Keel is installing it with its own installer.\r\n",
        installer.who
    ));
    match crate::install::run(name, say, || out.is_closed()) {
        Ok(()) => true,
        Err(why) => {
            say(&format!(
                "\r\nCouldn't install {}: {why}. Close this tab and open the lane again to retry.",
                installer.who
            ));
            false
        }
    }
}

/// `%COMSPEC%`, the shell Windows itself says is the command shell.
#[cfg(windows)]
fn shell() -> String {
    std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into())
}

#[derive(serde::Deserialize)]
pub struct TermQuery {
    /// `claude`, `codex` or `antigravity` to run the agent itself; absent for the person's shell.
    agent: Option<String>,
    /// The conversation: one Keel chose for a new session, or one to resume.
    session: Option<String>,
    #[serde(default)]
    resume: bool,
    lane: Option<String>,
    /// The person chose "Take over here": resume even though another process has it open.
    #[serde(default)]
    takeover: bool,
    /// The terminal's colours, `light` or `dark`: Claude Code is started in the matching theme,
    /// because it paints for its own theme and never asks the terminal (Codex and agy do).
    theme: Option<String>,
    /// The size the page measured before connecting. A shell started at another size draws its
    /// first prompt for that screen: started at 24 rows in a 9-row panel, the prompt landed at
    /// the bottom of the panel with empty rows above it on every new tab.
    cols: Option<u16>,
    rows: Option<u16>,
}

/// What a terminal starts at when the page did not say: the classic 80×24.
const DEFAULT_SIZE: (u16, u16) = (80, 24);
/// The smallest and largest grid accepted from a page; anything outside is not a measurement.
const SMALLEST: u16 = 2;
const LARGEST: u16 = 1000;

/// The starting size, from what the page measured where it is plausible.
fn starting_size(cols: Option<u16>, rows: Option<u16>) -> (u16, u16) {
    let fits = |n: u16| (SMALLEST..=LARGEST).contains(&n);
    match (cols, rows) {
        (Some(c), Some(r)) if fits(c) && fits(r) => (c, r),
        _ => DEFAULT_SIZE,
    }
}

/// The close code that says "this conversation is open in another process": the page shows
/// that it is following it there, rather than an agent that exited. Private range (4000–4999).
pub const ELSEWHERE: u16 = 4001;

/// What the PTY runs.
enum Launch {
    Shell,
    Agent {
        agent: String,
        repo: camino::Utf8PathBuf,
        port: u16,
        session: String,
        resume: bool,
        lane: Option<String>,
        theme: Option<String>,
    },
}

/// A session id goes on a command line: a UUID's characters and nothing else, so it can never be
/// read as a flag.
fn plausible_session(id: &str) -> bool {
    // At least one hex digit, and not starting with a dash: `-` alone, or `--x`, is a flag.
    id.len() >= 8
        && id.len() <= 64
        && !id.starts_with('-')
        && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

pub async fn ws(
    ws: WebSocketUpgrade,
    axum::extract::State(state): axum::extract::State<std::sync::Arc<crate::serve::AppState>>,
    crate::serve::Checkout(checkout): crate::serve::Checkout,
    axum::extract::Query(q): axum::extract::Query<TermQuery>,
) -> Response {
    // no-blocking: a WebSocket upgrade; the PTY runs in its own task and threads.
    let size = starting_size(q.cols, q.rows);
    let launch = match (q.agent, q.session) {
        (Some(agent), Some(session)) if plausible_session(&session) => Launch::Agent {
            agent,
            repo: state.repo(),
            port: state.port(),
            session,
            resume: q.resume,
            lane: q.lane.filter(|l| !l.is_empty()),
            theme: q.theme,
        },
        (Some(_), _) => {
            return (
                axum::http::StatusCode::BAD_REQUEST,
                "an agent terminal needs a session id",
            )
                .into_response();
        }
        _ => Launch::Shell,
    };
    // A conversation another `claude` has open is two processes appending to one transcript,
    // whether this one resumes it or names it as new. Every way a lane starts passes here —
    // opened from History, restored at launch, started again — so this is where it is refused,
    // not in whichever of them remembered to ask.
    let elsewhere = match &launch {
        Launch::Agent { agent, session, .. } if agent == "claude" && !q.takeover => {
            Some(session.clone())
        }
        _ => None,
    };
    let lane = match &launch {
        Launch::Agent { lane, .. } => lane.clone(),
        Launch::Shell => None,
    };
    // The desktop app offers `keel` beside its token (`pair::app_token`); a browser closes a
    // socket whose server picked none of the protocols it offered.
    ws.protocols(["keel"])
        .on_upgrade(move |mut socket| async move {
            if let Some(id) = elsewhere {
                let open = tokio::task::spawn_blocking(move || {
                    keel_workspace::claude_home()
                        .is_some_and(|home| keel_workspace::status(&home, &id).is_some())
                })
                .await
                .unwrap_or(false);
                if open {
                    let _ = socket
                        .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                            code: ELSEWHERE,
                            reason: "open in another process".into(),
                        })))
                        .await;
                    return;
                }
            }
            session(socket, checkout.to_string(), launch, size, lane).await
        })
}

/// What the browser can ask the pty to do.
enum Cmd {
    Input(Vec<u8>),
    Resize(u16, u16),
}

/// The terminals a lane's agent runs in, by lane, so a paired phone can type into one: the
/// same PTY the window draws, so what the phone sends is what the person would have typed.
/// Each entry carries the id of the socket that put it there, so a socket that closes after
/// a newer one took the lane removes nothing of the newer one's.
type Typists = std::collections::HashMap<String, (u64, std::sync::mpsc::Sender<Cmd>)>;

fn typists() -> &'static std::sync::Mutex<Typists> {
    static TYPISTS: std::sync::OnceLock<std::sync::Mutex<Typists>> = std::sync::OnceLock::new();
    TYPISTS.get_or_init(Default::default)
}

/// One terminal's place in [`typists`], for as long as its socket is open.
struct Typist(String, u64);

impl Typist {
    fn hold(lane: String, input: std::sync::mpsc::Sender<Cmd>) -> Self {
        use crate::lock::Locked;
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        typists().locked().insert(lane.clone(), (id, input));
        Typist(lane, id)
    }
}

impl Drop for Typist {
    fn drop(&mut self) {
        use crate::lock::Locked;
        let mut typists = typists().locked();
        if typists.get(&self.0).is_some_and(|(id, _)| *id == self.1) {
            typists.remove(&self.0);
        }
    }
}

/// The most a message typed from a phone may be: a prompt, not a file.
const MAX_TYPED: usize = 64 * 1024;
/// Between the words and the Enter. A TUI that reads both in one chunk can take the Enter as
/// part of the paste (a newline in the box) rather than as "send".
const SUBMIT_GAP: std::time::Duration = std::time::Duration::from_millis(80);

#[derive(serde::Deserialize)]
pub struct Typed {
    lane: String,
    text: String,
}

/// The bytes a message is typed as. Several lines go as one bracketed paste, which every agent's
/// TUI reads as text in the box: typed raw, each newline would be an Enter and send a fragment.
fn keystrokes(text: &str) -> Vec<u8> {
    if text.contains('\n') {
        format!("\x1b[200~{text}\x1b[201~").into_bytes()
    } else {
        text.as_bytes().to_vec()
    }
}

/// `POST /api/term/send`: type `text` into the lane's agent terminal and press Enter.
///
/// What a phone does to talk to a terminal lane. It writes to the PTY the window already runs,
/// rather than starting a turn of its own, so the terminal stays the one place the conversation
/// happens and the window shows the words arriving as if typed. Refused when no terminal is
/// open for the lane, which the phone says rather than sending into nothing.
pub async fn send(axum::Json(typed): axum::Json<Typed>) -> Response {
    // no-blocking: hands bytes to the PTY's own thread over a channel.
    use crate::lock::Locked;
    use axum::http::StatusCode;
    let text = typed.text.trim_end();
    if text.trim().is_empty() || text.len() > MAX_TYPED {
        return (
            StatusCode::BAD_REQUEST,
            "Nothing to send, or too much at once.",
        )
            .into_response();
    }
    let input = typists()
        .locked()
        .get(&typed.lane)
        .map(|(_, tx)| tx.clone());
    let Some(input) = input else {
        return (
            StatusCode::CONFLICT,
            "This lane's terminal isn't open on the computer. Open it there, then send again.",
        )
            .into_response();
    };
    if input.send(Cmd::Input(keystrokes(text))).is_err() {
        return (StatusCode::CONFLICT, "This lane's terminal just closed.").into_response();
    }
    tokio::time::sleep(SUBMIT_GAP).await;
    let _ = input.send(Cmd::Input(b"\r".to_vec()));
    axum::Json(serde_json::json!({ "ok": true })).into_response()
}

/// What the pty sends back.
///
/// Two kinds on one socket, split the same way the browser's own messages are: bytes are output,
/// text is out of band. So a websocket text frame is the tab's title and never terminal output.
enum Out {
    Bytes(Vec<u8>),
    Title(String),
}

/// The program name to show on the tab, from whatever `ps` prints for a pid.
///
/// `comm` is a path on macOS (`/bin/zsh`) and a login shell wears a leading hyphen (`-zsh`), and a
/// tab labelled `/bin/zsh` is a tab labelled nothing.
fn program_name(raw: &str) -> Option<String> {
    let name = raw
        .trim()
        .rsplit('/')
        .next()?
        .trim_start_matches('-')
        .trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// What is running in the foreground of this pty right now — the shell when nothing else is.
fn foreground(pid: i32) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(["-o", "comm=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    program_name(&String::from_utf8_lossy(&out.stdout))
}

async fn session(
    socket: WebSocket,
    cwd: String,
    launch: Launch,
    size: (u16, u16),
    lane: Option<String>,
) {
    use futures_util::{SinkExt, StreamExt};
    let (mut sender, mut receiver) = socket.split();

    let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<Out>(256);
    let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<Cmd>();
    // A lane's agent terminal can be typed into from a second screen while this socket owns it.
    let typist = lane.map(|lane| Typist::hold(lane, cmd_tx.clone()));

    // The pty master is Send but not Sync, so it cannot live in an async task that awaits. One
    // owning thread holds it, reads from it, and applies commands; the async side only moves bytes.
    let spawned = std::thread::spawn(move || pty_thread(&cwd, launch, size, out_tx, cmd_rx));

    let mut pump = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let frame = match msg {
                Out::Bytes(bytes) => Message::Binary(bytes.into()),
                Out::Title(name) => Message::Text(name.into()),
            };
            if sender.send(frame).await.is_err() {
                return;
            }
        }
        // The program ended — or never started — and its output is all sent. Closing the socket
        // is what tells the page so: without it a terminal whose agent had exited sat there
        // taking keystrokes into nothing, with no "exited" and no way to start it again.
        let _ = sender.send(Message::Close(None)).await;
    });

    loop {
        let msg = tokio::select! {
            m = receiver.next() => match m {
                Some(Ok(m)) => m,
                _ => break,
            },
            _ = &mut pump => break,
        };
        let cmd = match msg {
            Message::Binary(b) => Cmd::Input(b.to_vec()),
            Message::Text(t) => {
                // A resize arrives as `\x00cols,rows` — out of band, since everything else the
                // browser sends is keystrokes destined for the shell.
                match t.strip_prefix('\u{0}').and_then(|d| d.split_once(',')) {
                    Some((c, r)) => match (c.parse(), r.parse()) {
                        (Ok(cols), Ok(rows)) => Cmd::Resize(cols, rows),
                        _ => continue,
                    },
                    None => Cmd::Input(t.as_bytes().to_vec()),
                }
            }
            Message::Close(_) => break,
            _ => continue,
        };
        if cmd_tx.send(cmd).is_err() {
            break;
        }
    }

    // Before the channel's own end: the registry holds a second sender, and the PTY thread ends
    // its program only when every sender is gone. Left until the function returned, a closed
    // terminal kept its agent running with nothing on screen that owned it.
    drop(typist);
    drop(cmd_tx);
    pump.abort();
    let _ = spawned.join();
}

/// Conversations a Keel terminal is running right now, for the agents with no pid file of their
/// own. Codex and `agy` write nothing that says a process has a session open, and every one Keel
/// follows lives in a Keel PTY — a terminal ends its whole tree when its socket closes — so this
/// is the whole answer to "is it still running".
/// Each value is how many terminals hold the conversation, and when the first of them took it.
type Running = std::collections::HashMap<String, (usize, String)>;

fn running() -> &'static std::sync::Mutex<Running> {
    static RUNNING: std::sync::OnceLock<std::sync::Mutex<Running>> = std::sync::OnceLock::new();
    RUNNING.get_or_init(Default::default)
}

fn owners() -> &'static std::sync::Mutex<std::collections::HashMap<String, u32>> {
    static OWNERS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, u32>>> =
        std::sync::OnceLock::new();
    OWNERS.get_or_init(Default::default)
}
struct TaskProcess(String, u32);
impl Drop for TaskProcess {
    fn drop(&mut self) {
        use crate::lock::Locked;
        let mut owners = owners().locked();
        if owners.get(&self.0) == Some(&self.1) {
            owners.remove(&self.0);
        }
    }
}
/// Source-stop controls can only reach the process registered by this terminal launch.
pub(crate) fn owned_pid(lane: &str) -> Option<u32> {
    use crate::lock::Locked;
    owners().locked().get(lane).copied()
}

/// How many conversations a Keel terminal is running right now.
pub fn open_count() -> usize {
    use crate::lock::Locked;
    running().locked().len()
}

/// Whether a Keel terminal is running conversation `id`.
pub fn live(id: &str) -> bool {
    use crate::lock::Locked;
    running().locked().contains_key(id)
}

/// When the terminal running conversation `id` took it, as `turns::now` writes a time — so a turn
/// asked before then is one an earlier process died in.
pub fn live_since(id: &str) -> Option<String> {
    use crate::lock::Locked;
    running().locked().get(id).map(|(_, since)| since.clone())
}

/// One terminal's hold on its conversation, given back however the PTY thread ends — an exit, a
/// kill, a panic — because a conversation left marked live reads as a turn that never ends.
pub(crate) struct Live(String);

impl Live {
    pub(crate) fn hold(id: &str) -> Self {
        Self::since(id, crate::turns::now())
    }

    /// A hold dated from when the terminal started, not from when its id was found: the first
    /// turn is asked before the id is on disk, and dated from the finding it read as a turn an
    /// earlier process died in — closed at once, with no files, checks or commit.
    pub(crate) fn since(id: &str, started: String) -> Self {
        use crate::lock::Locked;
        running()
            .locked()
            .entry(id.to_string())
            .or_insert_with(|| (0, started))
            .0 += 1;
        Live(id.to_string())
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        use crate::lock::Locked;
        let mut all = running().locked();
        if let Some((n, _)) = all.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                all.remove(&self.0);
            }
        }
    }
}

/// How often a terminal whose conversation is not yet named looks for it on disk: one folder
/// listing, for as long as the CLI runs or until it is found.
const LOOK_EVERY: std::time::Duration = std::time::Duration::from_secs(2);

/// Own the pty for the life of one session.
fn pty_thread(
    cwd: &str,
    launch: Launch,
    (cols, rows): (u16, u16),
    out: tokio::sync::mpsc::Sender<Out>,
    cmds: std::sync::mpsc::Receiver<Cmd>,
) {
    let pty = NativePtySystem::default();
    let Ok(pair) = pty.openpty(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }) else {
        let _ = out.blocking_send(Out::Bytes(b"could not open a pty\r\n".to_vec()));
        return;
    };

    // Hold task ownership for the terminal lifetime without blocking ordinary idle Git operations.
    let _task_activity = match &launch {
        Launch::Agent {
            repo,
            agent,
            lane: Some(lane),
            session,
            ..
        } => {
            let checkout = camino::Utf8Path::new(cwd);
            match (|| {
                let activity = crate::tasks::hold_ownership(checkout, false)?;
                crate::tasks::register(
                    repo,
                    crate::tasks::Source {
                        lane: lane.clone(),
                        provider: agent.clone(),
                        session: session.clone(),
                        checkout: cwd.to_string(),
                        wt: checkout
                            .strip_prefix(crate::worktree::dir(repo))
                            .ok()
                            .map(|s| s.to_string()),
                    },
                )?;
                crate::guidance::prepare(repo)?;
                Ok::<_, String>(activity)
            })() {
                Ok(activity) => Some(activity),
                Err(error) => {
                    let _ = out.blocking_send(Out::Bytes(format!("{error}\r\n").into_bytes()));
                    return;
                }
            }
        }
        _ => None,
    };
    let task_owner = match &launch {
        Launch::Agent {
            repo,
            lane: Some(lane),
            ..
        } => Some((repo.clone(), lane.clone())),
        _ => None,
    };

    // A Codex or Antigravity terminal names its conversation itself; see `discover`.
    let mut unnamed = match &launch {
        Launch::Agent {
            agent,
            resume: false,
            lane: Some(lane),
            ..
        } if agent != "claude" => Some((
            agent.clone(),
            lane.clone(),
            std::time::SystemTime::now(),
            crate::turns::now(),
        )),
        _ => None,
    };
    // Resumed, the conversation is known from the start; started fresh, once it is found.
    let mut _live = match &launch {
        Launch::Agent { agent, session, .. }
            if agent == "claude" || matches!(&launch, Launch::Agent { resume: true, .. }) =>
        {
            let _ = agent;
            Some(Live::hold(session))
        }
        _ => None,
    };
    let mut looked = std::time::Instant::now();
    let attention = match &launch {
        Launch::Agent {
            agent,
            lane: Some(lane),
            ..
        } if agent == "codex" => Some(crate::terminal_attention::Owner::new(lane)),
        _ => None,
    };
    let mut cmd = match launch {
        Launch::Shell => CommandBuilder::new(shell()),
        Launch::Agent {
            agent,
            repo,
            port,
            session,
            resume,
            lane,
            theme,
        } => {
            // Two agents may share a tree: one reading or planning beside one editing is the
            // point of a shared lane. What must not happen is two *turns* writing it at once,
            // and that is held where it can be seen — a busy terminal session claims
            // `term:<session>` on its tree (non-negotiable 11), so the overlapping turn gets its
            // files noted and nothing committed. Refusing the second terminal outright blocked
            // every second lane in a project behind an idle prompt.
            let checkout = camino::Utf8PathBuf::from(cwd);
            match crate::agent::interactive(
                &agent,
                &repo,
                &checkout,
                port,
                &session,
                resume,
                lane.as_deref(),
            ) {
                Ok((program, mut args)) => {
                    // Only Claude's arguments carry `--settings`; Codex and agy ask the terminal.
                    if let Some(v) = args
                        .iter()
                        .position(|a| a == "--settings")
                        .and_then(|i| args.get_mut(i + 1))
                    {
                        *v = crate::agent::themed(std::mem::take(v), theme.as_deref());
                    }
                    if !install_first(&program, &out) {
                        return;
                    }
                    // Resolved again: on Windows the program is the file it resolves to, which
                    // did not exist before the install.
                    let program = program
                        .to_str()
                        .map(crate::permissions::program)
                        .unwrap_or(program);
                    let mut c = CommandBuilder::new(program);
                    c.args(args);
                    // A question asked through `ask_user` waits for the person, not for 60 s.
                    c.env("MCP_TOOL_TIMEOUT", crate::askmcp::tool_timeout());
                    if agent == "antigravity" {
                        c.env("KEEL_AGY_PORT", port.to_string());
                        c.env("KEEL_AGY_LANE", lane.as_deref().unwrap_or(""));
                        c.env("KEEL_AGY_MODE", "acceptEdits");
                        c.env("KEEL_AGY_TERMINAL", "1");
                    }
                    if agent == "opencode"
                        && !crate::permissions::trusted(&repo)
                        && crate::opencode::project_config(camino::Utf8Path::new(cwd))
                    {
                        let _ = out.blocking_send(Out::Bytes(
                            format!("{}\r\n", crate::opencode::UNTRUSTED_CONFIG).into_bytes(),
                        ));
                        return;
                    }
                    if agent == "opencode" {
                        // Its gate. Without it this terminal would run commands unasked, so one
                        // that cannot have it does not start.
                        match crate::opencode::env(&crate::opencode::Run {
                            port,
                            lane: lane.as_deref(),
                            cwd,
                            mode: "acceptEdits",
                            terminal: true,
                            trusted: crate::permissions::trusted(&repo),
                        }) {
                            Ok(env) => env.into_iter().for_each(|(k, v)| c.env(k, v)),
                            Err(why) => {
                                let _ = out.blocking_send(Out::Bytes(
                                    format!(
                                        "Keel could not write OpenCode's approval gate: {why}\r\n"
                                    )
                                    .into_bytes(),
                                ));
                                return;
                            }
                        }
                    }
                    c
                }
                Err(why) => {
                    let _ = out.blocking_send(Out::Bytes(format!("{why}\r\n").into_bytes()));
                    return;
                }
            }
        }
    };
    cmd.cwd(cwd);
    // Not a child of whatever Claude Code session launched Keel — in the shell either, where the
    // person may well type `claude` themselves.
    for name in crate::agent::INHERITED {
        cmd.env_remove(name);
    }
    // Tell the shell what it is talking to, so colour and line editing behave.
    cmd.env("TERM", "xterm-256color");

    let Ok(mut child) = pair.slave.spawn_command(cmd) else {
        let _ = out.blocking_send(Out::Bytes(
            b"could not start it: is it installed and on PATH?\r\n".to_vec(),
        ));
        return;
    };
    // Taken now: the group outlives its leader, so ending it after an exit needs the number.
    let browser_generation = task_owner
        .as_ref()
        .and_then(|(_, lane)| crate::browser::binding_id(lane));
    let leader = child.process_id();
    let _task_process = task_owner.as_ref().and_then(|(_, lane)| {
        leader.map(|pid| {
            use crate::lock::Locked;
            owners().locked().insert(lane.clone(), pid);
            TaskProcess(lane.clone(), pid)
        })
    });
    drop(pair.slave);

    let Ok(mut reader) = pair.master.try_clone_reader() else {
        return;
    };
    let titles = out.clone();
    let mut writer = pair.master.take_writer().ok();

    // Reading is blocking and must not stall command handling.
    let reading_attention = attention.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut parser = crate::terminal_attention::Parser::default();
        loop {
            match std::io::Read::read(&mut reader, &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Some(owner) = &reading_attention {
                        for change in parser.feed(&buf[..n]) {
                            owner.observe(change);
                        }
                    }
                    if out.blocking_send(Out::Bytes(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
        if let Some(owner) = reading_attention {
            owner.close();
        }
    });

    // Whatever is in the pty's foreground process group is what the person is running, which is
    // the only honest name for the tab: `zsh` at a prompt, `cargo` while it builds. Polled on the
    // command loop's own timeout rather than from a third thread, and `ps` runs only when the
    // group actually changed — an idle terminal spawns nothing.
    // `pid_t` is `i32` everywhere this runs, and a whole dependency to spell that is not worth it.
    let mut showing: Option<i32> = None;
    let announce = |master: &(dyn portable_pty::MasterPty + Send), showing: &mut Option<i32>| {
        // Windows' ConPTY has no foreground group to read; the tab keeps its plain name there.
        #[cfg(unix)]
        let pgid = master.process_group_leader();
        #[cfg(not(unix))]
        let pgid: Option<i32> = {
            let _ = master;
            None
        };
        if pgid == *showing {
            return true;
        }
        *showing = pgid;
        match pgid.and_then(foreground) {
            Some(name) => titles.blocking_send(Out::Title(name)).is_ok(),
            None => true,
        }
    };
    announce(pair.master.as_ref(), &mut showing);

    loop {
        match cmds.recv_timeout(std::time::Duration::from_millis(700)) {
            Ok(Cmd::Input(bytes)) => {
                if let Some(w) = writer.as_mut() {
                    let _ = std::io::Write::write_all(w, &bytes);
                    let _ = std::io::Write::flush(w);
                }
            }
            Ok(Cmd::Resize(cols, rows)) => {
                let _ = pair.master.resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                });
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
        // It exited on its own — `/exit`, ⌃C twice, a crash. Say so, and end the session.
        if let Ok(Some(status)) = child.try_wait() {
            let _ = titles.blocking_send(Out::Bytes(
                format!("\r\n[exited {}]\r\n", status.exit_code()).into_bytes(),
            ));
            break;
        }
        if !announce(pair.master.as_ref(), &mut showing) {
            break;
        }
        if unnamed.is_some() && looked.elapsed() >= LOOK_EVERY {
            looked = std::time::Instant::now();
            if let Some((agent, lane, since, started)) = &unnamed
                && let Some(id) =
                    crate::discover::started(agent, std::path::Path::new(cwd), *since, live, leader)
            {
                _live = Some(Live::since(&id, started.clone()));
                if let Some((repo, owner)) = &task_owner {
                    let _ = crate::tasks::session(repo, owner, &id);
                }
                crate::events::emit(
                    "terminal.session",
                    None,
                    serde_json::json!({ "lane": lane, "session": id }),
                );
                unnamed = None;
            }
        }
    }

    if let Some(owner) = attention {
        owner.close();
    }
    // The agent's whole tree, not its top: `claude` with a `cargo test` under it is the ordinary
    // shape, and killing the leader alone leaves the rest running.
    // Everything under the agent, taken while it is still alive to be walked from: its tool
    // shells lead process groups of their own, and its group alone does not reach them.
    #[cfg(unix)]
    let stragglers = leader.map(crate::signals::descendants).unwrap_or_default();
    if matches!(child.try_wait(), Ok(None)) {
        if let Some(pid) = child.process_id() {
            // Asked first, briefly: an interrupted `claude` flushes its transcript and removes
            // its own pid file. Killed outright it leaves that file saying "busy", and a
            // session that reads as live is refused a resume and holds its tree.
            crate::signals::group(pid, crate::signals::INTERRUPT);
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1500);
            while std::time::Instant::now() < deadline && matches!(child.try_wait(), Ok(None)) {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            crate::signals::end_tree(pid);
        }
        let _ = child.kill();
    }
    // Whatever the agent left in its group, however it ended. An agent that exits on its own —
    // `/exit`, a crash — can leave a `sleep &` or a `cargo test` behind in its process group,
    // reparented to init and running with nothing left that could stop it. The group outlives
    // its leader while anything in it is alive, so it is ended either way.
    if let Some(pid) = leader {
        #[cfg(unix)]
        crate::signals::end_all(pid, &stragglers);
        #[cfg(not(unix))]
        crate::signals::end_tree(pid);
    }
    if let Some((_, lane)) = &task_owner {
        crate::browser::release(lane, browser_generation.as_deref());
    }
    // Reaped, always: a zombie answers `kill(pid, 0)`, so an unreaped agent read as a live
    // session for the rest of the daemon's life. Bounded — it has been sent SIGKILL.
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed(lane: &str, text: &str) -> axum::Json<Typed> {
        axum::Json(Typed {
            lane: lane.into(),
            text: text.into(),
        })
    }

    fn bytes(rx: &std::sync::mpsc::Receiver<Cmd>) -> Vec<Vec<u8>> {
        rx.try_iter()
            .filter_map(|c| match c {
                Cmd::Input(b) => Some(b),
                Cmd::Resize(..) => None,
            })
            .collect()
    }

    /// A phone typing into a lane with no terminal open is told so, not sent into nothing.
    #[tokio::test]
    async fn typing_into_a_lane_with_no_terminal_is_refused() {
        let reply = send(typed("no-terminal-lane", "hello")).await;
        assert_eq!(reply.status(), axum::http::StatusCode::CONFLICT);
    }

    /// The words reach the lane's PTY and then an Enter, as the person would type them; several
    /// lines go as one paste, so a newline is never an Enter that sends half a message.
    #[tokio::test]
    async fn a_typed_message_is_its_words_then_enter() {
        let (tx, rx) = std::sync::mpsc::channel();
        let _held = Typist::hold("typed-lane".into(), tx);
        assert!(
            send(typed("typed-lane", "run the tests"))
                .await
                .status()
                .is_success()
        );
        assert_eq!(bytes(&rx), vec![b"run the tests".to_vec(), b"\r".to_vec()]);
        assert!(
            send(typed("typed-lane", "one\ntwo"))
                .await
                .status()
                .is_success()
        );
        assert_eq!(
            bytes(&rx),
            vec![b"\x1b[200~one\ntwo\x1b[201~".to_vec(), b"\r".to_vec()]
        );
        assert_eq!(
            send(typed("typed-lane", "  ")).await.status(),
            axum::http::StatusCode::BAD_REQUEST
        );
    }

    /// A socket that closes after a newer one took its lane leaves the newer one typeable.
    #[tokio::test]
    async fn an_older_terminal_closing_keeps_the_newer_one() {
        let (old_tx, _old_rx) = std::sync::mpsc::channel();
        let (new_tx, new_rx) = std::sync::mpsc::channel();
        let old = Typist::hold("retaken-lane".into(), old_tx);
        let _new = Typist::hold("retaken-lane".into(), new_tx);
        drop(old);
        assert!(
            send(typed("retaken-lane", "still here"))
                .await
                .status()
                .is_success()
        );
        assert_eq!(bytes(&new_rx).len(), 2);
    }

    /// A shell starts at the size the page measured, so its first prompt is drawn for the panel
    /// it is in; a size that is not a measurement falls back to 80×24.
    #[test]
    fn a_terminal_starts_at_the_size_the_page_measured() {
        assert_eq!(starting_size(Some(120), Some(9)), (120, 9));
        assert_eq!(starting_size(None, None), DEFAULT_SIZE);
        assert_eq!(starting_size(Some(120), None), DEFAULT_SIZE);
        assert_eq!(starting_size(Some(0), Some(9)), DEFAULT_SIZE);
        assert_eq!(starting_size(Some(120), Some(60_000)), DEFAULT_SIZE);
    }

    /// What `ps -o comm=` actually prints, on both platforms and for a login shell.
    /// A conversation is live while any terminal holds it, and not after the last lets go.
    #[test]
    fn a_terminal_is_live_until_its_pty_ends() {
        let (a, b) = (Live::hold("live-test"), Live::hold("live-test"));
        assert!(live("live-test"));
        drop(a);
        assert!(live("live-test"), "the second terminal still has it");
        drop(b);
        assert!(!live("live-test"));
    }

    /// A session id goes on a command line, so nothing that reads as a flag gets there.
    #[test]
    fn a_session_id_cannot_be_a_flag() {
        assert!(plausible_session("6aa9ed86-7016-449f-958b-b65909ed4c3b"));
        assert!(!plausible_session("-"));
        assert!(!plausible_session("--------"));
        assert!(!plausible_session("--resume"));
        assert!(!plausible_session("../../etc"));
    }

    #[test]
    fn a_tab_is_named_after_the_program_not_its_path() {
        assert_eq!(program_name("/bin/zsh\n").as_deref(), Some("zsh"));
        assert_eq!(program_name("-zsh").as_deref(), Some("zsh"));
        assert_eq!(program_name("cargo\n").as_deref(), Some("cargo"));
        assert_eq!(program_name("/usr/bin/vim ").as_deref(), Some("vim"));
        // A dead pid prints nothing, and an empty tab title is worse than the number it replaces.
        assert_eq!(program_name(""), None);
        assert_eq!(program_name("  \n"), None);
    }
}
