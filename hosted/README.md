# Hosted Tallylight

A Chromium Manifest V3 extension reports tab activity to a Cloudflare Worker. A Presence Durable Object per Zoom user tracks browser registrations, active tabs, encrypted OAuth tokens and restoration state. A Pairing Durable Object handles single-use grants. Start from the extension to bind Zoom authorization to that browser.

## Build and test

Run these commands from the hosted directory with Bun, a current Node.js LTS runtime for Wrangler and Vitest, and the zip and unzip utilities. Tests use fake Zoom responses. No Cloudflare login or live Zoom app is required for these checks.

```sh
bun install --frozen-lockfile
bun run check
bun run test
bun production/build.ts
bun test browser.test.js production/client.test.ts
```

The build prints the unpacked directory and ZIP under production/dist. For developer testing, load the unpacked directory from the Extensions page in a dedicated Chromium profile. A local build still targets the configured service and requires approval there. Do not use another presence tool for the same Zoom account.

## Run your own deployment

1. Choose a hostname on your own Cloudflare zone. Change the production origin and custom domain in wrangler.production.jsonc. Replace the service URL in production/extension/manifest.json and production/extension/popup.html. Update the site, privacy policy and support links for your service. Rebuild and rerun the checks.
2. Register a user-managed Zoom General App with Public Client OAuth and PKCE. Use your HTTPS origin followed by `/oauth/callback` as its exact redirect and `/zoom/deauthorize` for the signed deauthorization webhook. Request `user:read:user`, `user:read:presence_status` and `user:update:presence_status`. Follow Zoom’s distribution rules for users outside your account.
3. Sign in to Cloudflare and verify the target account with `bunx wrangler whoami`. Use `bunx wrangler deploy --dry-run --config wrangler.production.jsonc` to inspect bindings. Deploy with `bunx wrangler deploy --config wrangler.production.jsonc`. The site can run before the Zoom integration is configured.
4. Add each binding below with `bunx wrangler secret put NAME --config wrangler.production.jsonc`. Supply the value at the prompt. Keep secrets and real email addresses out of version control.
5. Check `/health` for readiness. The default `SHADOW_MODE` counts tabs without changing presence. Test consent, pairing, two simultaneous calls, disconnect and Zoom removal. Enable writes only after verifying the target account and changing `SHADOW_MODE` to `"false"` in the production configuration and redeploying. Protected accounts remain in test mode.

| Binding | Value |
| --- | --- |
| TOKEN_KEY | A fresh, base64-encoded 32-byte random key per deployment. Protect it and keep it stable so stored tokens remain readable. |
| ZOOM_CLIENT_ID | The public PKCE client ID |
| ZOOM_WEBHOOK_SECRET | The Zoom webhook signing secret |
| ZOOM_WEBHOOK_CLIENT_ID | Optional additional client ID if Zoom uses a different ID for deauthorization |
| ALLOWED_EMAILS | A comma-separated list of individually approved Zoom email addresses |
| SHADOW_EMAILS | A nonempty list of addresses reserved for testing without live updates |

The default wrangler.jsonc is for isolated development. Production commands must explicitly select wrangler.production.jsonc. Do not copy development grants or tokens to production.
