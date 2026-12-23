# Nexzon Technologies website

## Requirements

- Node.js 18 or newer
- No third-party runtime packages

## Run locally

```sh
node server.js
```

Open `http://127.0.0.1:3000`. `npm start` also works where npm is available. New project enquiries are written to `private-data/enquiries.ndjson`, which is not exposed by the web server. Set `DATA_ENCRYPTION_KEY` to a base64-encoded 32-byte key to encrypt every stored enquiry with AES-256-GCM. Without that key, local-development enquiries are plain JSON; production startup refuses to run without the key. The chat endpoint answers from a small set of built-in topics and does not store messages or call an external AI service.
The supplied Nexzon 3D mark and wordmark are served as local PNG assets from `assets/`.
The GitHub Pages deployment is a visual-only preview; chat and project enquiries remain available only when running the Node.js server.
On desktop, move the cursor near the hero and service cards to push them, or drag and release to throw them. The effect respects reduced-motion preferences.

## Deploy the functional site

The `render.yaml` Blueprint deploys the Node.js site with a persistent disk for encrypted enquiries. In Render, create a new Blueprint from this repository and set `DATA_ENCRYPTION_KEY` to a base64-encoded 32-byte key generated with the command below. Keep the key in Render's environment settings; do not commit it. The site uses Render's HTTPS origin automatically, while GitHub Pages remains a visual-only preview.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

## Configure before public launch

- Set `DATA_DIR` to a persistent, private directory on the host. Back up and delete enquiries according to a retention policy.
- Generate a dedicated encryption key with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`. Store it in the hosting provider's secret manager as `DATA_ENCRYPTION_KEY`; never commit it or put it in browser code. Keep a protected backup of the key separately from encrypted enquiry backups.
- Set `PUBLIC_ORIGIN` to the canonical HTTPS origin, for example `https://www.example.com`.
- Run behind a trusted HTTPS reverse proxy and set `NODE_ENV=production` and `TRUST_PROXY_HTTPS=true`, or provide both `TLS_KEY_PATH` and `TLS_CERT_PATH` to serve TLS directly.
- If rate limits must distinguish visitors behind a reverse proxy, set `TRUSTED_PROXY_IPS` to the exact IP address(es) of your trusted proxy. The app deliberately ignores forwarded-IP headers from untrusted sources.
- Restrict filesystem access to the private enquiry directory and the account running this app. Do not expose that directory or its contents through a static host.
- Keep Node.js and the operating system patched, monitor service availability, and configure backups and log retention.
- The in-memory rate limits reset on restart and do not coordinate across multiple app instances. Use a shared rate-limit store for a multi-instance deployment.
- The enquiry endpoint stores requests on disk; email delivery and an admin dashboard are not configured. Add a reviewed provider integration if notifications or a management UI are needed.

## Security behavior

The server uses a per-response nonce-based Content Security Policy, restrictive security headers, same-origin request checks, request-size limits, field validation, bounded in-memory rate limits, and encrypted server-side enquiry storage when configured. Chat replies are generated locally on the server. These measures are a baseline, not a guarantee that a deployed site cannot be compromised; hosting, TLS termination, operating-system permissions, updates, and operational monitoring remain important.

## Checks

```sh
npm test
npm run check
```
