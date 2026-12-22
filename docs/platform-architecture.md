# SwiftSlip Platform Architecture

Status: shared-core foundation started 2026-12-22.

## Product rule

SwiftSlip is one platform with three interfaces:
- **Touch**: Android and iPhone.
- **Keypad**: KaiOS and compatible smart feature phones.
- **Basic**: SMS/USSD for ordinary phones.

All interfaces use the same trader identity, shop profile, products/pricing, receipts, payments, rewards and printer queue. Channel adapters must not create independent business ledgers.

## Current production foundation

- Web/PWA app: `index.html`, `manifest.json`, `sw.js`.
- Supabase project: `czcyhsczvccqhaibocix`.
- Existing cloud functions: `sync-receipts`, `paystack-init`, `paystack-webhook`.
- New shared API: `/functions/v1/platform-api`.
- New data tables: `printer_devices`, `print_jobs`.
- Existing trader and receipt records are preserved.

## Shared Core responsibilities

1. Identity and shop ownership.
2. Product catalogue and pricing (next data-model milestone).
3. Receipt and waybill creation, validation and durable storage.
4. Offline outbox and conflict-safe synchronization.
5. Payment verification and credit ledger.
6. Channel adapters (Touch, Keypad, SMS, USSD).
7. Printer registry, job queue, acknowledgements and retry recovery.
8. Audit events, abuse controls and operational monitoring.

## Printer model

The server stores a printer's capabilities and a hash of its revocable bridge token. The raw token is returned only once during registration. A bridge polls for jobs, claims work atomically, renders the receipt for the target device, and acknowledges printed/failed status.

The current print payload is a versioned JSON envelope with a 58 mm ESC/POS profile. Rendering and transport are adapter responsibilities. Do not claim universal compatibility until each transport and printer family has been tested.

## Channel model

- Touch uses the existing mobile-first PWA and authenticated APIs.
- Keypad gets a number-key-first, low-text UI for supported KaiOS/browser environments. Native packaging and Bluetooth access require device-specific validation; ordinary Series 30/Series 30+ phones must not be assumed to install it.
- Basic uses provider-neutral SMS/USSD adapters. A provider's signed inbound webhook and outbound messaging API are required before live messages can be sent. USSD short-code allocation and operator approval are separate deployment dependencies.

## Accessibility rules

- Voice prompts and amount read-back where supported.
- Pictures, clear icons, short prompts and predictable keypad choices.
- Large touch targets and low-literacy language.
- Explicit confirm/cancel before payment or receipt issuance.
- Initial language targets: English, Nigerian Pidgin and Igbo; translations and audio recordings require human review.

## Non-negotiable release gates

- No loss of existing trader/receipt/payment data.
- Every write is authenticated or validated by a signed provider/device credential.
- Idempotency for receipts, payments, inbound messages and print jobs.
- RLS and least-privilege access; no service-role credentials in clients.
- Offline create -> reconnect -> one durable server receipt.
- Print job -> bridge claim -> physical print -> acknowledgement, including retry and duplicate tests.
- Real-device checks for Android, iPhone, KaiOS models and ordinary SMS/USSD phones.
- Paystack remains Test Mode until the user explicitly approves live launch.
- Never mark a phase complete without evidence from tests.
