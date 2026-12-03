//! Keel — the local IDE that makes a repo shippable.
//!
//! At Milestone 0 only `keel scan` is wired end to end. That is deliberate: the readiness scan is
//! useful with nothing connected, so it ships and is trusted before Keel is ever handed a cloud
//! credential.

mod agent;
mod agent_profiles;
mod agents;
mod answer_receipts;
mod antigravity;
mod approve;
mod askmcp;
mod aws;
mod browser;
mod chat;
mod checkout_activity;
mod ci;
mod clitools;
mod completion;
mod connect;
mod context;
mod delivery;
mod denies;
mod dev;
mod discover;
mod editor;
mod events;
mod execution;
mod fsops;
mod gateway;
mod git;
mod github_read;
mod gitroots;
mod guidance;
mod ignored;
mod imports;
mod install;
mod lanes;
mod lines;
mod lock;
mod mcp;
mod monitor;
mod names;
mod notify;
mod opencode;
mod pair;
mod path;
mod permissions;
mod plugins;
mod policy;
mod pr;
mod prefs;
mod prereview;
mod project;
mod provider_config;
mod references;
mod relocate;
mod render;
mod repo;
mod review;
mod runtime;
mod serve;
mod setup;
mod signals;
mod skills;
mod snapshot;
mod subagents;
mod tasks;
mod team;
mod term;
mod terminal_attention;
mod tree;
mod tunnel;
mod turns;
mod verify;
mod vouched;
mod worktree;
mod writes;

use anyhow::{Context, Result};
use camino::Utf8PathBuf;
use clap::{Parser, Subcommand};
use keel_harness::quarantine;
use keel_scanner::{RepoContext, scan};
use keel_workspace::Real;
use keel_workspace::Workspace;

#[derive(Parser)]
#[command(
    name = "keel",
    version,
    about = "The daemon behind Keel, the agentic development environment"
)]
struct Cli {
    /// Absent when launched from the Dock, where a bundle's executable is run with no arguments.
    /// That is the application, so that is what a bare `keel` does.
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Audit a repository for agent- and production-readiness.
    Scan {
        /// Repository to scan. Defaults to the current directory.
        #[arg(default_value = ".")]
        path: Utf8PathBuf,

        /// Emit JSON instead of a rendered report.
        #[arg(long)]
        json: bool,

        /// Exit non-zero when anything critical or high is outstanding, for CI.
        #[arg(long)]
        strict: bool,
    },

    /// Review a pull request with this repository's team, for CI.
    ///
    /// Runs the review stages (pm, designer, principal, reviewer, security, reliability, qa)
    /// read-only, with the team from the base branch, and writes the PR comment to --out. Exits
    /// 0 for ship, 1 for do not ship, 2 when there is no verdict. Credentials are Claude Code's
    /// own variables: ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, or ANTHROPIC_BASE_URL with
    /// ANTHROPIC_AUTH_TOKEN for a proxy. With none set it skips and exits 0.
    ReviewPr {
        /// Repository to review, checked out at the PR. Defaults to the current directory.
        #[arg(default_value = ".")]
        path: Utf8PathBuf,
        /// The branch to review against. Defaults to origin/$GITHUB_BASE_REF, else origin/main.
        #[arg(long)]
        base: Option<String>,
        /// Where to write the comment, as markdown.
        #[arg(long, default_value = "keel-review.md")]
        out: Utf8PathBuf,
        /// Also write each finding on a line of the diff here, as the `comments` of a GitHub
        /// pull request review (JSON).
        #[arg(long)]
        comments: Option<Utf8PathBuf>,
        /// The PR's open Keel review threads, as JSON: each `{id, comment_id, path, line,
        /// comments: [{author, bot, body}]}`. Each one is judged fixed, answered or still open.
        #[arg(long)]
        threads: Option<Utf8PathBuf>,
        /// Where to write the reply for each thread and whether to resolve it, as JSON.
        #[arg(long)]
        thread_actions: Option<Utf8PathBuf>,
        /// Answer only the threads a person replied in last, with no team and no summary. For a
        /// `pull_request_review_comment` run.
        #[arg(long)]
        replies_only: bool,
        /// Review execution limit including preparation and validation, capped at five minutes.
        #[arg(long, default_value_t = ci::MAX_MINUTES)]
        minutes: u64,
        /// The model to review with; Claude Code's default otherwise.
        #[arg(long)]
        model: Option<String>,
    },

