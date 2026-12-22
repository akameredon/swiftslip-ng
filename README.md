# SwiftSlip NG

Receipts, waybills, sales ledger and community rewards for Nigerian market traders. One-file, offline-first PWA, with an optional Supabase cloud.

## Phone-only mode (works today, no accounts)
Open `index.html`, or drag this folder onto Netlify Drop / Cloudflare Pages. No build step.
Edit the `CONFIG` block at the top of the script in `index.html`: `PAY_LINK`, `SUPPORT_WHATSAPP`, `AGENT_PIN`, `VOUCHERS`, `MFB_WHATSAPP`.
Everything is stored on the phone. Credits and PIN can be tampered with by a technical user, which is fine for a small pilot.
Do not commit real PINs or voucher codes to a public repo.

## Cloud mode (real credits, sync, agents, leaderboard, auto top-up)
Set `SUPABASE_URL` and `SUPABASE_ANON_KEY` in `CONFIG`. The app then syncs when online, takes credits from the server, and spins, vouchers, agent PIN and top-ups go through the server.

1. Create a Supabase project. Authentication > Providers: turn **Anonymous sign-ins** ON (traders type nothing).
2. SQL editor: run `supabase/schema.sql`, then `supabase/trust-financial-integrity.sql`.
3. Deploy the functions:
   ```
   supabase functions deploy sync-receipts
   supabase functions deploy paystack-init
   supabase functions deploy paystack-webhook --no-verify-jwt
   supabase secrets set PAYSTACK_SECRET_KEY=sk_live_xxx APP_URL=https://YOUR-APP.netlify.app
   ```
4. Paystack dashboard > Settings > API & Webhooks: set the webhook URL to `https://<project-ref>.functions.supabase.co/paystack-webhook`.
5. Make Selar/manual voucher codes: `select make_vouchers(20);`
6. Give an agent a PIN (the agent signs up in the app first): `select set_agent_pin('CHUK321', '4321');`
7. Weekly raffle (Sundays 18:00 WAT) with pg_cron: `select cron.schedule('swiftslip-raffle','0 17 * * 0',$$ select run_weekly_raffle('N10,000 cash') $$);`
8. Pay agents: `select agent_code, sum(amount) from commissions where status='owed' group by 1;` then mark them `paid`.

How it stays safe: browsers cannot write credits, receipts or commissions (row level security plus revoked grants). Receipts upload through `sync-receipts`, which checks totals and dates, and a database trigger spends credits and flags receipts made without credit. A payment can only be credited once. Agent PINs are bcrypt hashed and rate limited per phone and per agent.
Known limit: anonymous accounts live in the phone's browser storage. If a trader clears it, they get a new account (and 3 more free receipts). Add phone OTP sign-in later if that becomes a problem.

## Files
- `index.html` app
- `manifest.json`, `sw.js`, `icon-*.png` install and offline support
- `supabase/schema.sql` tables, security rules, credit/agent/raffle functions (tested on Postgres 16)
- `supabase/sync-receipts.ts`, `paystack-init.ts`, `paystack-webhook.ts` edge functions (not run against live Supabase or Paystack)


## Production launch safety

**Phone-only mode is a pilot, not a secure production deployment.** Browser storage and client-side JavaScript can be edited by a device owner. Do not treat locally stored balances, voucher redemption, agent notes, or commissions as authoritative financial records.

Before accepting real customers or payments:

- Configure a real checkout URL; never leave a generic homepage as the payment destination.
- Keep Paystack secret keys and webhook secrets in Supabase Edge Function secrets only. Never put them in this repository or browser code.
- Configure Supabase URL and public anon key, deploy the reviewed schema and Edge Functions, and enforce Row Level Security.
- Keep agent credit loading and voucher issuance/redemption server-authoritative. Do not publish agent PINs or redeemable voucher codes in the client bundle.
- Verify webhook signatures, transaction status, expected amount and currency, and idempotency before granting credits.
- Test successful, failed, abandoned, duplicate, delayed-webhook, and mismatched-amount payment cases using Paystack test mode.
- Confirm receipt sync does not lose records or grant duplicate credits after retries or reconnects.
- Reconcile agent referrals and commissions against verified server-side events before paying commissions.
- Test install, offline receipt creation, reconnect/sync, and service-worker update on real mobile browsers.
- Replace sample support and partner contacts with verified numbers before enabling those links.

For an existing Supabase project, apply the voucher idempotency migration before deploying the updated webhook:

```sql
create unique index if not exists vouchers_payment_id_unique
on public.vouchers(payment_id) where payment_id is not null;
```

Then redeploy both payment functions:

```sh
supabase functions deploy paystack-init
supabase functions deploy paystack-webhook --no-verify-jwt
```

The webhook now looks up an existing payment after duplicate events and retries the idempotent credit operation, so a temporary database failure does not automatically strand a paid transaction. This behavior still needs test-mode verification against the actual Supabase project and Paystack account.

