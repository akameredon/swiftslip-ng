# SwiftSlip Trust & Financial Integrity Engine

## Live implementation

Deployed to the existing SwiftSlip Supabase project and linked Vercel app.

- Database tables: `business_memberships`, `business_events`, `business_event_heads`, `approval_requests`, `cash_reconciliations`, `business_security_settings`.
- Edge Function: `trust-api` (JWT required), currently version 4.
- Existing Edge Functions updated: `platform-api` version 7 and `sync-receipts` version 5.
- Owner interface: `/trust/`, linked from the Touch home screen.
- Reproducible SQL: `supabase/trust-financial-integrity.sql`.

## Security behavior

- Staff roles are manager, cashier, auditor and lender. Owner is the business account, not a staff role.
- Staff/lender access and readiness flags default false. Readiness flags cannot be enabled through the public API.
- Anonymous sessions cannot read the new trust/security tables or operate the Trust API.
- Cashiers are limited to their own sales and approval requests. Managers can operate approval and reconciliation workflows. Auditors and lenders are read-only; lender access additionally requires its own toggle.
- Completed receipts cannot be updated or deleted through normal database paths. Corrections are separate maker-checker requests.
- Each newly inserted receipt is recorded in the per-business hash-chained event ledger with creator, amount, source, receipt reference and server receipt time.
- Receipt provenance and payment evidence are distinct. `server_received` and `staff_reported` are not proof that cash was received.
- Business financial history and actor references are protected from auth-account deletion by restrictive foreign keys.

## Verification performed

- Live schema and RLS policies inspected before changes.
- Receipt update guard tested in a rollback-only transaction; direct mutation was rejected.
- Receipt credit trigger and sale-event trigger tested together in a rollback-only transaction; test left no record, event or credit change behind.
- Function grants checked: append-event RPC is executable by `service_role` only; audit trigger function is not callable by `anon` or `authenticated`.
- RLS tested under simulated permanent and anonymous JWT claims: permanent owner can read own security settings; anonymous session cannot.
- Existing data preserved: 2 receipts remain; no memberships, business events, approvals or reconciliations were fabricated.
- One settings row exists for the current business; staff, lender, staff-ready and lender-ready flags are all false.
- Trust API deployment is active. Vercel production deployment reached READY.

## Release blockers (intentional)

1. Protect the existing owner account before inviting staff.
2. Build the invite acceptance and permanent staff sign-in flow.
3. Integrate the role-aware sale screen into Touch and test cashier/manager/auditor/lender access on real devices.
4. Complete approval UI and ensure refunds/voids are executed only after approved decisions, with external payment evidence where relevant.
5. Complete reconciliation workflow tests, offline sync attribution and duplicate/retry tests.
6. Add independent backups and externally stored signed hash checkpoints. A database hash chain alone is not proof against a privileged operator rewriting the whole database.
7. Build the lender evidence export with reconciliation status, payment evidence grades, unresolved exceptions and clear legacy-data disclosures.
8. Review legacy security-definer RPCs without breaking current anonymous Touch flows; enable leaked-password protection when the Auth setting can be safely changed.

**Do not enable staff or lender access until these release blockers are closed and the readiness flags are changed through a reviewed server-side release migration.**