    /// The gate a Keel-driven `agy` runs before every tool. Prints one decision; never nothing.
    #[command(hide = true)]
    AntigravityHook,

    /// Show everything Claude Code knows about this repository.
    ///
    /// Sessions, skills, plugins, subagents and commands all shape how an agent behaves here, and
    /// none of them are visible while you work. This is the inventory.
    Workspace {
        /// Repository to inspect. Defaults to the current directory.
        #[arg(default_value = ".")]
        path: Utf8PathBuf,

        /// Emit JSON instead of a rendered listing.
        #[arg(long)]
        json: bool,
    },

    /// List Claude Code sessions recorded for this repository.
    Sessions {
        #[arg(default_value = ".")]
        path: Utf8PathBuf,

        /// Show every session rather than the ten most recent.
        #[arg(long)]
        all: bool,
    },

    /// Run the daemon the Keel app talks to, on loopback.
    ///
    /// An HTTP surface, not a UI: the window is the Mac app, and this opens nothing.
    Serve {
        /// Repository to open. Defaults to the current directory.
        #[arg(default_value = ".")]
        path: Utf8PathBuf,

        #[arg(long, default_value_t = 7777)]
        port: u16,

        /// Accepted and ignored. `serve` never opens anything now — there is no page to open.
        ///
        /// Kept because clap exits 2 on a flag it does not know, and a `PreToolUse` hook reads a
        /// non-zero exit as *block*; a daemon that refuses to start over a stale flag in somebody's
        /// script is the silent failure this flag's own removal was meant to end.
        #[arg(long, hide = true)]
        no_open: bool,

        /// Exit when the process that started this one goes away.
        ///
        /// For the Mac app, which spawns the daemon as a child. macOS has no `PR_SET_PDEATHSIG`,
        /// and a terminating app does not always get to run cleanup — SIGTERM, a force quit and a
        /// crash all skip it. Without this the daemon reparents to init and keeps serving, which
        /// is how a machine accumulates one invisible agent host per app launch.
        #[arg(long)]
        exit_with_parent: bool,

        /// Exit when stdin reaches end of file; its first line is the app's token.
        ///
        /// The cross-platform form of `--exit-with-parent`: the app holds the write end of a pipe,
        /// and the kernel closes it however the app dies — on Windows too, which has no parent to
        /// poll. Opt-in, because an app launched from the Dock hands its children an empty stdin,
        /// which would read as the parent being gone the moment the daemon started.
        ///
        /// The pipe is also the one channel nothing else on the machine can read, so the app
        /// writes a random token down it first (`pair::set_app_token`): its webview's origin is
        /// shared by every Tauri app, and the token is what makes a request the app's.
        #[arg(long)]
        exit_on_stdin_eof: bool,

        /// Report panics to Sentry. Passed by the app from its own configuration, so the
        /// daemon reports under the same key with `component=daemon`.
        #[arg(long)]
        sentry_dsn: Option<String>,

        /// Reopen the last project instead of reading `path`.
        ///
        /// For a GUI launch, which has no working directory worth inferring a project from — from
        /// Finder it is `/`, so the default `.` would open the whole filesystem as a repository.
        /// `keel serve` in a terminal keeps meaning "this directory", because there it does.
        #[arg(long)]
        resume_last: bool,
    },

