//! The phone page, served by the gateway to a phone on the same network.
//!
//! A QR code is only useful if the phone's camera can open it, and there is no Oya Factory app
//! on a phone to open a link of its own kind. So on Wi-Fi and Tailscale the code is an ordinary
//! `http://` address on this gateway, and what answers it is the same page the relay serves for
//! 4G (`relay/phone`), built into the app. It is served without a token, because a phone has
//! none until it pairs: it is a fixed set of files, the same for everyone, and holds nothing.
//!
//! The files ship beside the binary. Only the page itself and what sits directly in its
//! `assets` folder can be asked for; a name is never joined to a path it could climb out of.

use crate::serve::in_blocking;
use axum::{
    extract::Path,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use std::path::PathBuf;

/// What a phone may run and reach from this page: its own files, and this gateway.
const POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; \
                      connect-src 'self'; base-uri 'none'; form-action 'none'; \
                      frame-ancestors 'none'";
const MISSING: &str = "The phone page is missing from this copy of Oya Factory. Reinstall it.";
const PAGE: &str = "pair.html";
const ASSETS: &str = "assets";
const YEAR_SECONDS: u32 = 31_536_000;

/// Where the page's files are: beside the binary in a packaged app, the relay's build output
/// in a development build.
fn folder() -> Option<PathBuf> {
    // A test names a folder of its own (development builds only): the suite must not depend on
    // the page having been built, which takes another toolchain.
    if cfg!(debug_assertions)
        && let Some(dir) = std::env::var_os("KEEL_PHONE_PAGE")
    {
        return Some(PathBuf::from(dir));
    }
    let executable = std::env::current_exe().ok()?;
    let dir = executable.parent()?;
    // Beside the binary on Windows, in the bundle's Resources on macOS, and under the package's
    // library folder on Linux (a deb, an rpm and an AppImage all put resources there).
    let mut places = vec![
        dir.join("phone"),
        dir.join("../Resources/phone"),
        dir.join("../lib/Oya Factory/phone"),
        dir.join("../lib/oya-factory/phone"),
    ];
    if cfg!(debug_assertions) {
        places.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../relay/public"));
    }
    places.into_iter().find(|p| p.join(PAGE).is_file())
}

/// A file's type, from the few kinds the page is built from.
fn kind(name: &str) -> &'static str {
    match name.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

/// The kinds of file the page is built from; nothing else is ever asked for.
const KINDS: &[&str] = &[".js", ".css", ".woff2"];

/// A name that is one file and nothing else: no separator, no parent, nothing hidden, and one
/// of the page's own kinds — which also rules out Windows' device names (`CON`, `NUL`, `COM1`),
/// whose read would wait on a device rather than a file.
fn plain(name: &str) -> bool {
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_');
    let kind = KINDS
        .iter()
        .any(|kind| name.ends_with(kind) && name.len() > kind.len());
    !name.starts_with('.') && name.chars().all(allowed) && kind
}

async fn file(path: Option<PathBuf>, cached: bool) -> Response {
    let Some(path) = path else {
        return (StatusCode::NOT_FOUND, MISSING).into_response();
    };
    let name = path.to_string_lossy().into_owned();
    let Ok(bytes) = in_blocking(move || std::fs::read(path)).await else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };
    let cache = if cached {
        format!("public, max-age={YEAR_SECONDS}, immutable")
    } else {
        "no-store".to_string()
    };
    let mut response = bytes.into_response();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind(&name)));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(POLICY),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    if let Ok(value) = HeaderValue::from_str(&cache) {
        headers.insert(header::CACHE_CONTROL, value);
    }
    response
}

/// `GET /pair`: the page. Never cached, so a new build of the app is a new page.
pub async fn pair() -> Response {
    // no-blocking: the file is read off the executor, in `file`.
    file(folder().map(|dir| dir.join(PAGE)), false).await
}

/// `GET /assets/<name>`: one of the page's own files, named by its content.
pub async fn asset(Path(name): Path<String>) -> Response {
    // no-blocking: the file is read off the executor, in `file`.
    if !plain(&name) {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    file(folder().map(|dir| dir.join(ASSETS).join(name)), true).await
}

/// Whether a request is for the page or one of its files: these need no token.
pub fn public(path: &str) -> bool {
    path == "/pair" || path.starts_with("/assets/")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only a bare file name is ever looked for: nothing that could name another folder.
    #[test]
    fn only_a_plain_name_is_a_file() {
        for name in ["app-VEODEXJJ.js", "style-1.css", "dm-sans-latin.woff2"] {
            assert!(plain(name), "{name}");
        }
        for name in [
            "CON",
            "NUL.txt",
            "COM1",
            ".js",
            "pair.html",
            "",
            "..",
            ".env",
            "a/b.js",
            "a\\b.js",
            "..%2Fstate.json",
            "a b",
            "é.js",
        ] {
            assert!(!plain(name), "{name}");
        }
    }

    #[tokio::test]
    async fn a_name_that_is_not_plain_is_not_found_and_reads_nothing() {
        let response = asset(Path("../pair.html".to_string())).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn the_page_and_its_files_need_no_token_and_nothing_else_is_public() {
        assert!(public("/pair") && public("/assets/app.js"));
        for path in [
            "/api/projects",
            "/pairing",
            "/p/x/assets/a",
            "/pair/x",
            "/assetsx",
        ] {
            assert!(!public(path), "{path}");
        }
    }

    #[test]
    fn each_kind_of_file_says_what_it_is() {
        assert!(kind("pair.html").starts_with("text/html"));
        assert!(kind("a.js").starts_with("text/javascript"));
        assert!(kind("a.css").starts_with("text/css"));
        assert_eq!(kind("a.woff2"), "font/woff2");
    }
}
