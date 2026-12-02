//! Crash reports (Sentry) and usage events (PostHog), behind one switch each.
//!
//! Both live here, in the shell, so a switch in Settings › Privacy silences everything at once:
//! the shell's own panics, the page's errors (sent here through `telemetry_report`), the page's
//! usage events (`telemetry_track`), and the daemons — which get `--sentry-dsn` from `daemon_args`
//! only while crash reports are on. The page carries no SDK, so the launch bundle pays nothing.
//!
//! Keys are build inputs (`KEEL_SENTRY_DSN`, `KEEL_POSTHOG_KEY`, `KEEL_POSTHOG_HOST`), read with
//! `option_env!`: a build without them — every developer's — reports nothing. Never a prompt, a
//! path or a repository name: events are verbs and counts, and every message goes through `redact`.

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::Manager;

const SENTRY_DSN: Option<&str> = option_env!("KEEL_SENTRY_DSN");
const POSTHOG_KEY: Option<&str> = option_env!("KEEL_POSTHOG_KEY");
const POSTHOG_HOST: Option<&str> = option_env!("KEEL_POSTHOG_HOST");
const DEFAULT_POSTHOG_HOST: &str = "https://us.i.posthog.com";
/// A PostHog delivery that takes longer than this is dropped; an event is never worth a wait.
const POSTHOG_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// Longest message or tag value sent anywhere.
const MAX_TEXT: usize = 2000;

fn configured(key: Option<&'static str>) -> Option<&'static str> {
    key.filter(|k| !k.trim().is_empty())
}

/// The two switches and this install's random id, kept in the app's config folder.
#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct Prefs {
    /// On unless turned off, as the Swift app had it; docs/privacy.md says so.
    #[serde(default = "on")]
    crashes: bool,
    #[serde(default = "on")]
    usage: bool,
    /// A random id, not derived from anything about the machine or the person.
    #[serde(default)]
    install: String,
}

fn on() -> bool {
    true
}

/// What Settings › Privacy shows: the switches, and whether this build can report at all.
#[derive(serde::Serialize)]
pub struct Status {
    crashes: bool,
    usage: bool,
    sentry: bool,
    posthog: bool,
}

/// Live state: the prefs file, and the Sentry client while crash reports are on.
pub struct Telemetry {
    file: Option<PathBuf>,
    prefs: Mutex<Prefs>,
    sentry: Mutex<Option<sentry::ClientInitGuard>>,
    http: reqwest::Client,
}

