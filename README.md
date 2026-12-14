# WhatsApp Gateway Template

A standalone WhatsApp Web transport service for a website. Each deployment owns one WhatsApp session and is configured independently. The website owns its inbox, conversations, message persistence and business logic.

> **Important:** This project uses Baileys to connect through WhatsApp Web. It is not the official Meta WhatsApp Business Platform / Cloud API. WhatsApp may change or restrict unofficial client access, and use may carry account restriction or service-continuity risk. Review WhatsApp's terms and applicable law before production use. For business-critical messaging, evaluate Meta's official platform.

## Architecture

Website backend ⇄ HTTPS + API key ⇄ this gateway ⇄ WhatsApp Web

Inbound events are POSTed to the configured website webhook. The gateway does not store conversations or provide an inbox.

## Railway deployment

1. Connect this repository to a new Railway service.
2. Set the service root to the repository root and use the included Dockerfile.
3. Add a Railway Volume mounted at **`/data`**. This is essential: Baileys authentication credentials are persisted under `/data/whatsapp-auth`.
4. Add the environment variables below.
5. Deploy and wait for `/healthz` to report HTTP 200.
6. Open your website's connection screen, call `GET /api/qr` using the API key and render the returned QR string as a QR code. Scan it from WhatsApp Business → Linked devices → Link a device.
7. Poll `GET /api/status` until `state` is `connected`.

Do not expose the API key or webhook secret in browser code. The website backend should proxy pairing/status/send requests, or provide a short-lived, tightly scoped connection flow.

## Required environment variables

| Variable | Purpose |
|---|---|
| `API_KEY` | Secret for website-to-gateway API calls; use at least 32 random characters. |
| `WEBHOOK_SECRET` | Independent secret used to sign gateway event webhooks; use at least 32 random characters. |
| `WEBHOOK_URL` | HTTPS endpoint on the consuming website receiving events. |
| `AUTH_DIR` | Defaults to `/data/whatsapp-auth`; keep on the persistent volume. |
| `PORT` | Supplied by Railway. |

Optional: `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_MAX_ATTEMPTS`, `LOG_LEVEL`.

Generate secrets independently, for example with `openssl rand -hex 32`. Never commit secrets or Baileys session files.

## API

All `/api/*` endpoints require `x-api-key: YOUR_API_KEY` or `Authorization: Bearer YOUR_API_KEY`.

### Health

`GET /healthz` — unauthenticated platform health check. Does not expose pairing state.

### Status

`GET /api/status` — returns connection state, whether connected, whether a QR is ready and connection time.

### QR pairing

`GET /api/qr` — returns `{ "ok": true, "qr": "..." }` when a QR is available. The website must render this string into a QR image. QR data is not cached. A 404 means the QR is not ready; 409 means already connected.

### Send a text message

`POST /api/send`

```json
{ "to": "905xxxxxxxxx", "message": "Hello" }
```

The `to` value must be an international-format phone number containing digits only (7–15 digits). Successful acceptance returns HTTP 202 with the WhatsApp message ID.

### Logout

`POST /api/session/logout` — logs the WhatsApp device out. It does not delete session files from the volume. A full reset requires deliberate removal of the auth directory while the service is stopped, followed by a restart.

## Webhook events

The gateway POSTs JSON events to `WEBHOOK_URL`:

- `connection.state`: connecting, QR ready, connected, disconnected, logged out or error.
- `message.inbound`: inbound message metadata and text or media type.
- `message.status`: message delivery/read status updates where provided by WhatsApp.
- `message.error`: outbound send failure.

Headers:

- `x-gateway-event-id`: stable event identifier for that delivery attempt sequence.
- `x-gateway-timestamp`: Unix timestamp in milliseconds.
- `x-gateway-signature`: `v1=<hex HMAC-SHA256>`.

Signature verification is calculated over the exact raw request body:

```
HMAC_SHA256(WEBHOOK_SECRET, timestamp + "." + raw_body)
```

Reject timestamps outside a short replay window (for example, five minutes), compare signatures in constant time, and deduplicate on event ID. The gateway retries failed HTTP deliveries a bounded number of times with backoff. This is best-effort delivery, not a durable message queue; the website should make its webhook handler idempotent and monitor failures.

## Security and operations

- Keep the gateway private to server-side website code; never place API credentials in frontend JavaScript.
- Use HTTPS and restrict who can read Railway variables and volume contents.
- Use separate API and webhook secrets per deployment.
- Treat QR codes and session files as credentials. Never log or share them.
- Mount a persistent Railway Volume at `/data`; ephemeral filesystem storage will lose the session on redeploy.
- A WhatsApp logout requires a deliberate re-pair. Do not automatically erase session files.
- Apply application-level rate limits and authorization in the consuming website before allowing a user to send messages.
- Back up session data only through a secure, encrypted process if backups are required.

## Local development

```bash
cp .env.example .env
# Edit .env with strong secrets and your HTTPS webhook URL.
npm install
npm start
```

Node.js 20 or newer is required. Do not use a production WhatsApp number for development without understanding the account risks.

## Scope boundaries

This repository intentionally contains no HostStay, Lovable, Supabase, tenant, billing, inbox or conversation code. A website integration consists of the gateway URL, server-side API key, webhook URL and webhook signing secret.