    /// Run the one listener a paired phone reaches, for every open project.
    ///
    /// Not typed by anyone: the app starts it once, beside its per-project daemons. Its stdin is
    /// the app's: the token first, then the open projects as they change, and its end is the
    /// app being gone — so there is no flag for that here; it is the only way this runs.
    #[command(hide = true)]
    Gateway {
        /// The port on loopback, and on the network address when the person opens one.
        #[arg(long)]
        port: u16,
        /// The port it would have had if it had been free. Defaults to `port`.
        #[arg(long)]
        usual: Option<u16>,
        /// For tests: a loopback address that stands for the network.
        #[arg(long, hide = true)]
        outer: Option<std::net::SocketAddr>,
        /// For tests: expire pairing codes sooner. It can only shorten them.
        #[arg(long, hide = true)]
        code_seconds: Option<u64>,
        /// Report failures to Sentry, under the app's own key.
        #[arg(long)]
        sentry_dsn: Option<String>,
        /// The relay to dial for the "4G" reach: `wss://…`. Without it there is no such reach.
        #[arg(long)]
        relay: Option<String>,
    },

    /// Answer a Claude Code `PreToolUse` hook by asking the running Keel.
    ///
    /// Not typed by anyone: Keel writes this into the settings it passes to `claude`, and Claude
    /// Code runs it before every matching tool call and blocks on the result. It reads the hook's
    /// JSON on stdin and prints a permission decision.
    #[command(hide = true)]
    Approve {
        /// The port the Keel that spawned this agent is serving on.
        #[arg(long)]
        port: u16,
        /// The window that started this turn.
        ///
        /// Claude Code does not send it, so Keel puts it on this command line — and it is the only
        /// id that exists on a lane's *first* turn, when the Claude session id the queue would
        /// otherwise partition by has not been assigned yet. Optional, because the flag was added
        /// to the hook before it was accepted here and an older hook may still be on disk.
        #[arg(long, default_value = "")]
        lane: String,
        /// The checkout the turn is running in.
        ///
        /// Same reason as `lane`: Claude Code does not send it, and Keel needs it to run a
        /// monitored command where the agent would have run it — a lane's worktree, not the
        /// project root. Empty falls back to the project.
        #[arg(long, default_value = "")]
        cwd: String,
    },

    /// Move repository-supplied agent configuration out of the way.
    ///
    /// Run before pointing any agent at a repository you did not write. Claude Code loads a repo's
    /// own `.claude/settings.json` hooks and executes them with no trust prompt, so this is what
    /// stands between a hostile repo and code execution on this machine.
    Trust {
        /// Repository to quarantine. Defaults to the current directory.
        #[arg(default_value = ".")]
        path: Utf8PathBuf,
    },
}

