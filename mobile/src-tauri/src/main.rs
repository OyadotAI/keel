// The desktop entry, used only to run the app on a computer while developing it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    oya_factory_mobile_lib::run()
}
