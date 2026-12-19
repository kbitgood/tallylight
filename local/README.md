# Tallylight Local

The macOS relay receives call updates over loopback and uses a signed helper to refresh Zoom tokens through Keychain. All commands below run from the local directory. You need a current stable Rust toolchain, Xcode command line tools, Bun and the Ardia CLI.

## Test without installing

```sh
cargo test --locked
bun test tests
```

## Configure your own Zoom app

Create a user-managed Zoom General App with Public Client OAuth and PKCE. Register the exact redirect `http://127.0.0.1:52936/callback` and grant `user:read:presence_status` and `user:update:presence_status`. Export the public client ID as `TALLYLIGHT_ZOOM_CLIENT_ID` for every build and installation. Never supply a client secret.

Choose a dedicated macOS code signing certificate in your login Keychain. Create `~/Library/Application Support/TallylightLocal` and save the 40-character SHA-1 fingerprint from `security find-identity -p codesigning` in a plain text file called `signing-identity` there. Keep the private key in Keychain. Reusing the same certificate lets macOS identify the signed helper across builds.

## Install

Stop other presence tools first. The installer requires port 52937 to be free or held by an idle Tallylight Local LaunchAgent. It installs a per-user background service and an Ardia userscript. The following steps affect the current macOS account.

```sh
bun install.ts dry-run
"$HOME/Library/Application Support/TallylightLocal/meet-presence" login
```

Open the printed Zoom authorization URL. Reload Meet tabs and allow loopback access if prompted. Check [relay health](http://127.0.0.1:52937/health). Run `bun tests/relay.ts` only with an idle dry-run relay. When ready, run `bun install.ts serve` to enable live updates. Reload Meet after updates.

Logs are in `~/Library/Application Support/TallylightLocal/relay.log`. Signed binaries, the per-install relay key and generated extension files in that directory belong on your Mac. Do not share them.

## Remove

Leave all calls and verify your status. Run `ardia scripts uninstall "Tallylight Local"` and `launchctl bootout gui/$(id -u)/ca.kbit.tallylight.local`. Remove the matching plist in ~/Library/LaunchAgents, the TallylightLocal folder and the ca.kbit.tallylight.local Keychain entry. Revoke the app in Zoom.