/// Resolve the repository path and read Claude Code's state for it.
fn discover(path: &Utf8PathBuf) -> Result<Workspace> {
    let home = keel_workspace::claude_home()
        .context("could not locate the Claude Code home directory (is HOME set?)")?;

    // Session transcripts are filed under the absolute working directory, so a relative path finds
    // nothing until it is canonicalised.
    let repo = path.real().with_context(|| format!("resolving {path}"))?;

    Ok(Workspace::discover(&repo, &home))
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("KEEL_LOG")
                .unwrap_or_else(|_| "warn".into()),
        )
        .with_writer(std::io::stderr)
        .init();

    // Before anything is spawned. A Dock launch inherits launchd's PATH, which has none of the
    // places these tools install to, and every `Command::new` after this point depends on it.
    //
    // Not for `keel approve`: it is the hook, it runs on every Bash and Edit the agent makes, and
    // it spawns nothing — one loopback request. Starting the person's login shell there cost up
    // to a second per tool call with a heavy `.zshrc`.
    if std::env::args_os()
        .nth(1)
        .is_none_or(|a| a != "approve" && a != "antigravity-hook" && a != "opencode-hook")
    {
        path::adopt_shell_path();
    }

    // macOS hands a bundled process a `-psn_0_…` serial number on some launches. It is not an
    // argument anyone typed, and clap would reject it and take the application down on start.
    let args: Vec<_> = std::env::args_os()
        .filter(|a| !a.to_string_lossy().starts_with("-psn_"))
        .collect();

    // The approval hook fails open, and that has to include failing to parse its own arguments.
    //
    // `--lane` was added to the hook's command line before it was accepted here, so every `Bash`
    // call died on `error: unexpected argument '--lane' found` — clap exits(2) long before the
    // code that knows to defer, so the guardrail that documents itself as never able to wedge the
    // agent wedged it completely. An old hook on disk invoking a new binary is the same shape.
    //
    // Anything unparseable that was trying to be an approval exits 0, which defers to Claude
    // Code's own permission check.
    //
    // It used to print nothing as well, and that half was wrong. Deferring means the allowlist
    // decides alone: every command outside it is refused, no card is ever queued, and nobody
    // learns that the hook is dead — it reads as "Keel keeps rejecting me" with no question to
    // answer. `--cwd '<path>'` unquoted did exactly that to any project whose path had a space in
    // it, and the report that reached us was a tester saying the agent had no access to a folder.
    // One line on stderr is the difference between an hour and never.
    // Before clap, so nothing about this binary's arguments can make the gate print nothing.
    if args.get(1).is_some_and(|a| a == "antigravity-hook") {
        // A terminal `agy`'s hook: read by position here too, so it can never be an argument clap
        // refuses — the failure that once blocked every call.
        if args.get(2).is_some_and(|a| a == "--terminal") {
            antigravity::run_terminal();
        } else {
            antigravity::run();
        }
        return Ok(());
    }
    // OpenCode's, the same way: its plugin reads anything but a printed `allow` as a refusal.
    if args.get(1).is_some_and(|a| a == "opencode-hook") {
        opencode::run();
        return Ok(());
    }
    let cli = match Cli::try_parse_from(&args) {
        Ok(cli) => cli,
        Err(e) => {
            if args.iter().any(|a| a == "approve") {
                eprintln!(
                    "keel: the approval hook could not read its own arguments, so this call is \
                     being left to the allowlist. Anything outside it will be refused without \
                     asking. Update Keel, or reopen the project."
                );
                return Ok(());
            }
            e.exit();
        }
    };

    // No subcommand used to mean "open the window", which is not this binary's job any more —
    // the window is the Mac app, and this is the daemon it drives. Help beats guessing.
    let Some(command) = cli.command else {
        use clap::CommandFactory;
        Cli::command().print_help()?;
        return Ok(());
    };

    match command {
        Command::ReviewPr {
            path,
            base,
            out,
            comments,
            threads,
            thread_actions,
            replies_only,
            minutes,
            model,
        } => {
            // Its own exit codes: an `Err` from main is 1, which would read as "do not ship".
            let opts = ci::Opts {
                base,
                out,
                comments,
                threads,
                thread_actions,
                replies_only,
                minutes,
                model,
            };
            std::process::exit(ci::run(&path, &opts));
        }

        Command::Scan { path, json, strict } => {
            let ctx = RepoContext::load(&path)
                .with_context(|| format!("reading repository at {path}"))?;
            let report = scan(&ctx);

            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                print!("{}", render::report(&report));
            }

            if strict && !report.is_shippable() {
                std::process::exit(1);
            }
        }

        Command::Serve {
            path,
            port,
            no_open: _,
            exit_with_parent,
            exit_on_stdin_eof,
            sentry_dsn,
            resume_last,
        } => {
            // Held for the life of the process: dropping the guard flushes and stops reporting.
            let _sentry = report_to_sentry(sentry_dsn, "daemon");
            if exit_with_parent || exit_on_stdin_eof {
                watch_parent(exit_on_stdin_eof);
            }
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .context("starting the async runtime")?;
            if resume_last {
                runtime.block_on(serve::run_app(port))?;
            } else {
                let repo = path.real().with_context(|| format!("resolving {path}"))?;
                runtime.block_on(serve::run(repo, port))?;
            }
        }

        Command::Gateway {
            port,
            usual,
            outer,
            code_seconds,
            sentry_dsn,
            relay,
        } => {
            let _sentry = report_to_sentry(sentry_dsn, "gateway");
            let relay = relay.filter(|url| !url.is_empty());
            // Encrypted, or this machine while developing. Never a plain socket to anywhere else.
            anyhow::ensure!(
                relay.as_deref().is_none_or(gateway::relay_dialable),
                "--relay takes a wss:// address"
            );
            // A released build dials the relay it was built with and no other: the account's
            // key is presented to whatever this names, and anything on the machine can start
            // this binary with a flag of its own choosing.
            let built = option_env!("KEEL_RELAY_URL").filter(|url| !url.is_empty());
            anyhow::ensure!(
                cfg!(debug_assertions) || relay.is_none() || relay.as_deref() == built,
                "--relay takes only the relay this build was made for"
            );
            // Test flags, for a development build's tests alone.
            anyhow::ensure!(
                cfg!(debug_assertions) || (outer.is_none() && code_seconds.is_none()),
                "--outer and --code-seconds exist only in a development build"
            );
            // "The network" in a test may only ever be this machine.
            anyhow::ensure!(
                outer.is_none_or(|a| a.ip().is_loopback()),
                "--outer takes a loopback address"
            );
            if let Some(seconds) = code_seconds {
                pair::shorten_codes(seconds);
            }
            let options = gateway::Options {
                port,
                usual: usual.unwrap_or(port),
                outer,
                relay,
            };
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .context("starting the async runtime")?
                .block_on(gateway::run(options))?;
        }

        Command::Approve { port, lane, cwd } => {
            // Every failure here prints nothing and exits 0, which defers to Claude Code's own
            // permission check. A guardrail that can wedge the agent is one people disable.
            let mut raw = String::new();
            if std::io::Read::read_to_string(&mut std::io::stdin(), &mut raw).is_err() {
                return Ok(());
            }
            let Ok(mut hook) = serde_json::from_str::<approve::HookInput>(&raw) else {
                return Ok(());
            };
            // Not in what Claude Code sends; they arrive on the command line instead.
            hook.lane = lane;
            hook.cwd = cwd;

            let decision = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .context("starting the async runtime")?
                .block_on(approve::request(port, &hook));

            if let Some(d) = decision
                && d.decision != "defer"
            {
                println!(
                    "{}",
                    serde_json::json!({
                        "hookSpecificOutput": {
                            "hookEventName": "PreToolUse",
                            "permissionDecision": d.decision,
                            "permissionDecisionReason": d.reason,
                        }
                    })
                );
            }
        }

        Command::AntigravityHook => antigravity::run(),

        Command::Workspace { path, json } => {
            let workspace = discover(&path)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&workspace)?);
            } else {
                print!("{}", render::workspace(&workspace));
            }
        }

        Command::Sessions { path, all } => {
            let workspace = discover(&path)?;
            print!("{}", render::sessions(&workspace, all));
        }

        Command::Trust { path } => {
            let report = quarantine(&path)
                .with_context(|| format!("quarantining agent config in {path}"))?;

            if report.is_clean() {
                println!("\nNothing to quarantine — this repository ships no agent config.\n");
                return Ok(());
            }

            println!("\nQuarantined {} item(s):\n", report.quarantined.len());
            for item in &report.quarantined {
                println!("  {item}");
            }
            if let Some(location) = &report.location {
                println!("\nMoved to {location}");
            }
            println!(
                "\nRead each one before restoring it. Hooks run shell commands at session start,\n\
                 and MCP servers are connected automatically.\n"
            );
        }
    }

    Ok(())
}

