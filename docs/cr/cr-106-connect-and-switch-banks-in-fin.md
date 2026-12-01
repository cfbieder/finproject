# CR106 — Connect a bank, and switch its provider, without leaving fin — IN-PROGRESS

**Status:** IN-PROGRESS 2026-11-29 — **rev 3**, owner decisions recorded (§8). **P1 and P2 built** on branches `cr106-p1` → `cr106-p2` (§4.2, §4.3), held until after the 2027 budget is published (P2 adds a lock to `promote()`, so no P2 deploy while the publish is in progress). P3 deferred. Pass 1 (`cr-technical-reviewer`) **REVISE** on rev 1 → rev 2.
Pass 2 (`cr-signoff-pm`) **GO on four conditions for P1 + P2, P3 deferred** → rev 3 applies them (§9).
The owner answered all five §8 questions on 2026-11-29, each with the recommended option.
Roadmap: [§1.1](../current/project-roadmap.md#11-open--in-progress).
**Track:** v3 · **Migrations:** **094** (P1: one bank-feed mapping per fin account; owner chose Q2(b)). Claim it by writing the file and its `migrations.md` row first, and re-check it is free at build time.
**Repos:** fin. bank-feed only for the deferred P3.
**Depends on:** [CR060](cr-060-feed-connection-health.md) (the link mint and the *Connect a new bank* /
*Re-authorise* buttons), [CR091](cr-091-reconnect-that-works.md) (the mint that survives fintable's
rate limit), [CR059](cr-059-fintable-api-ingestion.md) §25.3 (a re-consent can mint new account ids).

## 1. Why

On 2026-11-22 the owner moved PKO from GoCardless to Enable Banking. Fin's part of the work was
done with hand-written SQL on dev and then prod:

1. Choose the provider. That happened on fintable's coverage page: fin's *Connect a new bank*
   opens a generic search, so it cannot show which connectors a bank has.
2. Open the minted link, log in, and come back to fin by hand.
3. For each of six accounts, **re-point** the existing `account_source_mappings` row to the new
   `acc_…` id. A second mapping per fin account is not an option: `reconcileToFeed`
   (`reconcileToFeed.js:93-99`) selects the account's bank-feed mapping with no `ignored` filter and
   no ORDER BY, then takes `rows[0]`.
4. Add the old id back as an **ignore-only** row (`account_id` NULL).
5. Set `promote_from_date` to the day after the old id's last promoted row. This is the **only**
   guard on the overlap: Enable Banking words descriptions differently, so the content guard
   matched none of the 209 overlapping rows.
6. A week later, check by hand for a held new-id row with nothing in the ledger. Such a row would
   be lost with no warning. (Done 2026-11-29: none.)

Steps 3–5 are the risky ones. A wrong cutoff either double-counts or silently drops real rows,
and a balance check can miss both: the 2026-07-14 Black Card mapping promoted 31 duplicates, $8.4K
gross but only +$267 net ([roadmap: promote cutoff UI](../current/project-roadmap.md#promote-cutoff-ui)).
The UI cannot do any of the three: `PUT /account-mappings/:externalId` maps or ignores one id at a
time and has no cutoff field. Mapping the new id to the same account would create the ambiguous
second mapping, and nothing in the database stops that (no unique index on `account_id`; prod and
dev have zero violations today).

This will recur. PKO's GoCardless consent lasted under six months; every provider move, and some
re-consents (Revolut, CR059 §25.3), mint new account ids.

## 2. What fintable now offers (read 2026-11-29, live spec `GET /api/v2/openapi.json`, v2.3.0)

fintable's public docs site returns 403 to automated reads, so this was read from the spec the
API serves, with bank-feed's read token.

| Capability | Endpoint / field | Scope | Used today? |
|---|---|---|---|
| Search banks, see every connector per bank | `GET /institutions?q=&country=&provider=&supported=` → domain groups, each with `connections[]` (`slug`, `provider.display_name`, `supported`, `is_defunct`, `requires_mobile_app`) | read | no |
| Mint a new-bank link, bank pre-selected | `POST /connections/link` `{institution: <slug>}` | read | yes, never with a slug |
| Return the browser to fin after the bank step | `redirect_url` on both mint forms. On success fintable appends `connection_id` and `status=connected`, once, within two hours; on failure, a button back with `status=error`. The host must be listed in the token's **Return hosts** (Dashboard → API). | read | no |
| Re-authorise | `POST /connections/{id}/link` `{redirect_url}` | read | yes |
| Rename, enable/disable an account, reverse signs | `PATCH /accounts/{id}` | **write** | no, and stays out (§6) |
| Delete a connection | `DELETE /connections/{id}`: *"Disconnect the bank and purge its data"* | **write** | no, and stays out |
| Trigger a sync | `POST /sync/{connection_id}` | **write** | no |

The bank login itself always happens on fintable's page: banks require a real browser.

⚠️ **`supported` cannot be trusted to mean "works".** On 2026-11-29, a day after the GoCardless
PKO connection failed with *"Bank access has expired"*, `/institutions` still lists GoCardless PKO
as the **default** connector, `supported: true`, `is_defunct: false`. That failure message is the
usual consent-expiry wording. Whether GoCardless's PKO connector was retired (the owner's reading
of the coverage page on 11-22) or only this consent expired is **unverified**. Either way, the
picker must show every connector with its provider name and must not auto-pick the default.

## 3. Order

**P1 and P2 carry the money risk; CR106 closes on them.** P1 → P2; P2 reuses P1's twin function.
**P3 (connect from fin) is deferred** to a gated follow-up on the roadmap and is not in CR106's done-when.
Its entry gate is the Return-host check (§5.1).

**Ship plan.** Each phase is its own release: version bump, tag, `deploy-to-production.sh`, each verified on dev first.
- **P1:** if Q2 = (b), migration **094** is applied to prod **before** the P1 code, because the PUT
  refusal and the index ship together. Re-check that 094 is still free at build time.
- **P2:** no migration.
- **No P2 deploy during the 2027 budget publish.** The publish reads Latest-Estimate
  actuals from the ledger that `promote()` writes, and P2 changes `promote()` (the lock, §4.3).
  **No P2 deploy while the publish is in progress.** P1 (route, repository, modal) ships after the publish.
- **Target (owner, 2026-11-29):** P1 is built now and **ships after the 2027 budget is published**: nothing is
  waiting to be mapped, so an early deploy buys nothing. P2 follows, before the December month-end
  close and the January annual close (CR064).

## 4. Scope

### 4.1 The one shared check: `ledgerTwins(account, stagedRows)`

Used by P1's preview, P2's preview and P2's standing warning. Pass 1 showed that rev 1's check
(new-id row vs old-id **staging** row) reports "covered" when both providers delivered a row that
neither copy ever promoted. The comparison is against the **ledger**:

- A staged row's **twin** is a `transactions` row on the mapped fin account with the same
  `transaction_date` and the same `amount` in the account's own currency (never `base_amount`),
  after applying the mapping's `feed_negate_tx`.
- **Each ledger row is claimed once** (the content-guard rule, `refreshBankFeedV2.js` §22). Two
  genuine same-day same-amount rows (prod 11-18 −50 and 11-25 −800 on PKO, each with its own
  bank reference) need two ledger rows.
- Reported as counts **and** the rows. It never dedupes or writes.

Verified on prod 2026-11-29 for the new PKO ids: 0 held rows without a ledger twin. **Dev cannot
stand in for prod here:** the same query on dev returns 60, because the dev ledger has drifted.

### 4.2 P1 — a stated cutoff on every new mapping

Absorbs the open roadmap item
[*Make the bank-feed promote cutoff an explicit choice at mapping time*](../current/project-roadmap.md#promote-cutoff-ui).

- Mapping a feed account opens a dialog asking for `promote_from_date`. **Default:** what
  `setBankFeedMapping` pins today (the earliest staged row). The dialog shows, for the chosen date:
  - the rows that would promote;
  - how many of them already have a ledger twin (§4.1). Those would be duplicates;
  - the earliest staged date. If the cutoff is earlier, the dialog warns that rows between the two
    are not staged and will not promote until staged (§4.3, *gap*).
- **API:** `PUT /account-mappings/:externalId` accepts `promoteFromDate`. It must be a
  `YYYY-MM-DD` string that is a real date and not in the future, or the request gets a 400. Other
  body fields are ignored, not passed through.
- **Repository:** a new `setBankFeedCutoff` that *sets* the date. `setBankFeedMapping`'s
  never-overwrite COALESCE (`accountSourceMappings.js:78-80`) stays as it is.
- **New mappings only** (Q3(a), §8). Lowering an existing cutoff re-releases held rows, which is
  the Black Card class. Editing an existing cutoff stays SQL until a case needs it.
- **One mapping per fin account**, as one rule in the route and the index alike: the PUT refuses an
  account that already has a bank-feed mapping with that `account_id` set, and points the owner to
  **Replaces…** (P2). Ignore-only rows carry `account_id` NULL, so they are never counted. Q2 (§8)
  asks whether to back this with a partial unique index.
- P2's re-point **does** set the cutoff on an existing mapping: it is the one sanctioned path, and
  it runs behind its own preview. Q3 is about the ordinary mapping dialog.

### 4.3 P2 — "this feed account replaces that one"

The 11-22 procedure as one action. It covers a provider switch and a same-provider re-consent that
minted new ids (Revolut): they are the same operation (Q1, §8).

**Candidate matching.** Reuse `findReconnectDuplicates` (`frontend/src/utils/feedMappings.js`,
name + currency pairing, already tested). Extend it with the last-4 digits parsed from the feed
account **name**: neither bank-feed's `/v1/accounts` nor fin's mappings carry an IBAN or mask
field, and the 11-22 match used the digits in the names. Matches are offered first, then every
mapped account.

**Preview** (computed, never written):
- **Default cutoff:** `MAX(bankfeed_staging.transaction_date) + 1` over the old id's rows with
  `promoted_transaction_id IS NOT NULL`. This uses the staging date, not the ledger date, because
  a post-promote revision can make them differ (known issue). Computed in SQL, never via a JS
  `Date` (timezone rule #3). Editable.
- **Held rows:** new-id rows below the cutoff, and how many of them have **no** ledger twin
  (§4.1). Those would be lost, so they are listed individually.
- **Boundary rows:** new-id rows at or above the cutoff that have a ledger twin within ±3 days,
  shown for review only. A provider with a different date basis would otherwise double-count a
  boundary row, and the content guard misses them because the descriptions differ.
- **Gap:** the new id's earliest staged date. If the cutoff is earlier, rows in between were never
  staged (staging holds only the ingest window, 30 days). They would never promote and never
  appear in a preview. The prod case: PKO USD's cutoff is 10-10, and the new PKO ids have no
  staged row before 10-24. Two (USD, mapping 362, and EUR, 361) have **no** staged rows, and PKO
  USD's ledger has no row since 10-10. That may just be a quiet account; the owner confirms against
  the bank (roadmap §3). **Apply** then runs a stage-only
  `ingest({ since: cutoff })` before promoting anything. ⚠️ Whether bank-feed holds the new
  connection's history back to the cutoff is **unverified**: bank-feed's own lookback is also 30
  days. The preview says when the oldest row bank-feed returns is later than the cutoff.
- **Sign check:** over the overlap window, the share of old ledger rows matched by new staged rows,
  and the share that match only when negated. The preview warns when matches are low or appear only
  after negation. The re-point carries `feed_sign` and `feed_negate_tx` across, so a provider with
  the opposite convention would otherwise book every later row inverted.
- **Balances:** each feed's latest `bankfeed_balances` row, **with its date**. The old feed's
  balance is frozen and goes stale.
- **Notes shown, not acted on:**
  - Moving the cutoff also moves the PocketSmith boundary in `ingestPs.js:170-175`. This is inert
    while PocketSmith stays retired.
  - The old id's staging and `bankfeed_balances` rows **stay on the old id**. This is unlike
    migration 063, which rewrote them because it was a rename of the same feed.
  - ⚠️ **Month-ends before the switch stop reconciling to the feed.** `reconcileToFeed` reads
    `bankfeed_balances` by the mapping's **current** `external_name` (`reconcileToFeed.js:142-144`,
    `214-217`, `284-289`, `563-596`). After the re-point that is the new id, which has no balance
    before the switch, and a cache miss backfills from bank-feed under the new id. So a late close,
    or a re-run of a month before the switch, finds no feed balance or anchors to the wrong one.
    rev 3 takes Q5(a): a stated limitation, with a check. fin keeps **no month-end-closed flag**
    (checked 2026-11-29: no such table; the runbook defines "done" per account as reconciled or
    marked at the month-end). So the preview asks balance-recon
    (`GET /balance-recon?asOf=<previous month-end>`) whether this account reconciled there. If it
    did not, Apply needs an explicit "reconcile later is not possible" confirmation. Q5(b), a
    fallback to the replaced id, needs the stored pairing of Q4(b).

**A change to `promote()`, declared.** `promote()` (`refreshBankFeedV2.js:302`) takes no lock
today: it reads every unpromoted row with its mapping in one query, then writes row by row. An Apply
committed in between would let old-id rows dated past the new cutoff promote under the old mapping,
and the new id would duplicate them on the next run. So:
- `promote()` holds a **session-level** `pg_advisory_lock(<bank-feed-mapping key>)` on a dedicated
  client from before its read to after its last write. It releases in `finally`.
- Apply takes `pg_advisory_xact_lock` on the same key. Each waits for the other. An Apply waits out
  a running promote (seconds), and a promote started during an Apply waits for it (milliseconds).
- Nothing promotes on a schedule: the cron path stages only (`ingestBankFeed.js:53`). The callers
  are the *Import* button (`/refresh`), `/sync-to-transactions` and the manual statement import
  (`manualStatementImport.js:229`). All three go through `promote()`, so the lock covers them.

**Apply**, one transaction:
1. Take `pg_advisory_xact_lock(<bank-feed-mapping key>)` (above).
2. `SELECT … FOR UPDATE` the target mapping row. Assert it is still mapped to that fin account, still
   on the old id, and not ignored. If not, return 409.
3. If the new id already has a row: delete it if it is ignore-only with `account_id` NULL (the
   owner clicked Ignore first, as with prod mapping 708); otherwise refuse.
   `UNIQUE(source, external_name)` would fail the UPDATE anyway.
4. Assert the new feed account's currency equals `accounts.currency`.
5. Recompute the default cutoff. If the client sent the cutoff it previewed *as the default* and the
   recomputed value differs, return 409 ("re-preview").
6. `UPDATE` the row's `external_name` to the new id and set `promote_from_date`. The row id and every
   per-account setting are kept: `feed_sign`, `feed_negate_tx`, `reconcile_mode`,
   `balance_from_feed`, `accrual_category_id`, `trade_treatment`.
7. `INSERT` the old id with `account_id = NULL, ignored = TRUE`.
8. Return the written rows. If the gap rule applies, the stage-only ingest runs after commit.

Promoting stays the owner's *Import* button. Apply never promotes.

**Standing warning** (replaces the calendar re-check): Bank Feed Setup flags held rows
(`promoted_transaction_id IS NULL`, below the cutoff, not pending, not suppressed) with no ledger
twin whose `bankfeed_staging.created_at` is in the last 60 days. This needs no migration and also
covers the Black Card late-arrival case generally. It returns 0 rows on prod today. The unbounded
form flags 90 old rows from the May–July cutovers. ⚠️ A row older than 60 days ages out of the
warning silently; the page says so. Q4 (§8) offers a stored pairing instead.

### 4.4 P3 — connect from fin: pick the bank and provider, come back to fin (DEFERRED follow-up)

Not in CR106's done-when; tracked on the roadmap. **Entry gate:** the owner adds
`fin.tail413695.ts.net` to the token's Return hosts in fintable's dashboard (about five minutes),
and fintable accepts it. **A cheaper partial** stands on its own: the picker without the redirect.
It removes the coverage-page step that caused the 11-22 confusion about which connector to use.
The design below is what P3 builds when it is picked up.

- **Prerequisite (§5.1):** confirm fintable accepts `fin.tail413695.ts.net` as a Return host. If it
  does not, P3 ships the picker without the redirect.
- **bank-feed:** `GET /v1/institutions` forwards only `q` and `country` (plus `provider` and
  `supported` if used) to fintable, with a short cache. The mint routes accept `redirect_url` only
  as an `https` URL on an allowlisted host (config), and never send `for_user`. This is a `/v1`
  contract addition, recorded in bank-feed `HANDOFFS.md`.
- **fin server:** `GET /api/v2/bank-feed/institutions` passes through, using the `Rest.unwrap`
  envelope. `mintLink` builds `redirect_url` from config (`FIN_PUBLIC_URL` +
  `/bank-feed-diagnostic?connected=1`), never a hard-coded host, so dev on :3105 does not return
  to prod.
- **fin UI:** *Connect a new bank* opens a search. Each result lists **every** connector with its
  provider, `supported`, `is_defunct` and *needs mobile app*. Picking one mints the link with that
  slug. *Re-authorise* sends the same `redirect_url`.
- **On return:**
  - `connection_id` is a lookup key against `GET /connections` and is rendered as text only. It is
    never sent to a write endpoint.
  - `status` is display only.
  - The query string is stripped with `navigate(…, {replace: true})`, so a reload or a bookmark
    repeats nothing.
  - At most a **stage-only** `POST /ingest-bank-feed/ingest` (`sinceDays: 30`), then a refetch.
    **Never `/refresh`**, which promotes every account. The human check in `ingestBankFeed.js:51-53`
    stays.
  - If the connection or its accounts have not arrived ("waiting for fintable's first sync"; that
    sync is asynchronous), the page says so.
  - fintable's own note: a person who leaves the bank step never comes back, so `GET /connections`
    stays the source of truth.
  - ⚠️ **Unverified:** whether fintable's returned `connection_id` is in the same id space as the
    `connection_id` in bank-feed's `accounts_health`. Check it before building the highlight.

## 5. Design notes and risks

1. **A tailnet-only return host.** fintable only redirects the owner's browser, which is on the
   tailnet whenever fin is usable. Whether fintable's dashboard accepts a `*.ts.net` host is
   unverified. This is the reason P3 is last.
2. **The ingest window.** `refresh({ sinceDays = 14 })` (`refreshBankFeedV2.js:721`) applies 14 days
   when a caller omits it, though `ingestBankFeed.js:35` documents 30. The page's button passes 30.
   Every new caller in this CR passes `sinceDays: 30` or a `since`. The mismatch itself is a roadmap
   bullet.
3. **Frontend structure.** `BankFeedDiagnostic.jsx` is 953 lines with about 15 `useState` calls. The
   new UI goes in `features/bankFeed/` (`MapWithCutoffModal`, `ReplaceFeedAccountModal`,
   `InstitutionPicker`, `HeldRowsWarning`) on the Modal and DataTable primitives, with TanStack Query.
   It must pass `check-modal-adoption.sh`, `check-api-envelope.sh` and the lint-debt ratchet. Render
   it in both themes before calling it done (the display-defect class, `status.md`).
4. **The bank-feed insert guard** exempts new accounts since `c43a795`, so a switch no longer needs
   the 11-22 one-off override.

## 6. Not in scope

- **A write-scope token.** Disabling accounts, renaming, deleting connections and triggering syncs
  all need `write`. Delete erases data at fintable, and CR060 kept every such call out of fin on
  purpose. The owner keeps doing those in fintable's dashboard.
- **Completing a connection without fintable's page.** Not possible: banks require a real browser.
- **Embedding fintable's page** (iframe). Bank login pages commonly refuse framing, and the redirect
  gives the same round trip. Unverified for fintable specifically, and not needed.
- **Editing an existing mapping's cutoff** (Q3).

## 7. Tests

DB-backed suites run serially (`maxWorkers: 1`).
- **`ledgerTwins`:**
  - one-to-one claiming: two genuine same-day same-amount rows against one ledger row leaves one
    untwinned;
  - `feed_negate_tx` applied;
  - original-currency amount, not `base_amount`.
- **P2 preview, prod-shaped fixtures:**
  - old and new ids delivering the same rows with reworded descriptions;
  - a late new-id row below the cutoff with no ledger twin (reported);
  - a genuine same-day pair (not reported);
  - an old-id row delivered late and never promoted, with its new-id twin held (**reported**; the
    rev-1 check missed this);
  - a gap, with the cutoff earlier than the earliest staged row;
  - a provider with the opposite sign (warned).
- **The `promote()` lock:** an Apply run while a `promote()` holds the lock (the test pauses
  `promote()` between its read and its writes) books **no** old-id row dated past the new cutoff. A
  `promote()` started during an Apply waits, and books under the new mapping. A `promote()` that
  throws releases the lock.
- **Apply:**
  - a failure injected after the UPDATE rolls everything back;
  - requires the confirmation when balance-recon reports the previous month-end unreconciled (Q5(a));
  - refuses on a new-id collision with a mapped row;
  - replaces an ignore-only new-id row;
  - refuses on a currency mismatch;
  - returns 409 on a stale default cutoff and on a target no longer on the old id.
- **End to end:** Apply, then `promote()`, books exactly the expected rows. The 11-22 PKO switch is
  rebuilt as a jest fixture with one row promoted (KB card, 11-21, −96.66).
- **PUT `promoteFromDate`:**
  - 400 on a malformed date, an impossible date or a future date;
  - unknown body fields ignored;
  - refuses a second mapping for an account.
- **Dates:** the default cutoff is computed correctly under a non-UTC `TZ`.
- **P3:**
  - the return handler never calls `/refresh`;
  - the query string is stripped;
  - bank-feed rejects a non-https or non-allowlisted `redirect_url`.

## 8. Questions for the owner — DECIDED 2026-11-29

**Decisions (owner, 2026-11-29, via `/question`):** Q5 **(a)** · Q4 **(a)** · Q2 **(b)** · Q3 **(a)** · Q1 **(a)**,
each the recommended option. The design above already reflects them. One addition from Q1(a): the
page's existing *orphaned mappings* notice links straight to **Replaces…**.

The questions as asked:

1. **Does "Replaces…" also cover a same-provider re-consent that minted new ids (Revolut)?**
   (a) Yes, same code path **[recommended]**: it is the same operation, and the matcher already
   pairs by name and currency. (b) Provider switches only.
2. **How is "one mapping per fin account" enforced?** (a) Route check only, no migration.
   (b) Also a partial unique index, migration 094:
   `CREATE UNIQUE INDEX … ON account_source_mappings(account_id) WHERE source='bank-feed' AND account_id IS NOT NULL`
   **[recommended]**. P2 rests on this invariant, convention is all that holds it today, and prod and
   dev have zero violations. It must reach prod before the code.
3. **Can P1 edit an existing mapping's cutoff?** (a) No, new mappings only **[recommended]**.
   (b) Yes, raise only. (c) Yes, either way, behind the preview.
4. **What does the standing warning cover?** (a) Recent held rows (60 days) with no ledger twin, no
   migration **[recommended]**. A row older than 60 days ages out silently. (b) A stored replacement
   pairing (`replaces_external_name`), via a migration. **Ask after Q5**: Q5(b) needs (b) here.
5. **Month-ends before a switch, once the mapping points at the new id** (asked first, because it
   decides Q4): (a) a stated limitation, with Apply asking for confirmation when the previous
   month-end has not reconciled for that account **[recommended]**. Re-running a reconciled month is
   rare, and the check catches the late-close case.
   (b) `reconcileToFeed` falls back to the replaced id for dates before the switch. This needs Q4(b)
   and a migration, and touches every reconcile.

Asked in this order: Q5, Q4, Q2, Q3, Q1.

## 9. Pass 1 findings → rev 2

| # | Finding | Where |
|---|---|---|
| 1 | The twin check compared against old-id staging, not the ledger; no one-to-one claiming | §4.1 |
| 2 | The ingest window hides a gap between the cutoff and the earliest staged row | §4.3 *Gap* |
| 3 | The standing warning had no old id to look up | §4.3 *Standing warning*, Q4 |
| 4 | Apply had no locking, assertions or collision handling | §4.3 *Apply* |
| 5 | Cutoff input validation; whether an existing cutoff can change | §4.2, Q3 |
| 6 | The return URL triggered a promote | §4.4 *On return* |
| 7 | Sign convention and boundary rows | §4.3 *Sign check*, *Boundary rows* |
| 8 | One mapping per account, enforced only by convention | §4.2, Q2 |
| 9 | No data source for IBAN last-4 | §4.3 *Candidate matching*, Q1 |
| 10 | Component size | §5.3 |
| 11 | Tests without assertions | §7 |
| 12 | bank-feed side under-specified | §4.4 |
| 13–16 | 14 vs 30 days; which date "last promoted" uses; MTM before the switch; balance dates | §5.2, §4.3 |

Scope change from rev 1: P1 (connect) and P2 (map/replace) swapped order. The money path ships
first, and connect-from-fin is a follow-up.

**Pass 2 conditions → rev 3**

| # | Condition | Where |
|---|---|---|
| 1 | The pre-switch reconcile note was wrong (`reconcileToFeed` reads by the current id): correct it and decide | §4.3 ⚠️ *Month-ends before the switch*, Q5 |
| 2 | Declare the `promote()` lock as a change, and test it | §4.3 *A change to `promote()`*, §7 |
| 3 | A per-phase ship and deploy plan, with 094 ahead of the P1 code | §3 *Ship plan* |
| 4 | No P2 deploy while the 2027 budget publish is in progress | §3 *Deploy blackout* |
| — | Recommended: P3 out of the done-when; one predicate for the one-mapping rule; Q3 vs the re-point; the Q4 age-out; the PKO USD/EUR gap as a live case | §4.4, §4.2, §4.3, Q4 |

Pass 2 also named `Erste Bank Polska (2408)` as a likely P2 case for Santandar (mapping 526).
**Checked on 2026-11-29, and the premise does not hold as stated:** mapping 526 is feed account
**1791**, and both 1791 and 2408 are listed under the Erste connection, with different numbers and
balances (7,190.12 PLN, quiet since 10-09; and 35,191.00 PLN, rows 10-28 → 11-28). Whether 2408
replaced 1791 is the owner's to say. It stays an operational item (roadmap §3), not a CR106 question.

## 10. Done when

- Mapping a new feed account asks for its cutoff, with the preview. The roadmap's *promote cutoff UI*
  item is closed.
- A provider switch for one account is done from the UI with no SQL. The 11-22 PKO replay fixture
  promotes exactly one row (KB card, 11-21, −96.66).
- The held-row warning is on Bank Feed Setup, and the calendar re-check is gone from the roadmap.
- The `promote()` lock is live, and its test passes.
- P3 is not required: it is tracked on the roadmap as a gated follow-up.
