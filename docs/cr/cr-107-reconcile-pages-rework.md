# CR107 — Reconcile pages: compare on one date, book the difference where it belongs, override a refusal — DRAFT

**Status:** **PLANNED** 2026-12-01 — **rev 4**. Pass 2 (`cr-signoff-pm`) on rev 3: **GO P0 now · GO P1 after CR106 merges · P2 cut to what P1 leaves uncovered · GO P3a · P3b DEFERRED** past the December close; rev 4 applies its nine conditions (§10). UI review (`ui-design-reviewer`, owner-requested) **REVISE** on rev 1 → rev 2; pass 1 (`cr-technical-reviewer`) **REVISE** on rev 2 → rev 3 applies all twelve findings (§10).
**P0 LIVE v3.105.0 (2026-12-01)** (§12). **P1 LIVE v3.106.0 (2026-12-01)** (§13) — shipped **before** CR106 by owner decision (§13). **P3a LIVE v3.107.0 (2026-12-01)** (§14) — presentation only. P3b deferred. Owner decisions §8 all taken 2026-12-01.
Roadmap: [§1.1](../current/project-roadmap.md#11-open--in-progress) · live defect in [§3](../current/project-roadmap.md#3-known-issues).
**Track:** v3 · **Migrations:** one, P1 only (the remembered offset category, §4.2). Number **not claimed** — claim it by writing the file and its `migrations.md` row at build time (CR106 holds 094).
**Repos:** fin only.
**Pages:** *Transactions → Calibration* (fed accounts, `BalanceReconciliation.jsx`) and *Transactions → Manual calibration* (non-fed, `ManualReconciliation.jsx`); the shared dialog `ReconcilePreviewModal.jsx`; the phone's `mobile/pages/MobileReconcile.jsx` (P0 + P3a); `pages/ManualTransactionEntry.jsx` (pre-fill, P3b).
**Builds on:** [CR023](cr-023-pocketsmith-removal.md) (fed reconcile engine), [CR033](cr-033-manual-calibration.md) (manual engine),
[CR080](cr-080-feed-accrual-reconcile-mode.md) (accrue mode + its yield guard), [CR087](cr-087-money-legibility.md) P0c (preview before write),
[CR089](cr-089-month-end-observation-dating.md) (per-row observation date in the dialog).

## 1. Why

The owner (2026-12-01): both pages are "still very confusing to use"; there is no way to say which
account a difference books to (Tradier's gap is option income, not a plug); and a refusal cannot be
overridden. Reviewing that request found a correctness defect underneath the confusion.

### 1.1 The manual page compares two different dates — and books from that comparison

`Computed` on the manual page is `opening_balance + Σ ALL transactions`
(`repositories/manualReconciliation.js:48-53`, no date cut-off and no `BALANCE_WINDOW_FLOOR_SQL`).
`Current balance` is the latest typed figure, carrying its **own** date (09/30, 08/31…). The header
says "as of 2026-12-01", which describes neither side. Every transaction after the typed date
therefore shows as drift. Measured on prod 2026-12-01:

| Account | Shown gap | Transactions after the typed balance's date |
|---|---:|---|
| CVC Fund IX | 47,262.55 | 1 row, **47,262.55** |
| CVC Fund VIII | 4,580.01 | 5 rows, **4,580.01** |
| PKO - Deposits | (109,744.00) | 6 rows, 100,000.00 |

Both CVC "gaps" are **entirely** post-valuation activity: at 09/30 the ledger and the valuations agree
to the cent. The engine acts on the same mismatch:

- **mtm** (`services/reconcileManual.js:180-195`) takes the latest typed balance ≤ the page's booking
  date (the 09/30 one) but `computed` at the booking date (11/30), and dates the row 11/30. CVC VIII
  would book **−4,580.01 to Unrealized G/L**, cancelling two months of real transactions as a market
  loss. The 15% guard does not stop it (0.75%). CVC IX is refused only because 20.5% > 15%.
- **calibrate** (`reconcileManual.js:358-364`) sets `opening = typed − Σ ALL tx`, so activity after the
  typed date is absorbed into the opening plug and disappears from every balance.
- The manual Reconcile button **writes with no preview** — a one-sentence `ConfirmModal`
  (`ManualReconciliation.jsx:130-141`). CR087 P0c removed exactly that from the fed page; the manual
  copy was never brought along, although `POST /manual-calibration/reconcile/:id` already accepts
  `dryRun`.

The fed page has the same all-time `computed` (`repositories/bankFeedReconciliation.js:147-152`), but
its feed balance syncs daily, so the mismatch there is about a day, not months. P0 fixes the manual
side; P3's shared row states the date on both sides for fed rows too.

### 1.2 There is no way to say where a difference books

| Mode | Where the difference goes | Chosen by |
|---|---|---|
| mtm | Unrealized G/L (category 88) | hardcoded (`reconcileManual.js:203`, `reconcileToFeed.js:352`) |
| accrue (fed only) | the mapping's `accrual_category_id` | Settings, not the dialog |
| calibrate | `opening_balance` — no transaction, no category | — |

Tradier (manual, `calibrate`) is 234.00 short (computed 6,488 vs typed 6,722 at 08/31; no rows after
08/31). It is option income, so the right booking is a +234 row to **Option Trade** (category 76).
Today the only way is the Manual entry page; Reconcile would hide it in the opening balance.

⚠️ **Re-pointing mtm's category is not the fix.** `investmentReturns.fetchMarkDates`
(`services/investmentReturns.js:485-492`) finds each account's mark dates **by the Unrealized G/L
category**, so a mark booked elsewhere would vanish from investment returns. The mark stays on 88;
the new action is a separate, ordinary transaction (§4.2).

### 1.3 A refusal cannot be overridden except on mtm

The engines all accept `force`. The dialog offers *Book anyway* only for refused **mtm**
(`ReconcilePreviewModal.jsx:269-293`); a refused accrue shows *Close* and tells the owner to "pass
force" — an API parameter with no control behind it (screenshot: Wise - USD, 22.31 over 26 days,
58%/yr). The exclusion had a real reason: in accrue, `force` also switches the observation pick to
one whose sync window may contain transactions (`reconcileToFeed.js:598`, `pickSql(!force)`), so a
forced run could book against a different, less sound figure than the one previewed. Pinning the
observation removes that (§4.3).

### 1.4 The pages are hard to follow

From the `ui-design-reviewer` read of both pages (2026-12-01), ranked:

1. Each row asks for an accounting **mode** (calibrate / mtm / accrue, plus *flip tx*) before the owner
   knows what the gap is; badges repeat the jargon (DRIFT, MTM GAP).
2. Three paragraphs of formulas above the table (`ManualReconciliation.jsx:284-304`); CR numbers in
   headings; one thing with three names (tab *Manual calibration*, title *Manual Calibration*, card
   *Manual reconciliation*).
3. The page-level *Book MTM entry as of* box applies to some rows only and needs a caption saying so.
4. *Opening* / *Reset* — internal bookkeeping — is a main column; 8–9 columns; currency hidden under
   the mode dropdown.
5. **The shown difference has the opposite sign to what gets booked.** Drift = computed − typed
   (repository :85); the engine books typed − computed (`reconcileManual.js:195`). Tradier shows red
   (234.00) and would book +234.
6. **Colour follows the mode, not the sign** (`ManualReconciliation.jsx:366`, `BalanceReconciliation.jsx:591`)
   — breaks Fin's rule: negative red, else ink.
7. The refusal dialog speaks engine language ("Feed observation", "Engine's pick", "pass force").

Also: rows sort by raw |drift| across currencies (repository :110), so PLN outranks USD by number.

## 2. Goal

One reconcile flow, the same on both pages, where every row compares **two balances on the same
date**, the difference shown is **the amount that would be booked**, the owner says **what the
difference is** and **where it books**, sees the figures before anything is written, and can
override any refusal with an explicit acknowledgement.

## 3. Order

**Interim rule until P0 ships: do not press Reconcile on the manual page or the phone, for any
account; book gaps on Manual entry.** The defect hits every manual row with activity after its typed
date; the three in §1.1 are a measured sample, not a complete list.

- **P0 now** — no migration, shares no files with CR106 and does not touch `promote()`, so CR106's
  no-deploy rule does not apply to it — but not during the owner's budget publish session. Owner §8 Q4 is decided first.
- **P1 after CR106 is merged to main** — both touch `refreshBankFeedV2.js` (P1 edits the
  statement-upload dedupe). Its migration takes the next number after 094 and is applied to prod
  before the P1 deploy.
- **P2 (cut, §4.3)** and **P3a** after P1.
- **P3b DEFERRED** — re-decided after the owner has used P0, P1 and P3a for one month-end (the
  December close).

None of this touches the budget builder.

## 4. Scope

### 4.1 P0 — the manual page measures at the typed balance's own date, and previews

- **List** (`manualBalanceReconcile`): `computed` = opening + Σ tx with
  `transaction_date <= entered_date`, inside the opening-balance window (`BALANCE_WINDOW_FLOOR_SQL`) —
  the same base the engine uses. Return `entered_date` as the row's comparison date, plus
  `tx_after_count` / `tx_after_sum` (activity after the typed date, **up to CURRENT_DATE** —
  future-dated rows exist), so the UI can say "3 transactions since 09/30 are not part of this
  comparison". A row with **no typed balance** shows `computed` ≤ CURRENT_DATE, inside the window,
  and no difference.
- **mtm**: D = `latestEntered(asOf).balance_date` (today's no-`bookDate` path falls back to
  `resolveMonthEnd`, `reconcileManual.js:147` — that goes). `computed` ≤ D, the row **dated D**.
  The existing exclusion `NOT (source='mtm' AND transaction_date = D)` (:189) keeps a re-run at D
  idempotent. A `bookDate ≠ entered_date` is refused **in `reconcileManual()`, not in `mtm()`**:
  the holdings register calls `mtm()` directly (`manualHoldings.js:647`) with the date it just
  wrote, already satisfies the rule, and must stay untouched.
- **calibrate**: `newOpening = typed − sumWithinBalanceWindow(client, id, entered_date)` — the helper
  already takes `asOf` (`openingBalanceWindow.js:52`), so the base is identical to the read path.
  Later activity stays on top. **Refused when `entered_date < opening_balance_date`**: the window is
  then empty and the new opening would equal the typed figure at a date the app cannot show.
- **`expect`** on the manual route (today it accepts only `{asOf, dryRun, force, bookDate}`,
  `manualCalibration.js:115`, and has no 409 branch): mtm `{entered_date, entered_balance,
  mtm_amount}`, calibrate `{entered_date, sum_tx, new_opening}`, adjust (P1) `{date, amount,
  category_id}`. `entered_date` is in every one — a newly typed figure moves D. Mismatch →
  409 `PREVIEW_STALE` with the current figures, as the fed route does.
- **Preview**: the manual Reconcile button opens `ReconcilePreviewModal` from a `dryRun`, as the fed
  page does. Add the `expect` stale-figure guard the fed calibrate has (CR087), so an approved preview
  cannot write a different number.
- **The page-level *Book MTM entry as of* box is removed from the manual page** (owner, Q2, 2026-12-01). Each row has ONE date — the statement's "as of": fin's balance is shown on that date and the adjustment is dated that day. The box was inherited from the fed page, where a balance exists for every day; on the manual page it could only point at a day with no statement.
- **Default date for a newly typed balance**: today `ManualReconciliation.jsx:95/371` takes the page
  box's `bookDate`; with the box gone it defaults to **the last month-end** (owner §8 Q4, 2026-12-01).
- **Runbook**: `docs/guides/month-end-reconcile.md` §4 (:141) tells the owner to use the box P0
  removes — rewritten **in P0**, or it is wrong during the November close.
- **Expected side-effect**: the manual drift count in ops (`routes/util/ops.js:154`, the
  AttentionStrip) drops once timing gaps stop counting. That is the fix, not a regression.
- **Audit of marks already booked off-date** (prod, 2026-12-01 — non-fed, non-register mtm rows on a
  day with no typed balance): Tradier 2026-06-30 +999.00 (typed 02-28) · PKO TFI 2026-10-31
  +2,197.77 (typed 10-30) · United Beverages 2025-12-31 −6,956,000.00 (no typed balance at all).
  P0 does not reverse them; the owner reviews each (§9).
- **The phone too** (`MobileReconcile.jsx:84`): it sends `bookDate: lastMonthEnd()` for manual mtm
  and writes with no preview, so after P0's date rule it would be refused on CVC VIII/IX, and today
  it carries the same wrong-number defect. P0 sends no `bookDate` for manual rows, sends `expect`
  from a dry run, and reads `refused` (it checks only `implausible` today, :90).

### 4.2 P1 — "Book the difference to a category" (both engines)

A new action beside the existing modes, not a replacement for any:

- Writes **one ordinary transaction** on the account: amount = expected − computed at the comparison
  date (manual: typed date; fed: the chosen observation's book date, CR089 rules), dated that day,
  category = the one chosen, `source = 'reconcile_adjust'`, description `Reconcile adjustment`.
  It is exactly what the owner would type on Manual entry — so reports, tax, budget LE and investment
  returns treat it like any other row, with no new reading rule.
- **Category**: any P&L category (income or expense), picked with the existing category selector.
  A transfer is not offered — a gap that is a transfer is a missing transaction, and belongs in the
  ledger as one.
- **Endpoint**: `action: 'adjust', categoryId` on **both existing** reconcile routes, so dry-run,
  `expect` and the 409 are reused rather than rebuilt.
- **Remembered per account** (Q1, owner decided (a) 2026-12-01): `accounts.reconcile_offset_category_id` (nullable FK → accounts).
  Pre-fills the picker; the owner can change it per booking. One column serves fed and manual
  accounts. Tradier → Option Trade (76). Categories are rows of `accounts` (migration 021), so the FK
  to `accounts(id)` is correct: `ADD COLUMN IF NOT EXISTS … REFERENCES accounts(id) ON DELETE SET NULL`.
  Saved through an explicit setter with a **field whitelist** (offset category, mode) — never a
  generic account PUT (the CR046/047 class). The server checks the category is
  `section='profit_loss' AND NOT is_transfer AND is_active`; an FK cannot.
- **Statement-upload dedupe**: a manual statement upload matches against the whole ledger ±1 day
  (`refreshBankFeedV2.js:506-530`), so a real row uploaded later with the same amount could be
  skipped as a "duplicate" of a `reconcile_adjust`. Exclude that source from the candidates.
  *(Whether `findPsMatch` also requires descriptions to match was not checked — check at build.)*
  Survey of other `source` readers: none silently drops or double-counts a new value (mtm-only
  filters at `bankFeedReconciliation.js:218/222`, `ops.js:131`; no CHECK on `transactions.source`).
- **Guards**: the yield band and the 15% guard do **not** apply — they exist to stop an engine from
  guessing a category; here the owner names it. What does apply: the `expect` stale guard, and a
  zero-difference preview writes nothing. Not idempotent by design (two real adjustments are two
  rows); a second click previews 0.00 because the first closed the gap.
- **Not changed**: mtm still books to Unrealized G/L (§1.2 ⚠️); accrue still books to its yield
  category; calibrate still re-anchors.

### 4.3 P2 — overriding a refusal (cut by pass 2)

The owner asked to be able to override a refusal. After P1 that is covered without new engine work:

- **mtm**: *Book anyway* exists today (`ReconcilePreviewModal.jsx:276-293`) and reaches the manual
  page and the phone through the shared dialog / P0 preview.
- **accrue**: P1's *book to a category* names the category and skips the yield band — booking
  Wise's 22.31 to Interest Income from a refusal is exactly that. The refused dialog offers it
  directly ("Book 22.31 USD to a category…", pre-filled with `accrual_category_id`).
- **What P2 keeps**: (1) for **window_ambiguous** — which returns before any amount exists
  (`reconcileToFeed.js:645-658`) — a forced dry-run so the dialog has a figure to show, then the
  adjust path books it with `expect`; (2) refusal notes in words the owner can act on ("…or book it to
  a category below"), never "pass force".
- **feed_orphaned**: **no override** — the row shows *Feed problem* and links to Bank Feed Setup,
  where re-mapping is the fix (consistent with §4.4 P3a).
- **Moved to roadmap §2**: accrue `expect` + a forced accrue booking to its own yield source —
  "revisit if a refusal arises that adjust cannot settle". Pass 1's findings 1–2 (value drift of a
  pinned observation) stay recorded there for that day.

### 4.4 P3 — one row and one dialog for both pages

#### P3a — the shared row

Shared component; only the "statement" cell differs (a typed input or the feed figure).

| Column | Content |
|---|---|
| Account | name + currency chip; mode as a small read-only chip (the account's remembered answer) |
| Date **D** | the comparison date — its own column, because it differs per row; the page-level "as of" goes |
| Fin balance on D | plus, **only when N > 0**, a second line "N transactions since D · +sum CCY" |
| Statement on D | typed input (manual) or feed figure (fed) |
| Difference | statement − fin = **the amount that would be booked**, explicit sign and currency in the cell ("+234.00 USD", negatives in parentheses); red if negative, else ink, whatever the mode |
| Status | see below |
| Action | **Resolve…** (`.btn`, `components/buttons.css`); fed rows keep *Upload* (`ManualStatementUpload`) |

**Statuses** (today's fed page ranks orphaned first, `BalanceReconciliation.jsx:793-822`):
*Feed problem* (orphaned / stale / no feed balance — links to Bank Feed Setup, no Resolve) ·
*Needs review* · *No statement* · *Holdings register* (no Resolve; links to `/holdings` — Misc
Investments, greyed out today) · *Matches*. Chip colours from `--danger*` / `--surface*` tokens, no new ones.

**Sort and filter**: Feed problem first, then Needs review by |`difference_usd`| — a server value
added in P3a (via `usdBaseAmount` at the comparison date; the client never converts; no rate →
`null`, never 0, sorted after the non-null rows). Default filter *Needs review*, with "Show matched (N)". No total row across currencies.

**Copy**: one sentence plus a *? Help* link instead of the formula paragraphs; no CR numbers in
headings; one name per page (*Reconcile — bank feeds* / *Reconcile — manual accounts*).
The phone's drift sign and colour (`MobileReconcile.jsx:128-130`) follow the same rule.

#### P3b — DEFERRED pending owner walkthrough after the December close — the dialog: "Resolve: Tradier, +234.00 USD at 2026-08-31"

Built on `components/Modal/Modal.jsx` (Radix). **On open** it dry-runs the account's remembered
answer and shows the preview. A second line gives *Last reconciled* (the "from" date).

*What is this difference?* — a labelled radio group, keyboard-reachable; each answer has a one-line
example:

1. **A transaction is missing** — "a deposit, payment or transfer fin hasn't got". Pre-selected
   whenever a guard refuses, with the reason inline. Primary action **Add it now**: opens Manual
   entry pre-filled with account, date D and amount (P3b adds URL pre-fill to
   `ManualTransactionEntry.jsx`, which reads no params today). Books nothing itself, so the button is
   not "Apply". *(A filtered-Ledger link was dropped: `Ledger.jsx` reads no URL params.)*
2. **Market value change** — "prices moved". mtm, to Unrealized G/L.
3. **Income or expense** — "interest, dividends, fees, option premiums". §4.2, category picker
   pre-filled from `reconcile_offset_category_id` (Tradier → Option Trade). **This is also where
   accrue lives**: on an accrue account it is pre-filled with `accrual_category_id` and the yield
   band shows as a **warning**, not a refusal — the owner has named the category, as in §4.2.
4. **My statement figure was wrong** *(manual only)* — focuses the input; books nothing.
5. **Fin started from the wrong balance** *(Advanced, danger button)* — re-anchor. Advanced also
   holds *Reset opening* and, on fed rows, the hint "a gap of about twice recent activity usually
   means *flip tx* — set it in Bank Feed Setup".

Changing the answer **does not** change the account's saved mode unless "Remember for this account"
is ticked. After Apply: a `role="status"` announcement, and the row refreshes to *Matches*.

**Category picker**: `components/CategorySelector/CategorySelector.jsx` selects by category **name**;
§4.2 stores an id — map name ↔ id at the boundary, and pass only the P&L tree.
**States**: `LoadingSpinner` while the dry-run runs, `EmptyState` when nothing needs review, inline
error on a failed preview.
**Moved off the row**: mode dropdown (→ the answer + "Remember"), *flip tx* (→ Bank Feed Setup),
*Opening* / *Reset opening* (→ Advanced). The page-level date box goes; fed observation choice and
month/quarter/year-end chips live in the dialog (CR089).

## 5. Design notes and risks

- **P0 changes what the manual page shows for every row with post-date activity.** Gaps that were
  timing shrink (CVC) and that is the point; the "activity since D" line keeps it from looking like
  data went missing.
- **A typed balance is the only evidence on the manual page.** P0 deliberately refuses to mark at a
  date with no typed figure, rather than extrapolate. The owner types a new figure to move the date.
- **`reconcile_adjust` rows are real transactions.** Deleting one is a Ledger delete; there is no
  "undo reconcile". The preview is the safeguard.
- **Holdings-register accounts (CR097)** keep their guard: the register is the only writer, so
  §4.2's action is not offered on `manual_holdings_enabled` rows.
- **restate-mtm.js** hardcodes category 88 — unaffected, since mtm's category does not change.
- **Two copies today.** The manual page is a generation behind the fed page because it is a separate
  copy; P3's shared component is what stops that recurring.

## 6. Not in scope

- Changing mtm's category or making the mark configurable (§1.2 ⚠️).
- A manual-side accrue mode (book to a category covers the need).
- Changing the yield band or the 15% guard thresholds.
- Merging the two tabs into one page (Q3).

## 7. Tests

- **P0 (server)**: manual list `computed` excludes rows after `entered_date` and honours the window
  floor; `tx_after_*` correct. mtm dated `entered_date`, computed at it, refuses a different
  bookDate. calibrate leaves post-date rows on top (balance at today = typed + Σ after). A fixture
  reproducing CVC VIII (valuation matches at D, activity after D) must preview **0.00**, not −4,580.01.
  `expect` mismatch → 409 with current figures.
- **P1**: adjust writes one row with the chosen category, amount sign correct for asset and
  liability, base_amount via `usdBaseAmount`; refuses a transfer or balance-sheet category; refuses on
  a register-managed account; zero difference writes nothing; the remembered category pre-fills.
- **P2**: window-ambiguous → forced dry-run shows a figure, then adjust applies with `expect` (409
  on change); a refused accrue offers adjust pre-filled with its accrual category; orphaned offers
  no override.
- **P1 additions**: fed liability with `feed_sign = -1` books the right sign (manual needs no flip);
  adjust then a statement upload of the same amount ±1 day is **not** deduped; category validation
  rejects transfer / inactive / balance-sheet.
- **P0 additions**: the register valuation path (`manualHoldings.js:647`) is unchanged; calibrate
  refused when `entered_date < opening_balance_date`; mtm re-run at D is idempotent; manual 409 on
  each `expect` field incl. a newly typed balance; `difference_usd` null on a missing rate.
- **P0 (phone)**: manual mtm sends no `bookDate`, previews first, shows `refused`.
- **P3a**: Difference sign = booked sign; negative red / else ink regardless of mode; statuses incl.
  Feed problem and Holdings register; sort by server `difference_usd`; "N since D" only when N > 0.
- **P3b**: a refusal pre-selects answer 1; override requires the checkbox; each answer maps to the
  right endpoint + body; changing the answer saves no mode without "Remember"; Manual entry pre-fill.
  Radio group keyboard-reachable. Verified by DOM probe in light **and** dark; the four CI guards
  unchanged (the defect class in status.md).

## 8. Questions for the owner — ALL DECIDED 2026-12-01 (Q1–Q4, each with the recommended option)

1. **Remember the offset category per account — DECIDED (a), 2026-12-01.** One nullable column `accounts.reconcile_offset_category_id` (P1 migration); pre-fills the picker, changeable per booking.
2. **Manual mark date — DECIDED (a), 2026-12-01.** The owner: "when I get a statement it is as of a date … there should be one date: statement has value X as of the date, ledger has value Y on that date, adjustment goes on that date." Plus: the page-level date box goes from the manual page (§4.1). Checked on prod the same day: the owner's 9/30 CVC marks were booked correctly (ledger on 9/30 = statement to the cent, VIII 609,744.37, IX 230,119.42); the MTM GAP both rows show is entirely post-9/30 activity (§1.1).
3. **Pages — DECIDED (a), 2026-12-01.** Keep two tabs, one shared row + dialog. Merging into one *Reconcile* page stays a later, small step once the shared row exists (§6).
4. **Default date for a newly typed manual balance — DECIDED (a), 2026-12-01: the last month-end.** Statements are month-end; pre-filling it avoids dating a statement value to today.

## 9. Owner action now (no code)

Tradier: on *Manual entry*, add **+234.00** on Tradier, category **Option Trade**, dated
**2026-08-31**. Check whether the June +999 and August +489 mtm rows (booked to Unrealized G/L)
were option income as well; if so, re-categorise them in the Ledger. Do not press Reconcile on
Tradier while it is set to *bank (calibrate)*.

**Review the three marks booked off a statement date** (§4.1 audit): Tradier 2026-06-30 +999.00
(from the 02-28 figure — the same June row as above), PKO TFI 2026-10-31 +2,197.77 (from 10-30 —
likely fine, one day), United Beverages 2025-12-31 −6,956,000.00 (no typed balance at all).

## 10. Reviews

**UI review (`ui-design-reviewer`, owner-requested) on rev 1 — REVISE → rev 2.** Read code and
screenshots only; nothing rendered. Each claim marked ✓ was checked against the code before applying.

| # | Sev | Finding | Applied in rev 2 |
|---|---|---|---|
| 1 | must | ✓ The phone sends `bookDate: lastMonthEnd()` for manual mtm, no preview (`MobileReconcile.jsx:84`) — P0 would break it, and it carries today's defect | §4.1 phone bullet; §7 |
| 2 | must | Accrue had no answer in the dialog | §4.4 answer 3 covers accrue; band → warning |
| 3 | must | Three statuses dropped fed states (orphaned/stale/no balance) and the register | §4.4 P3a statuses |
| 4 | must | ✓ "Ledger filtered to the account" needs params `Ledger.jsx` does not read | answer 1 → *Add it now*; ✓ `ManualTransactionEntry.jsx` reads none either, so pre-fill is scoped in P3b |
| 5 | should | When the dry-run runs; answer 1 is not "Apply"; examples per answer; "statement was wrong"; saving a mode needs "Remember" | §4.4 P3b |
| 6 | should | Override: ack names the risk; offer a different answer, not a second button | §4.3 |
| 7 | should | Row: signed + currency in cell, D as a column, "N since D" only if N > 0, server `difference_usd`, no cross-currency total, default filter, flip-tx hint | §4.1, §4.4 P3a/P3b |
| 8 | should | ✓ Primitives (`Modal`, `CategorySelector` by name, `.btn`, `LoadingSpinner`, `EmptyState`, tokens, `role="status"`, radio group, both themes) | §4.4, §7 |
| 9 | nit | Split P3 | §3: P3a / P3b |

**Pass 1 (`cr-technical-reviewer`) on rev 2 — REVISE → rev 3.** Every cited line re-checked before
applying (✓); the prod audit query re-run (✓, same three rows).

| # | Sev | Finding | Applied in rev 3 |
|---|---|---|---|
| 1 | must | ✓ accrue has no `expect`; an apply re-ingests and can change the pinned row's value | §4.3, §7 |
| 2 | must | ✓ window_ambiguous / orphaned return before an amount exists — override needs a forced dry-run | §4.3 |
| 3 | must | ✓ calibrate via `sumWithinBalanceWindow(…, entered_date)`; floor refusal; mtm D = latest typed; refusal in `reconcileManual()` not `mtm()` (register path) | §4.1 |
| 4 | must | ✓ manual route has no `expect` / 409 — fields listed per action | §4.1 |
| 5 | should | ✓ three marks already booked off a statement date on prod | §4.1 audit, §9, §11 |
| 6 | should | no-typed-balance fallback; `tx_after_*` upper bound; `difference_usd` null not 0 | §4.1 |
| 7 | should | adjust endpoint, whitelisted setter, P&L validation, migration form | §4.2 |
| 8 | should | statement-upload dedupe could swallow a real row after an adjust | §4.2, §7 |
| 9 | should | fed liability sign test | §7 |
| 10 | should | ✓ runbook §4 names the removed box; new-balance default date | §4.4, §8 Q4, §11 |
| 11 | nit | ops drift count drops (expected); pinned query has no source filter | §4.1, §4.3 |
| 12 | nit | missing tests | §7 |

Sequence confirmed: P0 can ship alone; accrue `expect` lands in P2's server part, before P3b.

**Pass 2 (`cr-signoff-pm`) on rev 3 — GO P0 · GO P1 after CR106 · P2 REVISE (cut) · GO P3a · P3b DEFER → rev 4.**

| # | Condition | Applied in rev 4 |
|---|---|---|
| 1 | Interim rule covers every manual row and the phone, not three accounts | §3 |
| 2 | Q4 blocks P0 (P0 removes the box) — decide first | §4.1, §8 Q4 |
| 3 | Runbook rewrite moves to P0 | §4.1, §11 |
| 4 | `difference_usd` moves to P3a | §4.4 P3a |
| 5 | P2 cut to window_ambiguous dry-run + plain notes; accrue `expect`/override → roadmap §2 | §4.3, §7 |
| 6 | Orphaned: §4.3 vs §4.4 contradicted — no override, link to Bank Feed Setup | §4.3 |
| 7 | P1 after CR106 merges; migration to prod first | §3 |
| 8 | P3b marked DEFERRED + roadmap §2 bullet | §4.4, roadmap §2 |
| 9 | Index summary row said rev 2 | README |

## 12. P0 build record (2026-12-01, branch `cr107-p0`)

- **Server**: list compares on the typed date (`comparison_date`, `tx_after_count/sum`, window floor
  joined per account; no typed balance → asOf/today); `reconcileManual()` dates both modes on the
  typed balance, refuses another `bookDate` and a statement before `opening_balance_date` (both modes —
  code review); calibrate sums to the typed date; `expect` + 409 `PREVIEW_STALE` on the manual route;
  manual mtm now sets `refused`; mtm summary gains `replaces_amount`.
- **Found while rendering**: a reconciled row's preview proposed its own existing mark as a new
  entry (engine measures fin *excluding* the mark at D, for idempotence). The dialog now shows the
  mark already booked, the replacement and the **net change** (0.00).
- **Frontend**: manual page previews via `ReconcilePreviewModal` (`source="statement"`), date box
  removed, new balances default to last month-end, "Fin on statement date" + "+N tx since"; phone
  previews then books with `expect` (refused / 409 handled, net change shown).
- **Runbook**: `month-end-reconcile.md` §4 scoped to fed accounts, new §4b for manual.
- **Verified**: 58 server tests (engine, register, new route 409 contract), 22 frontend in the touched
  areas + the full frontend suite; rendered in light and dark against dev via a branch server; prod
  read-only: CVC VIII / IX 0.00 at 09/30. Five server failures (bankFeedImport, netWorthBridge,
  bankFeedMappingCutoff) are identical on unchanged `main` — dev DB carries CR106's migration 094; the
  netWorthBridge one is the known 1-cent issue.
- **Code review** (`code-quality-reviewer`): nothing must-fix; six should/nits applied (floor in both
  modes, 409 contract tests, phone refused guard + net change, plain stale message, asOf fallback).
- **Data the new view exposes** (owner): PKO - Deposits −209,744 at 09/30 (typed 609,744 matches CVC
  VIII's figure — likely a typo); PKO TFI (0 on 10/30) and US - Nokomis (0 on 07/28) are zeros dated
  before the money left.

## 13. P1 build record (2026-12-01, branch `cr107-p1`)

- **Migration 095** `accounts.reconcile_offset_category_id` (nullable FK → accounts, ON DELETE SET NULL).
  Applied to dev through `migrate.js` (a first `psql -f` apply was corrected the same session — it
  writes no ledger row). Not on prod; it goes first at the P1 deploy, after CR106's 094.
- **Server**: `services/reconcileAdjust.js` books ONE ordinary row, `source='reconcile_adjust'`,
  `Reconcile adjustment`, on the comparison date; category must be P&L, not a transfer, active;
  `expect {date, amount, category_id}` → 409; zero difference writes nothing; `remember` writes the
  one column (the generic account update's whitelist does not include it). `action:'adjust'` on both
  reconcile routes. Manual: typed date, fin counted over every source in the window. Fed: the
  observation accrue would pick — `selectObservation()` **extracted from `accrue()` unchanged** (its
  45 tests pass), `balanceDate` pins, `force` drops the dirty-window filter. Both lists return
  `offset_category_id`.
- **Dedupe**: BOTH upload paths exclude `reconcile_adjust` — the commit path (`refreshBankFeedV2`)
  that pass 1 named and the **preview** path (`manualStatementImport.classifyRows`), found at build:
  with one candidate the matcher is amount + date + currency only.
- **Dialog**: "Book the difference to a category instead…" (AccountPicker by id; active leaf P&L,
  no transfers), pre-filled with the remembered category, or the accrual category on an accrue
  account; adjust preview rows; "Remember" ticked by default; Back. On a refusal it is the primary
  way forward. **Found while rendering**: with the picker open the footer still offered the mode's
  Apply (book an MTM after picking a category) — withdrawn while the picker is open.
- **Verified**: 11 new server tests (Tradier case, remember, refusals, zero, stale, manual + fed
  liability signs, pinned observation, upload-dedupe with a control); full frontend 857; rendered
  both themes against dev with dry runs only (Tradier → Option Trade; refused Wise → Interest
  Income pre-filled, 21.89 on 2026-11-20).
- **Code review** (`code-quality-reviewer`): nothing must-fix; the `selectObservation` extraction
  confirmed line-for-line identical. Applied: a refused fed adjust (the apply re-syncs, so every
  window can turn dirty) was reported as "booked NaN" — now "NOT booked — reason"; Back left the
  picker open and the mode's Apply withdrawn; fed adjust refuses `bookDate` (it would measure fin and
  the bank on different days); an unknown `action` is refused before any mode refusal.
- ⚠️ **Carried to P3a — the fed list does not measure what an adjust closes.** The fed list's
  `computed` is opening + Σ ALL transactions (no date cap, no window floor,
  `bankFeedReconciliation.js:147-152`) against the newest feed balance, while adjust closes the gap at
  the observation's `book_date`. After an adjust the row can still show drift (fin rows after
  `book_date` the newest observation lacks — transient; rows below the floor — permanent), and
  `mtm_current_to` counts only `source='mtm'`, so an mtm-mode row closed by adjust never reads
  *current*. Accrue and calibrate share the mismatch; it is the fed twin of the §1.1 defect P0 fixed
  on the manual side. ~~P3a's shared row compares on one stated date for fed rows too~~ —
  **REJECTED on evidence, 2026-12-01 (below).**
- ❌ **The fed list must NOT switch to a one-date comparison.** Measured on prod 2026-12-01 (read-only)
  with D = LEAST(balance_date, synced_on − 1), the rule accrue and adjust use, against today's
  all-dates figure, across all 27 fed accounts: 23 are identical, but **PKO goes 0.00 → −36,764.05**
  (6 rows after D) and **Caixa EUR 0.00 → 42.30** (1 row) — their bank balances already INCLUDE rows
  fin dates after the sync day — while **Fidelity Bond goes 12,262.78 → 1,378.47** (its bank figure
  lacks the later row). Providers time their balances differently, so no single date rule is right
  for the fed page; this is the unproven feed lag of roadmap Known Issue #14, which CR065 §11 also
  declined to guess. The fed list and fed calibrate keep today's basis. The manual page's one-date
  rule (P0) stands: there the date is the statement's own, stated by the owner, not inferred from a
  sync time. Consequence for P1: an adjust/accrue closes the gap at its observation's day, so a fed
  row can still show the activity the bank has not yet reflected — informational, not an error.
  `mtm_current_to` accepting `reconcile_adjust` is also dropped: an adjustment is not a month-end
  mark, and no case has needed it.
- **Shipped ahead of CR106 — owner decision 2026-12-01**, departing from pass 2's "P1 after CR106
  merges". That condition rested on the shared `refreshBankFeedV2.js`; checked before deciding: a
  trial merge of `cr106-p2` with `cr107-p1` auto-merges every code file (only `migrations.md` rows
  conflict), 094 and 095 touch different tables, and `migrate.js` applies whatever is missing (no
  order guard), so 094 landing after 095 is fine. P1's only change near `promote()` is the dedupe
  exclusion, a no-op on prod until an adjustment exists — so nothing the 2027 budget publish reads
  changes. Shipped before the blackout so the owner can use it for the November close.

## 14. P3a build record (2026-12-01) — presentation only

Owner (2026-12-01): keep the automatic (bank-feed) page's function; change its look. The manual
page's function was the confusing part, and P0 changed it.
- **Difference = the amount Reconcile would book** (statement/bank − fin; the lists still carry
  `drift = fin − statement`). Tradier read red (234.00) on a row that books +234. Explicit "+";
  **red only when negative**, ink otherwise — it followed the mode before. Shared helper
  `BalanceReconciliation/reconcileDisplay.jsx`; the phone uses it too.
- **Statuses**: matches · needs review (market/interest in the tooltip) · no statement · no bank
  balance · feed problem · marked to <date> · holdings register. Both pages **open on Needs review**;
  "All" shows the rest.
- **Copy**: headings *Reconcile bank-feed accounts* / *Reconcile manual accounts*, no CR numbers; one
  sentence each; the manual page's three formula paragraphs moved behind *? Help*.
- **Manual list ranks by `drift_usd`** (shared `fx.rateAsOf`, null not 1:1), as the bank-feed list does.
- **Not changed**: the bank-feed comparison (§13: a one-date rule would invent PKO −36,764), the
  page-level MTM date box on the bank-feed page, the mode / flip-tx controls and Opening/Reset —
  those move only with P3b.
- **Verified**: full frontend 864, server suites (only the three dev-DB suites that fail on `main`);
  rendered both pages in light and dark against dev; a wrapping pill label found there was shortened.

## 11. Done when

**P0 is done when:** the CVC VIII fixture previews 0.00; on prod every manual row's comparison date
equals its typed date and CVC VIII / IX read 0.00 at 09/30; a manual Reconcile on the page or the
phone opens a preview and a changed figure returns 409; holdings-register valuations behave as
before (the `manualHoldings.js:647` path test passes); the runbook is rewritten; deployed via
`deploy-to-production.sh` with no migration and the version recorded in the index. The owner's
review of the three off-date marks (§9) is tracked separately and does not hold P0.

**The CR is done when:**

- The manual page's every row compares two figures on one stated date; the CVC rows read 0.00 at 09/30.
- Manual Reconcile shows a preview and cannot write a figure other than the one shown (manual and accrue `expect`).
- The owner has reviewed the three off-date marks listed in §4.1.
- `month-end-reconcile.md` describes the new flow (no page-level date box).
- Tradier's gap can be booked to Option Trade from the dialog, and the choice is remembered.
- Every refusal offers an acknowledged override; a forced accrue books against the previewed observation.
- Both pages (and the phone) use one row rule + dialog, render correctly in both themes, and the owner has walked through them.
