// Declares the plugin's commands and where its native code is, for Tauri's mobile build.
const COMMANDS: &[&str] = &["register", "clear"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .build();
}
