//! Starts and keeps the one `keel gateway`: the process a paired phone reaches.
//!
//! One for the whole app rather than one per project, on a port that stays the same across
//! launches so a phone paired last week still knows where to knock. Like a project's daemon it
//! is tied to this process by its stdin, and that same pipe carries what it needs to know: the
//! app's token first, then the open projects each time they change. Each daemon's token is in
//! that list, so it goes down the pipe nothing else can read and never over a socket.

use std::io::Write;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The gateway's port when it is free. Fixed, because a paired phone stores it.
pub const USUAL_PORT: u16 = 7787;

/// The relay the "4G" reach dials. Compiled in like the telemetry keys (`KEEL_RELAY_URL`, set by
/// `release.yml` for the app and the daemon it ships alike, which dials that one and no other).
/// A build without it has no relay, the gateway is told of none, and the app draws no 4G. A
/// development build may also take it from the environment, to try a relay running locally.
fn relay_url() -> Option<String> {
    let built = option_env!("KEEL_RELAY_URL").map(str::to_string);
    let chosen = if cfg!(debug_assertions) {
        std::env::var("KEEL_RELAY_URL").ok().or(built)
    } else {
        built
    };
    chosen.filter(|url| !url.trim().is_empty())
}

/// A gateway that keeps dying is not restarted forever: this many starts in [`WINDOW`], then it
/// waits for the window to move on.
const STARTS: usize = 3;
const WINDOW: Duration = Duration::from_secs(60);

/// How often [`watch`] looks at whether the gateway is still there.
const LOOK: Duration = Duration::from_secs(5);

struct Running {
    port: u16,
    token: String,
    child: Child,
    /// The write end of the gateway's stdin: the registry goes down it, and dropping it ends
    /// the gateway.
    tie: ChildStdin,
}

#[derive(Default)]
struct State {
    running: Option<Running>,
    /// The open projects as last told, kept so a restarted gateway is told again.
    registry: String,
    starts: Vec<Instant>,
    /// Set while an update installs: the installer replaces the binary the gateway runs.
    held: bool,
}

/// The app's one gateway. Managed state; every method takes the lock for as long as it works.
#[derive(Default)]
pub struct Gateway(Mutex<State>);

/// Whether another start fits in the budget, recording it if so.
fn may_start(starts: &mut Vec<Instant>, now: Instant) -> bool {
    starts.retain(|at| now.duration_since(*at) < WINDOW);
    if starts.len() >= STARTS {
        return false;
    }
    starts.push(now);
    true
}

/// The usual port when nothing holds it on loopback, any free one otherwise.
fn port() -> Result<u16, String> {
    match TcpListener::bind(("127.0.0.1", USUAL_PORT)) {
        Ok(_) => Ok(USUAL_PORT),
        Err(_) => crate::free_port(),
    }
}

fn start(registry: &str, extra: &[String]) -> Result<Running, String> {
    let port = port()?;
    let mut command = Command::new(crate::keel_binary()?);
    command
        .args(["gateway", "--port", &port.to_string()])
        .args(["--usual", &USUAL_PORT.to_string()])
        .args(relay_url().iter().flat_map(|url| ["--relay", url.as_str()]))
        .args(extra)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(if cfg!(debug_assertions) {
            Stdio::inherit()
        } else {
            Stdio::null()
        });
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window flashing up behind the app for a background process.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start the phone gateway: {e}"))?;
    let mut tie = child.stdin.take().ok_or("The gateway has no stdin.")?;
    let token = crate::token()?;
    writeln!(tie, "{token}\n{registry}")
        .and_then(|_| tie.flush())
        .map_err(|e| format!("Could not hand the gateway its token: {e}"))?;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let deadline = Instant::now() + crate::START;
    while TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_err() {
        if !matches!(child.try_wait(), Ok(None)) || Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("The phone gateway did not start.".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(Running {
        port,
        token,
        child,
        tie,
    })
}

impl Gateway {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        // A panic while holding this leaves state that is still correct; carry on with it.
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The running gateway's port and token, starting it if it is not there.
    pub fn ensure(&self, extra: &[String]) -> Result<(u16, String), String> {
        self.started(extra, false)
    }

    /// `ensure`, unless an update is holding the gateway down. Decided under the one lock: read
    /// outside it, a hold landing in between had the watcher start the binary the installer was
    /// about to replace.
    fn started(&self, extra: &[String], unless_held: bool) -> Result<(u16, String), String> {
        let mut state = self.lock();
        if unless_held && state.held {
            return Err("Held for an update.".into());
        }
        if let Some(r) = state.running.as_mut() {
            if matches!(r.child.try_wait(), Ok(None)) {
                return Ok((r.port, r.token.clone()));
            }
            state.running = None;
        }
        if !may_start(&mut state.starts, Instant::now()) {
            return Err("The phone gateway keeps stopping. Try again in a minute.".into());
        }
        let running = start(&state.registry, extra)?;
        let answer = (running.port, running.token.clone());
        state.running = Some(running);
        Ok(answer)
    }

    /// Tell the gateway which projects are open now. Remembered, so one started later is told.
    pub fn register(&self, registry: String) {
        let mut state = self.lock();
        // A project opening means the app is in use again after a held update.
        state.held = false;
        if let Some(r) = state.running.as_mut() {
            // A write that fails is a gateway that is gone; `watch` starts another and tells it.
            let _ = writeln!(r.tie, "{registry}").and_then(|_| r.tie.flush());
        }
        state.registry = registry;
    }

    /// Stop it and keep it stopped, for an update that is about to replace its binary.
    pub fn hold(&self) {
        let mut state = self.lock();
        state.held = true;
        if let Some(mut r) = state.running.take() {
            drop(r.tie);
            let _ = r.child.kill();
            let _ = r.child.wait();
        }
    }

    /// Let it run again: the person asked for it by opening its settings.
    pub fn release(&self) {
        self.lock().held = false;
    }
}

/// Keep the gateway running for the life of the app: a paired phone must be able to reach a
/// turn while nobody is at the computer to notice the gateway went away.
pub fn watch(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        use tauri::Manager;
        loop {
            let gateway = app.state::<Gateway>();
            let extra = app.state::<crate::telemetry::Telemetry>().daemon_args();
            // Nothing to tell anyone here: Settings › Devices says so when it asks.
            let _ = gateway.started(&extra, true);
            std::thread::sleep(LOOK);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A gateway that dies at once is not restarted in a tight loop.
    #[test]
    fn a_gateway_that_keeps_dying_is_given_a_rest() {
        let mut starts = Vec::new();
        let now = Instant::now();
        for _ in 0..STARTS {
            assert!(may_start(&mut starts, now));
        }
        assert!(!may_start(&mut starts, now));
        assert!(!may_start(&mut starts, now + WINDOW / 2));
        // And tried again once the minute has moved on.
        assert!(may_start(&mut starts, now + WINDOW));
    }
}