impl Telemetry {
    fn prefs(&self) -> Prefs {
        self.prefs.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Bring Sentry into line with the switch. Dropping the guard flushes and stops it.
    fn apply(&self) {
        let mut guard = self.sentry.lock().unwrap_or_else(|e| e.into_inner());
        match (
            self.prefs().crashes,
            configured(SENTRY_DSN),
            guard.is_some(),
        ) {
            (true, Some(dsn), false) => *guard = Some(start_sentry(dsn)),
            (false, _, true) => *guard = None,
            _ => {}
        }
    }

    fn save(&self) {
        let Some(file) = &self.file else { return };
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string_pretty(&self.prefs()) {
            let _ = std::fs::write(file, json);
        }
    }

    /// The extra `keel serve` arguments: the DSN while crash reports are on, nothing otherwise.
    /// A daemon already running keeps what it started with until its project is reopened.
    pub fn daemon_args(&self) -> Vec<String> {
        match configured(SENTRY_DSN) {
            Some(dsn) if self.prefs().crashes => vec!["--sentry-dsn".into(), dsn.into()],
            _ => vec![],
        }
    }
}

fn start_sentry(dsn: &str) -> sentry::ClientInitGuard {
    let version = env!("CARGO_PKG_VERSION");
    let guard = sentry::init((
        dsn,
        sentry::ClientOptions {
            release: Some(format!("keel@{version}").into()),
            environment: Some(
                if cfg!(debug_assertions) {
                    "development"
                } else {
                    "production"
                }
                .into(),
            ),
            send_default_pii: false,
            traces_sample_rate: 0.0,
            before_send: Some(std::sync::Arc::new(scrub)),
            ..Default::default()
        },
    ));
    sentry::configure_scope(|s| {
        s.set_tag("app", "keel");
        s.set_tag("component", "shell");
        s.set_tag("version", version);
        s.set_tag("os", std::env::consts::OS);
    });
    guard
}

/// The last word before anything leaves: no hostname (it is usually the person's name), and every
/// message and exception value redacted — a panic's message quotes whatever it was handed.
fn scrub(mut event: sentry::protocol::Event<'static>) -> Option<sentry::protocol::Event<'static>> {
    event.server_name = None;
    event.user = None;
    event.message = event.message.map(|m| redact(&m));
    for e in &mut event.exception.values {
        e.value = e.value.as_deref().map(redact);
    }
    for b in &mut event.breadcrumbs.values {
        b.message = b.message.as_deref().map(redact);
    }
    Some(event)
}

/// Read the switches and start Sentry if it is wanted. Called from `setup`, before any page loads.
pub fn start(app: &tauri::App) -> Telemetry {
    let file = app
        .path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("telemetry.json"));
    let mut prefs: Prefs = file
        .as_ref()
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Prefs {
            crashes: true,
            usage: true,
            install: String::new(),
        });
    let fresh = prefs.install.is_empty();
    if fresh {
        let mut bytes = [0u8; 16];
        let _ = getrandom::fill(&mut bytes);
        prefs.install = bytes.iter().map(|b| format!("{b:02x}")).collect();
    }
    let t = Telemetry {
        file,
        prefs: Mutex::new(prefs),
        sentry: Mutex::new(None),
        http: reqwest::Client::builder()
            .timeout(POSTHOG_TIMEOUT)
            .build()
            .unwrap_or_default(),
    };
    if fresh {
        t.save();
    }
    t.apply();
    t
}

/// Strip what identifies a person or their work, keep what identifies the bug: paths, URLs,
/// quoted names, addresses and long ids become `<x>`. Line by line, so a stack keeps its shape;
/// the page's own bundle frames (`tauri://localhost/assets/…`) become `<x>` too, which costs
/// file names and keeps function names.
pub fn redact(text: &str) -> String {
    let mut out = String::new();
    for line in text.lines() {
        // A quoted span is a name however many words it has: `'my secret project'` goes whole.
        let mut quote: Option<char> = None;
        for token in line.split_whitespace() {
            let bare = token.trim_matches(|c: char| ",.()[]{}:;".contains(c));
            if let Some(q) = quote {
                if bare.ends_with(q) {
                    quote = None;
                }
                continue;
            }
            // Curly quotes too: the page's own copy writes names as “MoveGB”, and a straight-
            // quote-only check sent a project's folder name to Sentry.
            let opens = bare.chars().next().and_then(closing_quote);
            if let Some(q) = opens {
                out.push_str("<x> ");
                if bare.chars().count() == 1 || !bare.ends_with(q) {
                    quote = Some(q);
                }
                continue;
            }
            out.push_str(if identifying(bare) { "<x>" } else { token });
            out.push(' ');
        }
        out.push('\n');
    }
    out.trim().chars().take(MAX_TEXT).collect()
}

/// The character that closes a quoted name opened by `c`, if `c` opens one.
fn closing_quote(c: char) -> Option<char> {
    match c {
        '\'' | '"' | '`' => Some(c),
        '\u{201C}' => Some('\u{201D}'),
        '\u{2018}' => Some('\u{2019}'),
        _ => None,
    }
}

