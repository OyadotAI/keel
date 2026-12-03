//! The phone app's own native piece: notifications.
//!
//! Tauri's iPhone layer does not hand an app its push token, and there is no first-party push
//! plugin, so this asks for permission, registers with Apple, hands the page the token to give
//! the computer (`/api/push`), and tells the page which lane a tapped notification was about.
//! The notification itself is built by the system from what the relay sent (`relay/src/push.ts`).

use tauri::{
    Runtime,
    plugin::{Builder, TauriPlugin},
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_oya);

/// The plugin, as the app installs it.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("oya")
        .setup(|_app, _api| {
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_oya)?;
            Ok(())
        })
        .build()
}
