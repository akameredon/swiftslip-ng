# SwiftSlip Trust & Financial Integrity — Release Acceptance

## Release policy

Staff access and lender access remain disabled until the applicable acceptance tests pass. A successful deployment, schema migration, or static inspection is not a release approval.

## Current verified baseline (2026-12-22)

- [x] Production project is active.
- [x] Existing two receipts preserved; both remain marked `legacy_unverified`.
- [x] Staff and lender access gates are false.
- [x] Direct receipt mutation is rejected by the database trigger.
- [x] Receipt insert audit trigger was exercised in a rollback-only database test; it produced exactly one event and the test data was rolled back.
- [x] Legacy authenticated RPC functions have a fixed, explicit search_path; anonymous execution was revoked.
- [x] Trigger-only helper functions are no longer directly executable by anon/authenticated roles.
- [x] Trust API v5 deployed; production Vercel deployment for commit `bbfe4054aa1ef926b111b8bba98b5c911246d8b8` reached READY.
- [x] Staff invitations can be staged while staff access is off; accepting an invitation does not itself grant business-data access.
- [x] Trust Desk now exposes approve/reject controls for pending approval requests. Approval records a decision; it does not itself move money or rewrite the original receipt.

## Not yet passed — release blockers

### Owner and staff identity
- [ ] Owner account converted from anonymous to permanent, verified identity and session refreshed.
- [ ] Staff sign-in and invitation acceptance tested with real, separate accounts.
- [ ] Suspension and revocation immediately block API and data access.
- [ ] Manager, cashier, auditor and lender role-isolation tests pass.
- [ ] No role is authorized using user-editable user metadata.

### Financial workflows
- [ ] Sale creation, idempotency and receipt provenance tested end-to-end.
- [ ] Cashier cannot alter or delete a completed receipt.
- [ ] Refund, void, correction, expense and inventory adjustment are represented as separate, attributable ledger entries.
- [ ] Maker-checker approval is atomic with the approved adjustment and audit event.
- [ ] External refunds/payment settlement are separately evidenced; an approval is not proof money moved.
- [ ] Daily reconciliation matches receipt totals against counted cash, bank transfers and card/provider evidence.
- [ ] A submitter cannot review their own reconciliation.

### Integrity and recovery
- [ ] Full event-chain recomputation verifies each hash, sequence, previous-hash link and current head.
- [ ] Signed checkpoints are stored outside the same database trust boundary.
- [ ] Backup and restore drill completes with records and audit history intact.
- [ ] Offline replay and duplicate/retry tests pass without double-counting sales or print jobs.
- [ ] Database security advisor findings are reviewed and all remaining warnings have documented, accepted mitigations.

### Lender evidence
- [ ] Business profile and identity documentation are complete.
- [ ] Sales, expenses, inventory movements, refunds, debts and cash flows are represented for the selected reporting period.
- [ ] Bank/provider evidence is reconciled to sales and cash movements.
- [ ] Legacy/unverified periods and missing evidence are disclosed, never backfilled as verified.
- [ ] Exported lender pack includes source records, reconciliation history, adjustments, integrity results, coverage dates and unresolved exceptions.
- [ ] Independent review of the pack is complete.

## Current data limitations

The live database currently contains two legacy receipts and no staff memberships, approval requests, reconciliations, products, registered printers, print jobs or storage buckets. There are no verified historical audit events to backfill. The owner account is still anonymous. These facts prevent a staff-ready or loan-ready declaration.

## Test execution rule

Each unchecked item must have a dated test result, test identity/role, expected result, actual result, and evidence reference before the corresponding release gate can be enabled. Do not mark a test passed from code inspection alone.


## Staff spending controls — additional release gate

The spending module uses a controlled allowance ledger, not a cash wallet or stored-value account. No money is held or transferred by SwiftSlip.

Before enabling staff access, verify all of the following with separate owner, manager and cashier test identities:

- Owner can assign a total allowance and daily cap only to an active cashier or manager.
- A cashier can view only their own allowance and expense history; they cannot set or approve allowances.
- A cashier can submit an expense only when staff access is enabled and an active allowance exists.
- Category restrictions reject an expense outside the assigned categories.
- A manager/owner cannot approve their own expense; the submitter and reviewer must be different identities.
- Concurrent approvals cannot exceed the total allowance or the daily cap; approval locks the wallet row and updates the allowance and expense together.
- The daily cap resets at Africa/Lagos local midnight.
- A rejected expense does not increase spent_total.
- Suspended/revoked staff cannot submit or retrieve spending records.
- The owner can pause a wallet; wallet pause and staff suspension must block new expense requests.
- Expense approval appends a hash-chained financial event. No client role has direct table grants; both tables have RLS enabled.
- Evidence references are retained, but a staff-entered reference is not independent proof of payment.
- No Paystack Wallet integration, card issuing, or payment transfer is claimed. Any payment must be separately made and independently verified.

Staff and lender access remain disabled until the entire acceptance suite, including the above, passes.