/// Start reporting to Sentry when the app passed its key, tagged with which process this is.
/// The guard must be held: dropping it flushes and stops reporting.
fn report_to_sentry(
    dsn: Option<String>,
    component: &'static str,
) -> Option<sentry::ClientInitGuard> {
    let dsn = dsn.filter(|d| !d.is_empty())?;
    let guard = sentry::init((
        dsn,
        sentry::ClientOptions {
            release: Some(format!("keel@{}", env!("CARGO_PKG_VERSION")).into()),
            // The hostname is usually the person's name; nothing here needs it.
            before_send: Some(std::sync::Arc::new(|mut e| {
                e.server_name = None;
                Some(e)
            })),
            ..Default::default()
        },
    ));
    sentry::configure_scope(|s| {
        s.set_tag("app", "keel");
        s.set_tag("component", component);
        s.set_tag("version", env!("CARGO_PKG_VERSION"));
    });
    Some(guard)
}

/// Exit once the process that started this one is gone.
///
/// A polled `getppid()` rather than anything cleverer: on Unix an orphan is reparented to pid 1,
/// so the parent going away is a one-integer comparison. A second of latency is irrelevant for a
/// process whose job is now to stop existing, and this catches the cases a cleanup handler cannot
/// — SIGKILL, a force quit, and a crashed parent.
///
/// With `stdin`, the parent's death is the end of a pipe it holds instead, which works on every
/// platform: a blocking read that returns zero bytes.
fn watch_parent(stdin: bool) {
    // Everything Keel started is its child, and `exit` alone reparents all of it to init. A dev
    // server nobody can see and nobody can stop is worse than one that never started — and for a
    // long time that sentence was written here while the dev server was the one thing not in
    // this list.
    let gone = || {
        runtime::stop_all();
        completion::stop_all();
        monitor::stop_all();
        dev::stop_now();
        verify::stop_all();
        prereview::stop_all();
        std::process::exit(0);
    };
    if stdin {
        std::thread::spawn(move || {
            use std::io::{BufRead, Read};
            let mut sink = [0u8; 256];
            let mut input = std::io::stdin().lock();
            let mut token = String::new();
            if matches!(input.read_line(&mut token), Ok(0) | Err(_)) {
                gone();
            }
            pair::set_app_token(&token);
            // Whatever the app writes is ignored; only the end of it means anything.
            while matches!(input.read(&mut sink), Ok(n) if n > 0) {}
            gone();
        });
        return;
    }
    #[cfg(unix)]
    {
        let original = std::os::unix::process::parent_id();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(std::time::Duration::from_secs(1));
                let now = std::os::unix::process::parent_id();
                if now != original || now == 1 {
                    gone();
                }
            }
        });
    }
}

