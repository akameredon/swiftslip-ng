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

## Shop identity

- `get_profile`: returns the current authenticated user's shop profile, or `profile: null` when setup is incomplete.
- `register_shop`: creates or updates the shop profile using `shop_name`, `phone`, `market`, and optional `bank_info`. The trader ID is always derived from the verified Supabase user.

## User actions

All user actions are `POST /` with JSON `action`. User actions currently include `get_profile`, `register_shop`, `list_products`, `save_product`, `create_receipt`, `list_receipts`, `register_printer`, `list_printers`, `revoke_printer`, `queue_print`, and `retry_print`.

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

### Products and receipts

- `list_products`: returns active products for the authenticated trader.
- `save_product`: accepts `name`, `unit_price`, optional `unit`, `sku`, and optional `product_id` for an update.
- `create_receipt`: accepts `doc_no`, `kind` (`receipt` or `waybill`), `items` (array of name/quantity/unit-price values), and optional `customer`, `pay_method`, `issued_on`, and `total`. The server recalculates the total, verifies idempotency by trader/document number, and the existing database trigger applies receipt credits.
- `list_receipts`: returns the authenticated trader's most recent receipts (maximum 100).

### Printer management

- `revoke_printer`: accepts `device_id` and immediately disables that bridge token.
- `retry_print`: accepts `job_id` and requeues a failed job belonging to the authenticated trader.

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
