# pipi cloud edge (Cloudflare Workers)

A protocol-compatible edge implementation of `cloud/server.mjs` using two
Durable Objects:

- `AccountHub`: account sessions, host registry, invites, and APNs push
  registrations.
- `RelayCell`: live host/client WebSockets and channel-frame forwarding, with
  hibernation-safe socket metadata.

## Deploy

```sh
cd cloud/worker
npm install -g wrangler   # or use your existing wrangler
wrangler login
wrangler deploy
```

Configure public variables in `wrangler.toml`, then secrets:

```sh
wrangler secret put PIPI_CLOUD_SECRET
wrangler secret put APNS_KEY_P8      # paste the .p8 text; keep the file private
wrangler secret put APNS_KEY_ID
wrangler secret put APNS_TEAM_ID
wrangler secret put APNS_BUNDLE_ID
wrangler secret put RESEND_API_KEY   # optional; without a mailer codes are logged
```

`PIPI_APPLE_APP_IDS` must be the real TeamID-prefixed app id (for example
`ABCDE12345.dev.pipi.app`) for iOS Universal Links. `/pair` remains a friendly
landing page with a `pipi://pair?...` fallback when the app is not installed.

For local protocol checks without Apple credentials:

```sh
wrangler dev --var APNS_DRY_RUN:1
```

The implementation is dependency-free; it uses WebCrypto and standard
Workers/Durable Objects APIs. APNs uses ES256 provider JWTs and `fetch` against
`api.push.apple.com` / `api.sandbox.push.apple.com`.