/// Whether a word is shaped like a host name: dotted labels ending in letters, as in
/// `www.example.org`. The Browser tab's "did not finish loading" named the site a person's agent
/// was reading. It also takes `index.js` and a minified `e.map`, which is the deny-leaning side
/// of the same trade the bundle's file names already make; a short version (`1.2`) is kept.
fn hostname(bare: &str) -> bool {
    let labels: Vec<&str> = bare.split('.').collect();
    let label =
        |l: &&str| !l.is_empty() && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    labels.len() >= 2
        && labels.iter().all(label)
        && labels
            .last()
            .is_some_and(|l| l.len() >= 2 && l.chars().all(|c| c.is_ascii_alphabetic()))
}

/// Prefixes of credentials common enough to be pasted into an error by accident.
const SECRET_PREFIXES: &[&str] = &[
    "ghp_",
    "gho_",
    "ghs_",
    "github_pat_",
    "sk-",
    "xox",
    "akia",
    "phc_",
    "bearer",
];

/// Whether one word could identify a person, their work or a credential. Deny-leaning: anything
/// path-, address-, assignment- or id-shaped goes, and so does anything long.
fn identifying(bare: &str) -> bool {
    let lower = bare.to_ascii_lowercase();
    let n = bare.chars().count();
    bare.starts_with('~')
        || bare.contains(['/', '\\', '@', '='])
        || SECRET_PREFIXES.iter().any(|p| lower.starts_with(p))
        || hostname(bare)
        || n > 24
        || bare.chars().filter(|c| c.is_ascii_digit()).count() >= 4
        || (n >= 8
            && bare
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == '-' || c == '_'))
}

/// Tag values from the page: short, enum-like strings only, and redacted like everything else.
fn clean_tags(tags: serde_json::Map<String, serde_json::Value>) -> Vec<(String, String)> {
    tags.into_iter()
        .take(20)
        .map(|(k, v)| {
            let v = match v {
                serde_json::Value::String(s) => s,
                other => other.to_string(),
            };
            (
                k.chars().take(40).collect(),
                redact(&v).chars().take(80).collect(),
            )
        })
        .collect()
}

#[tauri::command]
pub fn telemetry_status(t: tauri::State<'_, Telemetry>) -> Status {
    let p = t.prefs();
    Status {
        crashes: p.crashes,
        usage: p.usage,
        sentry: configured(SENTRY_DSN).is_some(),
        posthog: configured(POSTHOG_KEY).is_some(),
    }
}

/// Settings › Privacy. Takes effect at once for the shell and the page; a daemon picks it up the
/// next time its project opens.
#[tauri::command]
pub fn telemetry_set(crashes: bool, usage: bool, t: tauri::State<'_, Telemetry>) -> Status {
    {
        let mut p = t.prefs.lock().unwrap_or_else(|e| e.into_inner());
        p.crashes = crashes;
        p.usage = usage;
    }
    t.save();
    t.apply();
    telemetry_status(t)
}

/// An error or warning from the page: an uncaught exception, a rejected promise, a failure the
/// person was shown. `level` is `error` or `warning`.
#[tauri::command]
pub fn telemetry_report(
    level: String,
    message: String,
    stack: Option<String>,
    tags: Option<serde_json::Map<String, serde_json::Value>>,
    t: tauri::State<'_, Telemetry>,
) {
    if !t.prefs().crashes || configured(SENTRY_DSN).is_none() {
        return;
    }
    let level = if level == "error" {
        sentry::Level::Error
    } else {
        sentry::Level::Warning
    };
    let message = redact(&message);
    let stack = stack.map(|s| redact(&s));
    let tags = clean_tags(tags.unwrap_or_default());
    sentry::with_scope(
        |scope| {
            scope.set_tag("component", "page");
            for (k, v) in &tags {
                scope.set_tag(k, v);
            }
            if let Some(stack) = &stack {
                scope.set_extra("stack", stack.clone().into());
            }
        },
        || sentry::capture_message(&message, level),
    );
}