A GitHub commit alone does not deploy the app or prove that Supabase, Paystack, webhooks, or mobile acceptance tests work. Treat launch as blocked until those checks pass.


## One SwiftSlip platform, three interfaces

- **Touch** — existing mobile-first Android/iPhone PWA.
- **Keypad** — number-key, low-text interface at `/keypad/` for compatible smart feature phones. KaiOS model compatibility and packaging still require real-device testing.
- **Basic** — SMS/USSD adapter foundation. The database supports verified channel identities, sessions and deduplicated messages; a provider and signed webhook integration are still required before live use.

All channels share the same Supabase trader profile, product catalogue, receipt history, balances and printer queue.

## Shared Core API

- `supabase/platform-api.ts` — shared API v1 for shop profile, products, receipts and printer operations.
- `supabase/printer-network.sql` — printer registry and durable print queue.
- `supabase/platform-core.sql` — product catalogue and SMS/USSD channel tables.
- `docs/platform-architecture.md` — overall platform design.
- `docs/platform-api-v1.md` — API contract.
- `keypad/index.html` — keypad-first interface.

The API is deployed as the Supabase Edge Function `platform-api`. Print requests are queued and acknowledged by a separate printer bridge; a queued job is not proof of a physical print.

## Trust & Financial Integrity Engine

The Trust API is deployed as `trust-api` (JWT required). Its database foundation is in `supabase/trust-financial-integrity.sql`.

- Staff roles: manager, cashier, auditor and lender. The business owner is the trader account itself; owner rights are not granted through a staff role.
- Staff and lender access default to **disabled**. Enabling either requires a permanent, verified owner account. Anonymous sessions cannot manage staff.
- Cashiers can create sales and view only their own sales. Managers can create sales, manage approvals and submit/review controls according to the server role checks. Auditors and lenders are read-only.
- Completed receipts are append-only. Corrections, refunds, voids and overrides go through a separate maker-checker approval request; the original receipt is not rewritten.
- Each newly received sale creates a financial event with the authenticated actor, source, amount, receipt reference, server receipt time and a per-business hash-chain link.
- Payment evidence is explicitly graded: `staff_reported` is not proof of payment. Provider, bank-reconciled and independently reviewed evidence must be added only when supported by matching external evidence.
- Cash, transfer and card reconciliation is stored separately from sales totals.

### Trust API actions

POST to `/functions/v1/trust-api` with a Supabase access token and JSON body:
- `trust_status`
- `set_staff_access` / `set_lender_access`
- `invite_staff` / `accept_staff_invite` / `set_staff_status`
- `create_receipt` / `list_receipts`
- `request_approval` / `decide_approval`
- `submit_reconciliation` / `review_reconciliation`
- `list_events`

The API and owner Trust Desk are deployed, but staff and lender release gates remain server-locked (\`staff_access_ready=false\`, \`lender_access_ready=false\`). The owner cannot enable invitations until staff sales, invite acceptance, device/offline behavior and role-isolation acceptance tests are complete. Lender access also requires the evidence package and independent review tests. Keep both disabled.

### Evidence limitations and launch gates

- Existing receipts are marked `legacy_unverified` and `legacy_unknown`; their historical creator/payment cannot be proven retroactively. Auth-account deletion is restricted while financial records or actor references remain, so account closure must use a controlled retention/anonymization workflow rather than silently deleting the audit history.
- A `server_received` receipt means the server received and structurally validated the record. It does not prove cash changed hands.
- The hash chain is tamper-evident, not tamper-proof against a privileged database operator who can rewrite the entire database. Independent backups and externally stored signed checkpoints are still required.
- Refund/void approvals are recorded as decisions; they do not automatically send money or erase/alter a receipt.
- Staff roles are not a substitute for permanent owner account recovery. Protect the existing anonymous owner account before any staff invitations.
- Supabase security advisors still report legacy anonymous-user access policies, eight existing user-callable security-definer RPCs, and disabled leaked-password protection. Those legacy functions need a compatibility-aware review; do not revoke them blindly because current Touch flows use them.


## Staff Spending & Expense Control

- The Trust Desk can assign a separate total allowance and daily limit to an active cashier or manager, with optional category restrictions.
- Staff use `/staff-spend/` to submit expenses with amount, category, merchant, purpose and receipt/reference details.
- A different owner/manager must approve or reject an expense. The submitter cannot approve their own expense.
- Approval checks the wallet's remaining total allowance and daily cap atomically, then appends an event to the existing business hash-chain ledger.
- **Important:** this is an authorised spending allowance and expense-control ledger, not a stored-value wallet or bank account. SwiftSlip does not hold funds, issue a payment card, transfer money, or currently integrate with Paystack Wallet. Any actual payment must be made through the business's existing payment method and independently evidenced.
- Staff access remains release-locked until the full role-isolation and acceptance suite is signed off.
