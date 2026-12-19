<img src="hosted/production/public/mark.svg" width="88" alt="">

# Tallylight

Tallylight updates your Zoom presence when you join a Google Meet call. It counts overlapping calls across tabs and tries to restore your previous status after the last call ends.

[Website and interactive demo](https://tallylight.kbit.ca) · [Setup](https://tallylight.kbit.ca/setup) · [Privacy](https://tallylight.kbit.ca/privacy) · [Report a bug](https://github.com/kbitgood/tallylight/issues)

## Choose one relay

**Use only one relay per Zoom account.** If the hosted and local versions both write presence, one can undo the other’s changes. Leave all calls, check your Zoom status and disconnect the old relay before switching.

| Version | Runs on | Best for |
| --- | --- | --- |
| [Hosted](hosted/) | Chromium extension and a Cloudflare Worker with Durable Objects | Counting tabs across multiple linked browsers and devices |
| [Local](local/) | Rust relay and a signed Keychain helper on macOS with Ardia | Keeping call activity on a single Mac |

The source is available under the [MIT license](LICENSE). The hosted service requires an eligible Zoom account and operator approval. The Chrome Web Store and Zoom Marketplace releases are pending. You can build and test the software independently with your own app registration.

## What happens during a call

The browser looks for a visible English leave button on meet.google.com. It reports a random tab ID, a sequence number and call activity. Meeting names, URLs, participant lists, audio, video and chat are excluded.

The relay reads Zoom presence before changing it. Starting from Available or Away, it requests In a Zoom Meeting. An open Meet tab can show a banner when Zoom accepts a change. Each active tab sends a heartbeat every 25 seconds. A missing tab expires after about 110 seconds.

Detection depends on Meet’s interface. Sleeping devices, connectivity and Zoom rate limits can delay updates. Zoom may report Offline during a meeting, so restoration can overwrite a manual Offline selection or conflict with a separate Zoom meeting. Check Zoom directly if status matters.

## Contributing

Each version includes build and test instructions. Run the relevant tests before opening a pull request. Keep tokens, pairing codes, account information and meeting details out of public issues and commits.
