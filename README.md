# SwiftSlip NG

Receipts, waybills, sales ledger and community rewards for Nigerian market traders. One-file, offline-first PWA.

## Run it
Open `index.html`, or drag this folder onto Netlify Drop / Cloudflare Pages. No build step.

## Before you go live
Edit the `CONFIG` block at the top of the script in `index.html`: `PAY_LINK`, `SUPPORT_WHATSAPP`, `AGENT_PIN`, `VOUCHERS`, `MFB_WHATSAPP`.
Values in this repo are placeholders. Do not commit real PINs or voucher codes to a public repo.

## Files
- `index.html` app (receipts, waybills, ledger, 30-day streak, spin, raffle, agent portal)
- `manifest.json`, `sw.js`, `icon-*.png` PWA install and offline support
- `supabase/` Postgres schema and edge functions for cloud sync, Paystack verification and agent commissions (blueprint, not deployed)
