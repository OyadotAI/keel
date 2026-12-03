// swift-tools-version:5.5
// The app's own native piece for iPhone: notifications.

import PackageDescription

let package = Package(
  name: "tauri-plugin-oya",
  platforms: [.iOS(.v15)],
  products: [
    .library(name: "tauri-plugin-oya", type: .static, targets: ["tauri-plugin-oya"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(name: "tauri-plugin-oya", dependencies: [.byName(name: "Tauri")], path: "Sources")
  ]
)
