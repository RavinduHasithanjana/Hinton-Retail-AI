# Pilot Runbook — W L PERERA HARDWARE STORES, Panadura (Phase 7)

Two-week parallel-run plan: the shop keeps its current process while Hinton
Retail runs beside it, then cutover when the books match.

## Day 0 — Provisioning checklist

- [ ] Production PostgreSQL provisioned (managed provider, `sslmode=require`
      with pinned CA) — **separate from the dev database**
- [ ] `apps/backend/.env` created on the server with production secrets
      (never commit; rotate the dev password which was once shared in chat)
- [ ] `pnpm db:migrate && pnpm db:seed` — verify the seed refuses production
      (`NODE_ENV=production`); create the real owner + counter logins with
      strong unique passwords and the counter PINs
- [ ] Backup cron installed (`infrastructure/backup.sh` nightly, 14-day
      retention) and first backup verified with `infrastructure/restore-drill.sh`
- [ ] Backend running under a process manager (systemd / PM2 / docker) behind
      HTTPS with HSTS; `NODE_ENV=production`, `CORS_ORIGIN` set to the app origin
- [ ] Desktop installers (signed) distributed to the counter terminals;
      `HINTON_UPDATE_URL` set per terminal
- [ ] Open day-1 balances: cash float, bank balances (Banking → opening),
      opening stock counted and entered via stock counts, customer/supplier
      credit balances entered as opening journal entries

## Roles for the pilot

| Person | Login | Role | Notes |
|---|---|---|---|
| Mr. Perera | owner@wlperera.lk | Business Owner | full access, approvals, AI |
| Branch manager | manager.pdr@wlperera.lk | Branch Manager | approvals, reports |
| Counter staff (2) | PIN login at the terminal | Counter / Cashier | POS, customers, stock — no costs/financials |

## Week 1 — parallel run

1. **Every evening (15 min, owner)**: compare Hinton's day summary vs the
   manual register — invoice count, cash in drawer, credit slips issued.
2. Log every mismatch in the pilot log (below) with: screen, expected vs
   got, screenshot. Severity: A = wrong money, B = wrong stock, C = cosmetic.
3. **Do not train on edge cases yet**: returns, voids, cheque bouncing — run
   them with the owner present only.
4. Thursday: run the **accounting review** (docs/accounting-review.md) with
   the visiting accountant; clear SVAT questions.
5. Friday: run the **hardware bench test** (docs/hardware-bench-test.md) on
   the real counter; log pass/fail per device.

## Week 2 — cutover readiness

1. Fix/accept all severity-A and -B findings; re-run affected test suites.
2. Perform a full **restore drill** on the production backup (`restore-drill.sh`
   on an ops laptop with docker).
3. Rehearse offline mode deliberately: Wi-Fi off → sell → Wi-Fi on → verify
   the Sync page flushes and stock matches the shelf count.
4. Cutover criteria (ALL must be true):
   - [ ] 5 consecutive days where Hinton's totals match the manual register
   - [ ] 0 open severity-A findings
   - [ ] accountant sign-off recorded
   - [ ] hardware bench test PASS
   - [ ] restore drill PASS
   - [ ] owner + both counter staff completed their roles unassisted for 2 days
5. Go live on the following Monday morning: drawer float in, shift open, GO.

## Pilot feedback loop (post go-live, 2 weeks)

- Daily: owner reviews Notifications (low stock, cheque due, credit overdue)
  and the AI daily report — anything wrong → pilot log.
- Weekly: triage pilot log with WSP; ship fixes via auto-update.
- After 2 stable weeks: sign the pilot acceptance sheet → SaaS onboarding
  template for the next tenant.

## Pilot log (append; do not delete)

| Date | Severity | Screen | Expected | Got | Status |
|---|---|---|---|---|---|
|  |  |  |  |  |  |

## Escalation

- Severity-A (wrong money): stop using the affected screen, call WSP same day,
  restore from last night's backup if data is corrupt. Money correctness beats
  uptime.
- Backend down: counter terminals automatically continue offline cash sales;
  they flush on reconnect — no data loss by design (Phase 5).
