# SwiftSlip Platform API v1

Base URL: `https://czcyhsczvccqhaibocix.supabase.co/functions/v1/platform-api`

The function currently uses a stable action envelope. All successful responses include `ok: true`; errors include `ok: false` and a stable `error.code`. Responses include `X-SwiftSlip-API-Version: 1`.

## Authentication

- User routes require `Authorization: Bearer <Supabase access token>`. The API verifies the token with Supabase Auth and derives the trader ID from the verified user. Never accept a client-supplied trader ID.
- Printer bridge routes require `x-swiftslip-device-token`. The server stores only SHA-256 hashes of these revocable, one-time-issued tokens.
- The function gateway's JWT check is disabled because it supports two credential types; the function itself validates each credential before any protected operation.
- Never expose Supabase service-role or Paystack secret keys to Touch, Keypad, Basic or printer software.

## Health

`GET /health`

Returns service name and API version. It does not expose account data.

## User actions

All user actions are `POST /` with JSON `action`.

### Register a printer

```json
{ "action": "register_printer", "label": "Counter printer", "connection_type": "bridge", "capabilities": { "paper_width_mm": [58], "protocols": ["escpos"] } }
```

Returns printer metadata and `device_token` once. Store it securely in the authorized bridge. The token is never returned by list operations.

Supported connection type labels: `bridge`, `wifi`, `ble`, `bluetooth_classic`, `usb`, `airprint`, `other`. These are capability declarations, not proof that a transport is implemented on every phone.

### List printers

```json
{ "action": "list_printers" }
```

Returns only the authenticated trader's printer metadata, never token hashes or raw tokens.

### Queue a receipt for printing

```json
{ "action": "queue_print", "receipt_id": "UUID", "idempotency_key": "receipt-SS-unique-001", "device_id": null }
```

The receipt must belong to the authenticated trader. The server builds the versioned print payload from the stored receipt, so a client cannot substitute another trader's receipt content. Repeating the same idempotency key returns the original job rather than creating another.

## Printer bridge actions

Pass the device token in `x-swiftslip-device-token`.

### Poll and atomically claim jobs

```json
{ "action": "bridge_poll", "limit": 3 }
```

Returns up to 10 queued jobs for that printer's trader. Jobs are claimed with row locking and `SKIP LOCKED`. Claims older than 90 seconds are recovered; automatic attempts are capped at five.

### Heartbeat

```json
{ "action": "bridge_heartbeat" }
```

Updates last-seen time.

### Acknowledge a job

```json
{ "action": "bridge_complete", "job_id": "UUID", "status": "printed" }
```

Use `status: "failed"` and a short `error_message` when printing fails. A bridge can only acknowledge a job claimed by its own device identity.

## Print job lifecycle

`queued -> printing -> printed | failed`

A stale `printing` job returns to `queued` while attempts remain; after five attempts it becomes `failed`. A duplicate API request does not enqueue a second job.

## Planned, not yet enabled

- Receipt creation/read APIs for all channels.
- Product catalogue and pricing APIs.
- Printer revocation action and self-service retry.
- Provider-specific signed SMS/USSD webhooks.
- Message deduplication and delivery receipts.
- Native Android/iOS printer discovery and transport adapters.
- KaiOS packaged application and device certification.

Do not build clients against undocumented fields. Increment the API version for breaking contract changes.
