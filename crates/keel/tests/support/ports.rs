//! Ports for gateways under test, reserved so that nothing else takes them.
//!
//! "Bind to port 0, read the number, let go" hands back a port the system gives to the next
//! thing that asks, and these suites run side by side with themselves: the project's gate, a
//! second checkout's agent and a repeat run can all be in this file at once. A gateway then
//! lost its port between being given it and binding it, or — worse — a test read another
//! run's listener as its own gateway's and failed an assertion about a port it never opened.
//!
//! So a port here is held, not guessed: taken from below the system's ephemeral range (nothing
//! is ever *assigned* one), and locked with a file for the life of this process, which every
//! other run of these tests respects.

use std::fs::File;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU16, Ordering};

const FIRST: u16 = 20_000;
const SPAN: u16 = 20_000;

/// The locks this process holds; released by the system when it exits, however it exits.
static HELD: Mutex<Vec<File>> = Mutex::new(Vec::new());
static NEXT: AtomicU16 = AtomicU16::new(0);

/// A port no other test, in this process or another, has been given.
pub fn free_port() -> u16 {
    let folder = std::env::temp_dir().join("keel-test-ports");
    std::fs::create_dir_all(&folder).expect("a folder for port locks");
    // Start somewhere of this process's own, so runs do not all contend for the same few.
    let start = (std::process::id().wrapping_mul(7919) % u32::from(SPAN)) as u16;
    loop {
        let offset = start.wrapping_add(NEXT.fetch_add(1, Ordering::Relaxed)) % SPAN;
        let port = FIRST + offset;
        let Ok(lock) = File::create(folder.join(format!("{port}.lock"))) else {
            continue;
        };
        if lock.try_lock().is_err() {
            continue;
        }
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_err() {
            continue;
        }
        HELD.lock().unwrap_or_else(|e| e.into_inner()).push(lock);
        if std::env::var_os("KEEL_TEST_PORTS").is_some() {
            eprintln!("PORT {port} pid {}", std::process::id());
        }
        return port;
    }
}
