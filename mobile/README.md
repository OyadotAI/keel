# Oya Factory for iPhone and Android

The phone app: the phone page (`relay/phone`) made native, so its code ships with the app rather
than being served by the relay, its keys sit in the phone's keychain, it reaches a computer on
Wi-Fi or Tailscale through native code, and it can be told when a lane needs the person.

- `src-tauri/` is the Tauri 2 app (iOS and Android from one project). Its own Cargo workspace,
  like `desktop/src-tauri`.
- The page it shows is `relay/phone`, built into `dist/` by `pnpm build` here.

    pnpm install
    pnpm tauri ios dev       # an iPhone simulator, needs Xcode and an iOS runtime
    pnpm tauri android dev   # needs the Android SDK and NDK
