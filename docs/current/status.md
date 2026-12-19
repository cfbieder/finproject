<!-- headline -->
- **Phase:** Live v3.109.1; 2027 has no live budget; annual close due January 2027
- **Next:** Publish a 2027 budget (Chris), then run the annual close on 2026 Base (CR064)
- **Next:** CR106 bank switch: merge and ship after the 2027 budget, migration 094 first
- **Prod:** v3.109.1 (VERSION, 2026-12-17)
<!-- /headline -->

# Status — Fin

> The one mandatory read at session start. Keep ≤ ~60 lines; link onward, never restate.
> CR statuses live in the [CR index](../cr/README.md); the running version lives in `VERSION`.
> Older headlines: [2026-11-03](../archive/status-log_2026-11-03.md) · [2026-09-14](../archive/status-log_2026-09-14.md) ·
> [2026-09-05](../archive/status-log_2026-09-05.md) · [2026-08-01](../archive/status-log_2026-08-01.md).
> Every budget cut has come from MOVING what changes on a different clock, never deleting what is true
> (history in the 2026-11-03 log).

**Last updated:** 2026-12-17 · **Live version:** **v3.109.1** (see `VERSION` / git tags; latest: Budget Builder nests rolled lines and itemised One-offs under their line; before it v3.109.0, a Full disposal's Amount is its sale price — regenerate scenario 128 for United Beverages' 2,500,000 to apply) — release log: [roadmap §1.2](project-roadmap.md#12-completed-chronological-latest-first).

## Current phase
**Moved to [current-phase.md](current-phase.md)** — it changes on a regenerate, not on a release.
It holds the CR069 module model, the CR076 review, the 2062 net-asset figures and the SRQ question.
Two things from it are worth carrying into every session:
- ⚠️ **The recurring DEFECT CLASS: state that exists, renders, and produces no visible effect, so it
  reads as absent.** Eleven instances; ten found by a person looking at the page, one by a gate. The
  engine half now has a gate; **the DISPLAY half still has none.** Rendering a change in both themes
  is not polish — it is the only instrument that has ever detected this class.
- **[failure-patterns.md](failure-patterns.md) is the canonical list** of the eight recurring shapes.
  Read it before writing a rule, a warning sentence, or any figure that asserts what the engine does.

## Known issues
[roadmap §3](project-roadmap.md#3-known-issues) is canonical; closed items are in the
[2026-11-03 log](../archive/status-log_2026-11-03.md). Still worth knowing at session start:
- 🟡 **The feed can revise a date (or an amount) AFTER promote and the ledger keeps the old one** —
  `staging.upsert` updates staging and never resets `promoted_transaction_id`. One live date instance
  (PKO), **zero amount instances — but that path is permanent drift no re-run clears**.
  [CR094](../cr/cr-094-promote-divergence-gate.md) was closed 2026-09-28 as not warranted (0 cases since
  the 08-10 cutover); its three checks are now a step in the [month-end runbook](../guides/month-end-reconcile.md).
- **PKO is on Enable Banking since 2026-11-22**; the overlap is held out by the mapping cutoffs alone (re-checked
  2026-11-29: clean). The old GoCardless PKO connection is failed and safe to delete in fintable. The Chase Marriott card
  moved the same way on 2026-12-12 (old fintable account disabled) — both in [roadmap §3](project-roadmap.md#3-known-issues).
  Doing such a switch without SQL: [CR106](../cr/cr-106-connect-and-switch-banks-in-fin.md) (P1 + P2 built on branch `cr106-p2`; merge + ship after the 2027 budget is published, with migration 094 first; no P2 deploy while the publish is in progress).
- [CR107](../cr/cr-107-reconcile-pages-rework.md) (reconcile pages) left owner data to fix: PKO - Deposits' 09/30 figure, PKO TFI / US - Nokomis zeros dated early, three off-date marks (CR107 §9). P3b: [roadmap §2](project-roadmap.md#2-open-backlog-non-cr-items).
- ⚠️ **Owner:** revoke the retired Sheet share and delete its service-account key in Google Cloud
  ([CR059 §26](../cr/cr-059-fintable-api-ingestion.md); the code path is gone since 2026-09-15).
- **#18** — a fresh DB enforces `fc_lines.line_type`'s CHECK while dev and prod do not, so a test can
  pass on dev and fail only in CI.
- The timezone rule (#3), the ESLint JSX blind spot (#10), dirty-tree deploys (#17).

## Live infrastructure
[guides/infrastructure.md](../guides/infrastructure.md) — hosts, ports, deploy, the dev-first migration rule.
⚠️ **An engine change moves nothing until the scenarios are REGENERATED.**

## Next
Statuses are canonical in the [CR index](../cr/README.md), the running version in `VERSION`; the release log is [the roadmap](project-roadmap.md).

- ⚠️ **2027 has no live budget** (owner). Build **v8** was published 2026-11-20, then un-published 2026-11-21 (both publish events undone, read from prod `budget_build_publishes`); 2027 is back to its 12 pre-builder rows, so Budget Analysis for 2027 reads near-empty. Draft **v9** (copied from v8, 2026-11-21) is open on prod: finish it and publish. [CR104](../cr/cr-104-budget-builder-cash-by-currency.md) closes on the owner's check of the *Cash flow* moves; builder follow-ups in [roadmap §2](project-roadmap.md#2-open-backlog-non-cr-items).
- **January 2027: run *Annual close…*** on `2026 Base` → `2027 Base` ([CR064](../cr/cr-064-forecast-annual-close-and-assumptions.md), the annual roll to a new base year); the [CR099](../cr/cr-099-forecast-module-return-path.md) annual-close check is due before it — roadmap §2.
- **[CR097](../cr/cr-097-manual-holdings-register.md)** (holdings register for manually valued accounts): the 2026-10-31 valuation is ⚠️ blocked by its cost gap until the owner says what two October transfers bought — [roadmap entry](project-roadmap.md#cr097).
- Builder follow-ups (P3c hand-edit warning, CR101 report/picker/planning follow-ups), [CR095](../cr/cr-095-forecast-spend-currency-share.md) (forecast spend that moves with the złoty) and the close-out backlog (idle-cash interest, loss carry-forward, CR083's P1 warnings and P2 seed; CR059's only tail is the owner's Google Cloud cleanup): [roadmap §2](project-roadmap.md#2-open-backlog-non-cr-items) / [CR index](../cr/README.md).
- **Two forecast judgements for the owner** — re-examine SRQ, and `Retirement Home` double-counting `Living Expenses`: both in [current-phase.md](current-phase.md#owner-judgements-carried-from-statusmd).
- **With the owner, do not start unasked:** "2026 Downside" (being redone) · [CR058 §12.8–12.9](../cr/cr-058-quicken-valuation-anchors.md) · [CR059](../cr/cr-059-fintable-api-ingestion.md)'s Chase date basis. **`House Morgage` is deliberately `setup_status='new'`** (owner, 2026-08-05) — parked, not broken.
- Full plan: [project-roadmap.md](project-roadmap.md).

## Conventions & drills
[Documentation standard](../documentation-standard.md) · rules auto-load from `.claude/rules/` · `/close`, `/question`, `/brief`, `/next-steps`, `/cr-open`, `/update-docs` · **No new transactions? [feed-stall-runbook](../guides/feed-stall-runbook.md)** · [month-end reconcile](../guides/month-end-reconcile.md) · [dev-workflow](../guides/dev-workflow.md) · [permissions](../guides/claude-code-permissions.md).
Operator brief: https://claude.ai/code/artifact/a058677e-3138-43e7-a076-a5f67d6d02ef
Last restore drill **2026-11-02 — PASSED** ([runbook](../guides/restore.md)): a fresh prod dump restored in 6 s / 0 errors, all 68 tables checksum-identical; the encrypted PBS leg was not exercised. Secrets: [secrets-inventory.md](secrets-inventory.md) (⚠️ two exposed 2026-09-08, rotation declined) — verify an `.env` edit with `grep -c` / `cut -d= -f1` / `git diff --stat`, never by printing the region you changed.
ocr-llm handoffs are PULLED by a `SessionStart` hook ([guide](../guides/ocr-llm-integration.md)); silence means the inbox was empty *and* their checkout current.
