//! The Oya Factory phone app: a native shell around the phone page.
//!
//! Everything the person sees is the page (`relay/phone`), bundled with the app. What lives here
//! is what a page cannot do for itself on a phone: reach a computer on the local network or the
//! tailnet without a browser's rules in the way, keep keys in the keychain, and receive pushes.

pub mod direct;

/// Start the app.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    builder
        .manage(std::sync::Arc::new(direct::Direct::default()))
        .invoke_handler(tauri::generate_handler![
            direct::direct_address,
            direct::direct_request,
            direct::direct_cancel,
        ])
        .run(tauri::generate_context!())
        .expect("the Oya Factory app");
}
