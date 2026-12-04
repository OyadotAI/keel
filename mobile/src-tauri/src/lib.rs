//! The Oya Factory phone app: a native shell around the phone page.
//!
//! Everything the person sees is the page (`relay/phone`), bundled with the app. What lives here
//! is what a page cannot do for itself on a phone: reach a computer on the local network or the
//! tailnet without a browser's rules in the way, keep keys in the keychain, and receive pushes.

pub mod direct;

/// In a development build, a pairing link given at launch (`--pair <link>`), so a simulator
/// that cannot be tapped from a script can be paired by one. Never in a release build.
#[tauri::command]
fn debug_link() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == "--pair").and_then(|i| args.get(i + 1).cloned())
}

/// In a development build, a lane to open once paired (`--open <lane id>`), for screenshots.
#[tauri::command]
fn debug_open() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == "--open").and_then(|i| args.get(i + 1).cloned())
}

/// In a development build, words to type into the opened lane's field and send (`--say <text>`),
/// so a script can check that a message typed on the phone reaches the computer.
#[tauri::command]
fn debug_say() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == "--say").and_then(|i| args.get(i + 1).cloned())
}

/// In a development build, a line from the page into the system log, for a script to read.
#[tauri::command]
fn debug_log(text: String) {
    if cfg!(debug_assertions) {
        eprintln!("oya-debug: {text}");
    }
}

/// Start the app.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(mobile)]
    let builder = builder
        .plugin(tauri_plugin_barcode_scanner::init())
        .plugin(tauri_plugin_oya::init());
    builder
        .manage(std::sync::Arc::new(direct::Direct::default()))
        .invoke_handler(tauri::generate_handler![
            direct::direct_address,
            direct::direct_request,
            direct::direct_cancel,
            debug_link,
            debug_open,
            debug_say,
            debug_log,
        ])
        .run(tauri::generate_context!())
        .expect("the Oya Factory app");
}