/// A usage event for PostHog: a verb, with counts and enum-like strings as properties.
#[tauri::command]
pub fn telemetry_track(
    event: String,
    props: Option<serde_json::Map<String, serde_json::Value>>,
    t: tauri::State<'_, Telemetry>,
) {
    let prefs = t.prefs();
    let Some(key) = configured(POSTHOG_KEY) else {
        return;
    };
    if !prefs.usage {
        return;
    }
    let host = configured(POSTHOG_HOST)
        .unwrap_or(DEFAULT_POSTHOG_HOST)
        .trim_end_matches('/');
    let mut properties: serde_json::Map<String, serde_json::Value> =
        clean_tags(props.unwrap_or_default())
            .into_iter()
            .map(|(k, v)| (k, v.into()))
            .collect();
    for (k, v) in [
        ("app", "keel"),
        ("version", env!("CARGO_PKG_VERSION")),
        ("os", std::env::consts::OS),
        ("arch", std::env::consts::ARCH),
    ] {
        properties.insert(k.into(), v.into());
    }
    // No person profile: an install id is all this is.
    properties.insert("$process_person_profile".into(), false.into());
    let body = serde_json::json!({
        "api_key": key,
        "event": event.chars().take(60).collect::<String>(),
        "distinct_id": prefs.install,
        "properties": properties,
    });
    let request = t.http.post(format!("{host}/i/v0/e/")).json(&body);
    // Fire and forget, off the window's thread; a failed event is not worth a retry.
    tauri::async_runtime::spawn(async move {
        let _ = request.send().await;
    });
}

#[cfg(test)]
mod tests {
    use super::redact;

    #[test]
    fn redaction_keeps_the_sentence_and_drops_what_identifies() {
        let out = redact(
            "fatal: a branch named 'keel/add-billing' already exists at /Users/mk/Dev/app (see https://x.y/z) mk@getoya.ai 3f9a2c1d0e",
        );
        assert!(
            out.starts_with("fatal: a branch named <x> already exists at <x>"),
            "{out}"
        );
        for leak in [
            "keel/add-billing",
            "/Users",
            "https",
            "getoya",
            "3f9a2c1d0e",
        ] {
            assert!(!out.contains(leak), "{leak} in {out}");
        }
    }

    #[test]
    fn redaction_takes_quoted_phrases_and_credentials_whole() {
        let out = redact(
            "could not open 'my secret project' with token=abc sk-live1 ghp_x1 at port 51234",
        );
        for leak in ["secret", "project", "abc", "sk-", "ghp_", "51234"] {
            assert!(!out.contains(leak), "{leak} in {out}");
        }
        assert!(out.starts_with("could not open <x> with <x>"), "{out}");
    }

    #[test]
    fn redaction_takes_curly_quoted_names() {
        let out = redact(
            "There is already a \u{201C}MoveGB\u{201D} in the workspace. A turn is running in \u{201C}fix the login\u{201D} \u{2014} stop it; Keel can\u{2019}t write.",
        );
        for leak in ["MoveGB", "fix", "login"] {
            assert!(!out.contains(leak), "{leak} in {out}");
        }
        assert!(out.contains("in the workspace"), "{out}");
        assert!(out.contains("stop it"), "{out}");
        assert!(out.contains("write"), "{out}");
    }

    #[test]
    fn redaction_takes_host_names_and_keeps_short_versions() {
        let out =
            redact("www.agnesmartin.org did not finish loading within 30 s. example.io on 1.2");
        assert_eq!(out, "<x> did not finish loading within 30 s. <x> on 1.2");
    }

    #[test]
    fn redaction_keeps_a_stack_s_lines() {
        let out = redact(
            "TypeError: x is undefined\n  at reduce (tauri://localhost/assets/index-abc.js:1:2)",
        );
        assert_eq!(out.lines().count(), 2, "{out}");
        assert!(
            out.contains("at reduce") && !out.contains("assets"),
            "{out}"
        );
    }
}
