# SwiftSlip Basic: SMS / USSD Adapter Contract

Status: data foundation is deployed; provider adapter and live shortcode are not yet configured.

## Purpose

Let ordinary feature phones use the same SwiftSlip business account without installing an app. SMS and USSD are channel adapters only: they must call the same Core receipt, product, balance and printer services. They must never maintain a separate ledger.

## Identity and safety

1. A trader starts phone linking from an authenticated Touch or Keypad session.
2. SwiftSlip sends a one-time verification code through the selected provider.
3. The trader confirms the code; only then is a row added to `channel_identities` with `verified_at`.
4. An inbound sender number is matched only to a verified identity. Never trust a phone number supplied in the message body.
5. Provider callbacks must be HTTPS and signature-verified. The normalized inbound message ID is unique per provider and stored in `channel_messages` to prevent replay/double processing.
6. Sessions are stored in `channel_sessions` with an expiry. Expired sessions cannot issue a receipt.

## Proposed keypad menu

- `1` — New receipt
- `2` — Check receipt balance
- `3` — Recent receipts
- `4` — Help / language
- `0` — Cancel / main menu

A USSD session asks short sequential questions (item, quantity, price, confirm). SMS uses the same state machine across separate messages. A transaction is only created after the trader confirms the calculated total.

## Normalized provider event

A provider-specific adapter must verify the provider signature and translate its webhook into:

```json
{
  "provider": "provider_slug",
  "channel": "sms",
  "provider_message_id": "unique-provider-message-id",
  "from_phone": "+2348000000000",
  "to_phone": "shortcode-or-sender",
  "text": "1",
  "session_id": null
}
```

For USSD, `channel` is `ussd` and `session_id` identifies the provider session. This normalized event is internal; do not expose a public unauthenticated endpoint that accepts arbitrary normalized payloads.

## Provider adapter requirements

Before enabling live Basic access, choose a provider and configure:
- Inbound SMS and/or USSD callback URL.
- Signature verification method and secret.
- Outbound SMS API credentials.
- Approved sender ID or USSD short code and operator coverage.
- Delivery callback and provider message ID.
- Test SIMs on the target Nigerian networks.

Provider pricing, sender-ID approval, shortcode leasing and operator coverage must be checked before choosing a live route. Until then, Basic remains a designed and database-backed channel, not a live SMS service.