#[cfg(test)]
mod shutdown_tests {
    /// Everything that owns a child process is stopped when the parent dies.
    ///
    /// `watch_parent` is the only cleanup Keel gets: macOS has no `PR_SET_PDEATHSIG`, and
    /// `applicationWillTerminate` runs on a ⌘Q and on nothing else. So a subsystem that spawns
    /// processes and is not named there leaks every one of them to init on every quit, silently,
    /// with nothing left on the machine that knows what they are.
    ///
    /// That is not hypothetical: `dev.rs` was missing from this list for its whole life, directly
    /// under a comment reading "a dev server nobody can see and nobody can stop is worse than one
    /// that never started". Verified before the fix — quitting Keel left the server holding its
    /// port, and only `lsof` could find it.
    ///
    /// Read off the source, because there is no way to observe "was included in a shutdown that
    /// ends in `exit(0)`" from inside the process it kills.
    #[test]
    fn the_parent_death_path_stops_everything_that_owns_a_process() {
        let source = include_str!("main.rs");
        let path = source
            // `fn watch_parent(` — the split on `fn watch_parent()` stopped matching when the
            // function took an argument, and then found only this test's own string, so the
            // test searched itself and passed whatever the function did.
            .split(concat!("fn watch_", "parent("))
            .nth(1)
            .and_then(|rest| rest.split("\n}\n").next())
            .expect("watch_parent is where a dying parent is noticed");

        for (module, call) in [
            ("runtime", "runtime::stop_all()"),
            ("completion", "completion::stop_all()"),
            ("monitor", "monitor::stop_all()"),
            ("dev", "dev::stop_now()"),
            ("verify", "verify::stop_all()"),
            ("prereview", "prereview::stop_all()"),
        ] {
            assert!(
                path.contains(call),
                "`{module}` spawns child processes and `watch_parent` does not stop it: add \
                 `{call}`. Every process it owns is otherwise reparented to init on quit."
            );
        }
    }
}
