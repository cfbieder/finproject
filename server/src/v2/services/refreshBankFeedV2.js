/**
 * refreshBankFeedV2 — bank-feed parallel-import orchestrator (CR022 Phase C).
 *
 * Pipeline: fetch (/v1/accounts + /v1/transactions) → normalize → stage
 * (bankfeed_staging) → promote (→ transactions, source='bank-feed').
 *
 * Promote enforces the two §2.3 gates:
 *   R1 opt-in   — a staged row promotes only if its feed account UUID resolves
 *                 to an account_source_mappings row (source='bank-feed') that is
 *                 NOT ignored. Unmapped or ignored accounts stay in staging
 *                 (pending, never silently ingested) and are reported.
 *   R2 dedup    — before inserting, look for an existing source='pocketsmith'
 *                 row matching (account_id, ABS(amount), currency) within ±1 day
 *                 via the shared findPsMatch predicate. On a hit, LINK (stamp
 *                 transactions.bank_feed_external_id on that row) instead of
 *                 inserting, so the canonical id stays stable. Gated by
 *                 BANK_FEED_DEDUP_ENABLED (default true).
 *
 * Implementation note (deviation from CR022 §3 sketch): promote is JS-orchestrated
 * rather than a single SQL CTE. The ±1-day tolerance and the same-day/same-amount
 * description tie-break are impractical and error-prone in pure SQL; doing it in
 * JS reuses the unit-tested findPsMatch and keeps the two dedup directions on one
 * code path. Volume is hundreds of rows per refresh, so row-by-row is fine.
 */

const bankFeedClient = require('./bankFeedClient');
const { ingestHoldings } = require('./ingestHoldings');
const { normalizeBatch, findPsMatch, categorizeFidelityActivity } = require('../converters/bankFeedToCanonical');
const staging = require('../repositories/bankfeedStaging');
const db = require('../db');
const { usdBaseAmount } = require('./fx');

const SOURCE = 'bank-feed';
// Default freshness window for the pre-read upstream sync: skip the Sheet pull
// if the bank-feed synced within this many minutes (it has its own ~hourly cron,
// so this only forces a pull when data is genuinely stale). Override per caller.
const SYNC_MAX_AGE_MIN = Number(process.env.BANK_FEED_SYNC_MAX_AGE_MIN || 60);

function dedupEnabled() {
  return process.env.BANK_FEED_DEDUP_ENABLED !== 'false';
}

function isoDaysAgo(days) {
  const ms = Date.now() - days * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Build internal account_id ("6") → stable account UUID map from /v1/accounts. */
async function buildAccountIdToUuid() {
  const resp = await bankFeedClient.accounts();
  const list = Array.isArray(resp) ? resp : (resp && resp.accounts) || [];
  const map = {};
  for (const a of list) {
    if (a && a.id != null) map[String(a.id)] = a.external_id || null;
  }
  return map;
}

/**
 * Ingest /v1/balances into the local bankfeed_balances cache (CR024 Phase 1).
 *
 * Read-only snapshots — safe on the unattended cron path (no ledger writes). The
 * balance-sheet read-override reads this cache for `balance_from_feed` accounts.
 * The contract carries the feed's internal account_id ("1"); we resolve it to the
 * stable UUID (the key shared with account_source_mappings.external_name) so a
 * later re-auth that renumbers internal ids doesn't orphan the override.
 * Upserts one row per (UUID, balance_date, source); idempotent on re-run.
 *
 * ⚠️ A row for a recent date is PROVISIONAL. bank-feed dates a balance by the
 * day it FETCHED it and overwrites that day's row as later syncs land, so its
 * row for D first carries the previous day's sync (the 00:24 fetch) and only
 * later D's own (~18:04 UTC). fin's 06:00 cron copied D in its provisional
 * form and never came back, so its month-end rows were each the PREVIOUS day's
 * sync — until a Reconcile click re-ingested one and the guards saw rows
 * change underneath them (2026-09-30). `ingest()` now re-reads the last few
 * days (RECENT_BALANCE_DAYS), and every revision of an existing row is logged
 * with its old and new value and counted in the summary.
 */
async function ingestBalances({ accountExternalIdById, asOf } = {}) {
  const idToUuid = accountExternalIdById || (await buildAccountIdToUuid());
  // asOf backfills a historical snapshot (e.g. a month-end the daily cron never
  // cached); omitted → latest, the cron's default. The service returns the latest
  // balance per account ≤ asOf, stamped with its real balance_date.
  const resp = await bankFeedClient.balances(asOf || undefined);
  const list = (resp && resp.balances) || (Array.isArray(resp) ? resp : []);

  let upserted = 0;
  let unresolved = 0;
  let revised = 0;
  for (const b of list) {
    const uuid = idToUuid[String(b.account_id)];
    if (!uuid) { unresolved++; continue; }
    const source = b.source || 'fintable';
    // `prev` is read in the same statement, so the logged old value is the one
    // this upsert replaced.
    const { rows } = await db.query(`
      WITH prev AS (
        SELECT balance, source_synced_at FROM bankfeed_balances
         WHERE feed_account_external_id = $1 AND balance_date = $4 AND source = $5
      )
      INSERT INTO bankfeed_balances
        (feed_account_external_id, balance, currency, balance_date, source, source_synced_at, raw)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (feed_account_external_id, balance_date, source)
      DO UPDATE SET balance = EXCLUDED.balance,
                    currency = EXCLUDED.currency,
                    source_synced_at = EXCLUDED.source_synced_at,
                    fetched_at = NOW(),
                    raw = EXCLUDED.raw
      RETURNING (SELECT balance FROM prev) AS prev_balance,
                (SELECT source_synced_at FROM prev) AS prev_synced_at
    `, [uuid, b.balance, b.currency, b.balance_date, source, b.source_synced_at || null, b.raw || null]);
    upserted++;
    const prev = rows[0];
    if (prev && prev.prev_balance != null && Number(prev.prev_balance) !== Number(b.balance)) {
      revised++;
      const when = (t) => (t ? new Date(t).toISOString() : 'unknown');
      console.warn(
        `[refreshBankFeedV2] balance revised: ${uuid} ${b.balance_date} ` +
        `${prev.prev_balance} (synced ${when(prev.prev_synced_at)}) -> ${b.balance} (synced ${when(b.source_synced_at)})`
      );
    }
  }
  return { fetched: list.length, upserted, unresolved, revised };
}

// How many past days `ingest()` re-reads so fin's copies converge on bank-feed's
// final row for each date (see ingestBalances). Three covers a weekend.
const RECENT_BALANCE_DAYS = 3;

/** Re-read the balance for each of the last `days` dates (as-of each day). */
async function ingestRecentBalances({ accountExternalIdById, days = RECENT_BALANCE_DAYS } = {}) {
  const out = { days, upserted: 0, revised: 0 };
  for (let i = 1; i <= days; i++) {
    const r = await ingestBalances({ accountExternalIdById, asOf: isoDaysAgo(i) });
    out.upserted += r.upserted;
    out.revised += r.revised;
  }
  return out;
}

/**
 * Step 1-3: fetch → normalize → stage. Returns ingest summary.
 * Also refreshes the bankfeed_balances cache (best-effort — a balances hiccup
 * must not fail transaction staging; the previous snapshot stays serviceable).
 */
/**
 * Best-effort: ask the bank-feed to pull fresh upstream data before we read,
 * so staging/reconciliation isn't run on morning-stale balances (the
 * feed_balances-freeze lesson). NEVER throws — a bank-feed outage must not break
 * the ingest/reconcile path; we fall back to the last cached data and log it.
 * The service skips the pull if it synced within `maxAgeMin` (coalesced).
 */
async function syncUpstream({ maxAgeMin = SYNC_MAX_AGE_MIN, force = false } = {}) {
  try {
    const r = await bankFeedClient.sync({ maxAgeMin, force });
    if (r && r.skipped) {
      console.log(`[refreshBankFeedV2] upstream sync skipped (fresh, age ${r.age_minutes}m ≤ ${r.max_age_minutes}m)`);
    } else {
      console.log('[refreshBankFeedV2] upstream sync triggered');
    }
    return r;
  } catch (err) {
    console.warn(`[refreshBankFeedV2] upstream sync failed (non-fatal, using cached): ${err.message}`);
    return { error: err.message };
  }
}

// Page size for the transaction pull, and a runaway backstop. PAGE_LIMIT is the
// service's own default and its max is 5000; MAX_PAGES × PAGE_LIMIT = 20,000 rows,
// an order of magnitude past any real window (an 8-week span is ~1,500).
const PAGE_LIMIT = 500;
const MAX_PAGES = 40;

/**
 * Fetch every transaction since `since`, following pages to the end.
 *
 * This used to be a single `limit: 500` call that ignored the `offset` the client
 * already accepted and said nothing when the result came back *equal to* the limit
 * — the one signal that rows had been dropped. On a two-month window the feed held
 * 1,551 rows and fin took 500, reporting a contented `fetched: 500`. That is how a
 * duplicate stayed invisible: the row that would have exposed it was never fetched.
 *
 * Offset paging is safe against this endpoint specifically: it orders by
 * `transaction_date DESC, id DESC`, which is total (id is unique), and new rows
 * land at the FRONT — so a concurrent sync mid-pagination shifts later pages and
 * can make us re-read a row, never skip one. A re-read is harmless: staging is
 * idempotent on (source, external_id) and the normalizer collapses duplicates.
 *
 * Running past MAX_PAGES is not a truncation, it is an anomaly (a runaway window
 * or a service ignoring `offset` and returning the same full page forever), so it
 * throws rather than importing a silently partial view.
 */
async function fetchAllTransactions(since) {
  const rows = [];
  let pages = 0;

  for (;;) {
    const resp = await bankFeedClient.transactions({
      since, limit: PAGE_LIMIT, offset: pages * PAGE_LIMIT,
    });
    const batch = (resp && resp.transactions) || [];
    rows.push(...batch);
    pages += 1;

    if (batch.length < PAGE_LIMIT) break;
    if (pages >= MAX_PAGES) {
      throw new Error(
        `bank-feed ingest: pages still full after ${pages} × ${PAGE_LIMIT} rows ` +
        `(since ${since}) — refusing to stage a window that may be truncated`
      );
    }
  }

  return { rows, pages };
}

// THE INGEST WINDOW MUST NOT BE NARROWER THAN bank-feed's FINTABLE_API_LOOKBACK_DAYS
// (30). `/v1/transactions?since=` filters on transaction_date, so this is a floor
// of exactly the kind CR059 §22.9 is about: bank-feed recovers late arrivals for
// 30 days, and at 14 a row arriving 20 days late would sit in the feed store and
// never be staged here — invisible, under a 200 OK. Measured arrival lag is p99 17
// days, max 53, so 14 cut the tail. This is the DEFAULT and the authoritative
// value; callers that pass their own must not go below it without knowing that.
// Widening only costs a larger idempotent re-stage, and promote()'s content guard
// (§22.7) is what makes a re-stage safe rather than duplicating.
const DEFAULT_SINCE_DAYS = 30;

async function ingest({ sinceDays = DEFAULT_SINCE_DAYS, since, syncMaxAgeMin } = {}) {
  const sinceDate = since || isoDaysAgo(sinceDays);
  // Pull fresh upstream data first (best-effort) so this stage isn't on stale data.
  await syncUpstream({ maxAgeMin: syncMaxAgeMin });
  const accountExternalIdById = await buildAccountIdToUuid();

  const { rows: txs, pages } = await fetchAllTransactions(sinceDate);

  const normalized = normalizeBatch(txs, { accountExternalIdById });
  const insertResult = await staging.insertMany(normalized.rows);

  let balances = null;
  try {
    balances = await ingestBalances({ accountExternalIdById });
    balances.recent = await ingestRecentBalances({ accountExternalIdById });
  } catch (err) {
    console.warn('[refreshBankFeedV2] balances ingest failed (non-fatal):', err.message);
    balances = { error: err.message };
  }

  // CR061 — investment positions, in the same best-effort shape as balances.
  //
  // ⚠️ It writes position snapshots and securities. It books NOTHING to the
  // ledger, reconciles nothing against the balances fin already holds, and never
  // touches `balance_from_feed` (CR090 §0, owner-confirmed 2026-09-03).
  //
  // Non-fatal by construction: the transaction staging above is the important
  // half, and it has already happened by this point. `ingestHoldings` returns a
  // summary rather than throwing, so this catch is a backstop, not the design.
  let holdings = null;
  try {
    holdings = await ingestHoldings();
    if (holdings.unmapped && holdings.unmapped.length) {
      // A re-consent can mint new feed account ids, and that is exactly what the
      // mapping keys on — so an account can silently stop feeding. Reported here
      // for the same reason CR060's orphan guard exists; one of these is expected
      // (the account the owner deliberately does not track).
      console.warn(`[refreshBankFeedV2] ${holdings.unmapped.length} feed account(s) hold positions `
        + `but map to no tracked fin account: ${holdings.unmapped.map((u) => u.uuid || u.feed_account_id).join(', ')}`);
    }
    if (holdings.failed && holdings.failed.length) {
      console.warn(`[refreshBankFeedV2] holdings ingest failed for ${holdings.failed.length} account(s), `
        + `previous snapshot kept: ${holdings.failed.map((f) => `${f.account_id}: ${f.error}`).join('; ')}`);
    }
  } catch (err) {
    console.warn('[refreshBankFeedV2] holdings ingest failed (non-fatal):', err.message);
    holdings = { error: err.message };
  }

  return {
    since: sinceDate,
    fetched: txs.length,
    pages,
    staged: normalized.rows.length,
    filteredPending: normalized.filteredPending,
    skipped: normalized.skipped,
    duplicatesCollapsed: normalized.duplicatesCollapsed,
    unresolvedAccounts: normalized.unresolvedAccounts,
    insertedCount: insertResult.insertedCount,
    updatedCount: insertResult.updatedCount,
    skippedCount: insertResult.skippedCount,
    balances,
    holdings,
  };
}

/**
 * Step 4: promote unpromoted staging rows into transactions.
 * Returns a summary that is a superset of the PS syncStagingToTransactions shape
 * so the existing review UI reads its known fields unchanged.
 */
// USD base_amount conversion now lives in ./fx (shared with the reconcile engines).

async function promote() {
  // Load unpromoted, non-pending staging rows with resolved fin account + ignore flag.
  // ::text on dates keeps findPsMatch on 'YYYY-MM-DD' strings (TZ-safe).
  const rows = (await db.query(`
    SELECT s.id, s.external_id, s.feed_account_external_id, s.source AS staging_source,
           s.transaction_date::text AS transaction_date,
           s.amount, s.currency, s.base_amount, s.base_currency,
           s.description, s.merchant, s.activity_type,
           m.account_id AS fin_account_id, m.ignored, m.trade_treatment, m.feed_negate_tx
    FROM bankfeed_staging s
    LEFT JOIN account_source_mappings m
      ON m.source = '${SOURCE}' AND m.external_name = s.feed_account_external_id
    WHERE s.promoted_transaction_id IS NULL
      AND s.pending = FALSE
      AND s.suppressed = FALSE
      -- CR024 cutover gate: a mapping with promote_from_date set holds rows dated
      -- before the cutoff (that period belongs to PS). NULL = promote all (PKO).
      AND (m.promote_from_date IS NULL OR s.transaction_date >= m.promote_from_date)
    ORDER BY s.transaction_date, s.id
  `)).rows;

  const ignoredAccounts = new Set();
  const unmappedAccounts = new Set();
  const promotable = [];
  const toSuppress = [];   // staging ids of net-zero plumbing (LOAN/JOURNALED/OPTIONEXPIRATION)
  for (const r of rows) {
    // Order matters: an ignore-only row has ignored=TRUE with fin_account_id=NULL
    // (migration 024). Check ignored FIRST so it reports as ignored, not unmapped,
    // and so an explicitly-ignored mapped account is also suppressed.
    if (r.ignored === true) { ignoredAccounts.add(r.feed_account_external_id); continue; }
    if (r.fin_account_id == null) { unmappedAccounts.add(r.feed_account_external_id); continue; }
    // CR028 (migration 030): some upstreams report this account's transactions
    // with the opposite sign to fin's convention (e.g. Chase cards: purchase +).
    // Negate amount + base_amount in-place so matching and the insert both use
    // fin's convention.
    if (r.feed_negate_tx) {
      if (r.amount != null) r.amount = -Number(r.amount);
      if (r.base_amount != null) r.base_amount = -Number(r.base_amount);
    }
    // CR024 Phase 2: route by SnapTrade activity_type. Suppress net-zero plumbing
    // so it never promotes; income/transfer carry a COA category; review = null
    // category (PKO rows + unknown types → existing review-queue behavior).
    const cat = categorizeFidelityActivity(r.activity_type, r.trade_treatment, r.description);
    if (cat.action === 'suppress') { toSuppress.push(r.id); continue; }
    r._category = cat;
    promotable.push(r);
  }

  // Resolve the categorizer's COA leaf names → ids (DB-agnostic; fail loud if a
  // mapped name is missing so a renamed/absent category can't silently mis-book).
  const neededNames = [...new Set(promotable.map((r) => r._category.category).filter(Boolean))];
  const catIdByName = {};
  if (neededNames.length) {
    const cres = await db.query(`SELECT id, name FROM accounts WHERE name = ANY($1)`, [neededNames]);
    for (const row of cres.rows) catIdByName[row.name] = row.id;
    for (const n of neededNames) {
      if (catIdByName[n] == null) throw new Error(`promote: categorizer COA leaf not found: "${n}"`);
    }
  }

  let inserted = 0;
  let linked = 0;
  let suppressed = 0;
  let mirrored = 0;          // CR032: auto-offset legs created for core-cash sweeps
  let skippedDup = 0;        // CR036: manual rows already present in the ledger
  // CR059 §22 observability. skippedDupContent is the number the reconcile page
  // should never see move for no reason: a non-zero value means the feed
  // re-delivered rows we already hold, which is the signal that an upstream id
  // scheme changed. eventHashApplicable answers "is the older guard still doing
  // anything?" — it went to 0 for live rows at the cutover and nothing said so.
  let skippedDupContent = 0;
  let eventHashApplicable = 0;
  let eventHashSkips = 0;
  const contentClaimed = [];   // ledger ids already matched in THIS batch
  const mergedWithPsCount = {};
  const dedup = dedupEnabled();

  await db.transaction(async (client) => {
    // Mark net-zero plumbing rows suppressed so they never promote and aren't
    // re-evaluated on the next run.
    if (toSuppress.length) {
      await client.query(`UPDATE bankfeed_staging SET suppressed = TRUE WHERE id = ANY($1)`, [toSuppress]);
      suppressed = toSuppress.length;
    }

    for (const r of promotable) {
      let matchedTxId = null;
      // 'link' → stamp the bank-feed id onto an un-stamped PS row (CR022).
      // 'skip' → the row already exists in the ledger under another source
      //          (a live-feed row, a prior manual upload, or hand entry); mark
      //          the staging row promoted to it WITHOUT inserting or mutating it.
      let matchAction = null;

      // A fintable transaction id is `{provider_account_id}--{event_hash}`. The
      // PREFIX is not stable: it changes when a connection is re-consented, and
      // when an account is re-attributed upstream. The SUFFIX identifies the
      // event and survives both — the same Revolut top-up is on file under three
      // prefixes and one suffix. So a staged row whose suffix already sits on a
      // ledger transaction for this account is that event arriving under a new
      // id, never a second event.
      //
      // This is exact, so it runs ahead of — and independently of — the fuzzy
      // BANK_FEED_DEDUP_ENABLED matching below: turning that off means "do not
      // guess", not "import the same event twice". Compared with `right()` rather
      // than LIKE so the hash needs no wildcard escaping.
      //
      // IT ONLY APPLIES TO SHEET-ERA IDS, and used to say an id without `--` was
      // "a non-fintable source". That stopped being true at the CR059 cutover:
      // fintable's API serves opaque ULIDs (`tx_01KZCJS3WDXK…`) with no separator
      // and no component shared between two ids for the same event, so this guard
      // silently stopped applying to the live feed — nothing announced it, and
      // CR059 §22's 28 duplicate ledger rows walked straight past where it used to
      // stand. It is kept because ~776 Sheet-era ids remain in the ledger and it is
      // exact where it applies; what covers the API path is the content guard
      // below, which does not care what an id looks like. `usedEventHash` is
      // reported so "this guard is dormant" is a number on the summary rather than
      // something to rediscover.
      const sepAt = String(r.external_id || '').indexOf('--');
      if (sepAt > 0) {
        const eventHash = String(r.external_id).slice(sepAt + 2);
        const prior = (await client.query(`
          SELECT id FROM transactions
          WHERE account_id = $1
            AND bank_feed_external_id IS NOT NULL
            AND bank_feed_external_id <> $2
            AND right(bank_feed_external_id, length($3) + 2) = '--' || $3
          LIMIT 1
        `, [r.fin_account_id, r.external_id, eventHash])).rows[0];
        eventHashApplicable++;
        if (prior) { matchedTxId = prior.id; matchAction = 'skip'; eventHashSkips++; }
      }

      // CR059 §22 — THE CONTENT GUARD. The last line of defence against the same
      // transaction arriving under an id we have never seen, which is what every
      // other layer keys on:
      //
      //   staging (source, external_id) UNIQUE      — new id, no conflict
      //   ON CONFLICT (bank_feed_external_id)       — new id, no conflict
      //   promote_from_date                         — months older than the rows
      //   the event-hash guard above                — needs `--`; API ids have none
      //   findPsMatch below                         — queries `source='pocketsmith'
      //                                               AND bank_feed_external_id IS
      //                                               NULL`, so it structurally
      //                                               cannot see a FED twin
      //
      // No id-based guard can survive an upstream changing its id scheme, so this
      // one matches on content instead: same account, same date, same amount, same
      // description as a row the feed already put in the ledger.
      //
      // INTERCHANGEABLE ROWS, and why this is not a plain EXISTS. Two identical
      // same-day trades are ordinary on the Fidelity options account — CR059 §21
      // hit exactly that, and §22's forced sweep confirmed the two AMD -244.66 puts
      // on 2026-08-06 are genuinely two trades. So a candidate is CLAIMED once and
      // cannot match a second staged row: 2 held + 2 incoming skips both, 2 held +
      // 3 incoming skips two and inserts the third. Nothing is dropped and nothing
      // duplicates, whichever way round the pairing goes.
      //
      // EXACT DATE ONLY, deliberately. A tolerance window would also catch the
      // posted-vs-authorization shift (§13.2), but it is bank-feed's
      // boundaryCarryover that owns that case — it has the tolerance, and it
      // matches against its own store before fin ever sees the row. Widening here
      // buys little and costs the one failure that must not happen: a false match
      // SILENTLY DROPS a real transaction, while a missed one is a visible
      // duplicate on the reconcile page. Ambiguity resolves toward the duplicate,
      // the same bias boundaryCarryover is built on.
      //
      // Runs independently of BANK_FEED_DEDUP_ENABLED, like the guard above:
      // "do not guess" must not mean "import the same transaction twice". It also
      // deliberately does NOT inherit the transfer-mirror exclusion below — that
      // exclusion exists so a sweep is never LINKED to a PS row, and 8 of §22's 20
      // duplicates were core-sweep rows, each of which also minted a second
      // auto-offset mirror.
      if (!matchAction) {
        const twin = (await client.query(`
          SELECT id FROM transactions
          WHERE account_id = $1
            AND transaction_date = $2::date
            AND amount = $3
            AND bank_feed_external_id IS NOT NULL
            AND bank_feed_external_id <> $4
            AND upper(regexp_replace(btrim(coalesce(description1, '')), '\\s+', ' ', 'g'))
              = upper(regexp_replace(btrim(coalesce($5::text, '')), '\\s+', ' ', 'g'))
            AND NOT (id = ANY($6::bigint[]))
          ORDER BY id
          LIMIT 1
        `, [
          r.fin_account_id,
          r.transaction_date,
          r.amount,
          r.external_id,
          r.description || r.merchant || null,
          contentClaimed,
        ])).rows[0];
        if (twin) {
          matchedTxId = twin.id;
          matchAction = 'skip';
          contentClaimed.push(twin.id);
          skippedDupContent++;
        }
      }

      // CR032: core-sweep mirrors are synthetic net-zero plumbing — never link
      // them to a PS row; always insert so the offsetting mirror can be attached.
      if (!matchAction && dedup && r._category.action !== 'transfer-mirror') {
        if (r.staging_source === 'manual') {
          // CR036: a manual statement upload must import ONLY rows not already
          // present. Unlike the live-feed path (PS-only dedup), match against the
          // WHOLE ledger for this account so overlap with rows the feed delivered
          // before it went stale — or a prior upload — does not duplicate.
          const candidates = (await client.query(`
            SELECT id, account_id, amount, currency,
                   transaction_date::text AS transaction_date,
                   description1 AS description, source, bank_feed_external_id
            FROM transactions
            WHERE account_id = $1
              AND currency = $2
              AND transaction_date BETWEEN $3::date - 1 AND $3::date + 1
              -- CR107 P1: a reconcile adjustment is fin's own booking, not a bank
              -- row; matching against it would drop a real row of the same amount.
              AND source IS DISTINCT FROM 'reconcile_adjust'
          `, [r.fin_account_id, r.currency, r.transaction_date])).rows;

          const match = findPsMatch(
            { account_id: r.fin_account_id, amount: r.amount, currency: r.currency, transaction_date: r.transaction_date, description: r.description },
            candidates
          );
          if (match) {
            matchedTxId = match.id;
            // Preserve CR022 linking for an un-stamped PS row (lets a later feed
            // re-delivery dedup against it). Any other match — already-fed row,
            // prior manual row, hand entry — is a pure duplicate: skip it.
            matchAction = (match.source === 'pocketsmith' && !match.bank_feed_external_id) ? 'link' : 'skip';
          }
        } else {
          // Live-feed path — unchanged: link only to an un-stamped PS twin.
          const candidates = (await client.query(`
            SELECT id, account_id, amount, currency,
                   transaction_date::text AS transaction_date,
                   description1 AS description
            FROM transactions
            WHERE source = 'pocketsmith'
              AND account_id = $1
              AND currency = $2
              AND bank_feed_external_id IS NULL
              AND transaction_date BETWEEN $3::date - 1 AND $3::date + 1
          `, [r.fin_account_id, r.currency, r.transaction_date])).rows;

          const match = findPsMatch(
            { account_id: r.fin_account_id, amount: r.amount, currency: r.currency, transaction_date: r.transaction_date, description: r.description },
            candidates
          );
          if (match) { matchedTxId = match.id; matchAction = 'link'; }
        }
      }

      if (matchAction === 'skip') {
        // Duplicate of an existing ledger row — account for the staging row
        // without inserting a second copy or touching the existing row.
        await client.query(
          `UPDATE bankfeed_staging SET promoted_transaction_id = $2 WHERE id = $1`,
          [r.id, matchedTxId]
        );
        skippedDup++;
      } else if (matchAction === 'link') {
        // LINK: stamp the bank-feed external id onto the existing PS row.
        // NOTE: all writes use `client` (the transaction connection), never the
        // pool (staging.markPromoted), or the uncommitted INSERT below isn't
        // visible and the staging FK to transactions(id) fails.
        await client.query(
          `UPDATE transactions SET bank_feed_external_id = $2, updated_at = NOW() WHERE id = $1`,
          [matchedTxId, r.external_id]
        );
        await client.query(
          `UPDATE bankfeed_staging SET promoted_transaction_id = $2 WHERE id = $1`,
          [r.id, matchedTxId]
        );
        linked++;
        mergedWithPsCount[r.feed_account_external_id] = (mergedWithPsCount[r.feed_account_external_id] || 0) + 1;
      } else {
        // INSERT a new canonical bank-feed row (accepted=FALSE → review queue).
        // Prefer a staging-provided base_amount; otherwise convert to USD via FX
        // so the USD column + USD balance sheet reflect this row (CR022).
        const baseAmt = r.base_amount != null
          ? Number(r.base_amount)
          : await usdBaseAmount(client, r.amount, r.currency, r.transaction_date);
        // CR024 Phase 2: assign the categorizer's COA category at insert (income/
        // transfer). 'review' (PKO + unknown types) → NULL category = existing
        // review-queue behavior. All rows still land accepted=FALSE.
        const categoryId = r._category && r._category.category ? catIdByName[r._category.category] : null;
        // CR032: a core-cash sweep is deterministic net-zero plumbing — accept it
        // straight away (no review) and pair it with a mirror below. Everything
        // else still lands in the review queue (accepted=FALSE) as before.
        const isSweep = r._category.action === 'transfer-mirror';
        const ins = await client.query(`
          INSERT INTO transactions
            (transaction_date, description1, amount, currency, base_amount, base_currency,
             account_id, category_id, source, bank_feed_external_id, accepted)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '${SOURCE}', $9, $10)
          ON CONFLICT (bank_feed_external_id) WHERE bank_feed_external_id IS NOT NULL
          DO NOTHING
          RETURNING id
        `, [
          r.transaction_date,
          r.description || r.merchant || null,
          r.amount,
          r.currency,
          baseAmt,
          'USD',
          r.fin_account_id,
          categoryId,
          r.external_id,
          isSweep,
        ]);
        if (ins.rows[0]) {
          await client.query(
            `UPDATE bankfeed_staging SET promoted_transaction_id = $2 WHERE id = $1`,
            [r.id, ins.rows[0].id]
          );
          inserted++;
          // CLAIM WHAT THIS BATCH JUST CREATED. The content guard above claims a
          // candidate so two staged rows cannot consume one ledger row — but it
          // only ever claimed rows it SKIPPED against, never rows it inserted. So
          // its invariant held for `N held + M incoming` and broke for the case
          // with nothing held: of two identical rows arriving together under two
          // ids, the first inserted and the second matched the row the first had
          // just made, one transaction down and nothing on screen.
          //
          // Caixa EUR, 2026-09-08: CaixaBank charged `CERT. NO RESIDENCIA` twice,
          // the feed delivered both (tx_01M20HN8F0W0E9VN5A0PP5DG9M and
          // tx_01M20HN8EWZGCKH1E7E848AA64), and fin booked one — a EUR 30.25 drift
          // that then sat on the reconcile page every day, unfixable by re-running
          // promote, because on a second pass the twin is HELD and the guard skips
          // it again for the reason it was built to.
          //
          // This claims forward without weakening re-delivery cover: a row held
          // from an EARLIER run is still matchable, so §22's shape stays closed.
          // What changes is only the same-batch case, and it changes it in the
          // direction §22.7 chose on purpose — ambiguity resolves toward a VISIBLE
          // duplicate, never a silent drop. The old behaviour inverted that.
          contentClaimed.push(ins.rows[0].id);

          // CR032: inject the missing core-position counter-leg so the sweep
          // self-nets and never drifts the reconciled balance. source='auto-offset'
          // (no external_id) mirrors the manual-neutralize shape; accepted=TRUE.
          //
          // CR065: RECORD the pair, symmetrically, exactly as neutralize() does.
          // This is a pair like any other — the fact that promote makes it rather
          // than a click does not make it exempt. Left unrecorded, every sweep
          // would report as two unpaired legs on the reconcile page and the check
          // added for the double-claim would drown in its own false positives
          // within a day.
          if (isSweep) {
            const mirror = await client.query(`
              INSERT INTO transactions
                (transaction_date, description1, amount, currency, base_amount, base_currency,
                 account_id, category_id, source, accepted, paired_with_id)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'auto-offset', TRUE, $9)
              RETURNING id
            `, [
              r.transaction_date,
              r.description || r.merchant || null,
              -Number(r.amount),
              r.currency,
              -Number(baseAmt),
              'USD',
              r.fin_account_id,
              categoryId,
              ins.rows[0].id,
            ]);
            await client.query(
              `UPDATE transactions SET paired_with_id = $1 WHERE id = $2`,
              [mirror.rows[0].id, ins.rows[0].id]
            );
            mirrored++;
          }
        }
        // ON CONFLICT DO NOTHING → row already exists for this external_id; leave
        // staging unpromoted so a later reconcile can pick it up. (Shouldn't happen
        // in normal flow since staging marks promoted, but the partial-unique index
        // is a safety net against double-insert.)
      }
    }
  });

  const mergedTotal = Object.values(mergedWithPsCount).reduce((a, b) => a + b, 0);

  return {
    inserted,
    updated: 0,            // promote never re-touches an already-promoted row
    linked,
    suppressed,            // CR024 Phase 2: net-zero plumbing rows held back
    mirrored,              // CR032: auto-offset legs created for core-cash sweeps
    skippedDup,            // CR036: manual rows deduped against the existing ledger
    // CR059 §22. A non-zero skippedDupContent is not routine housekeeping — it is
    // the feed re-delivering transactions the ledger already holds, i.e. exactly
    // the condition that put 28 rows and +2,888.80 into prod. Surfaced so it can
    // be watched rather than inferred after the fact.
    skippedDupContent,
    eventHashApplicable,   // rows whose id still carries a `--` event hash (0 = dormant)
    eventHashSkips,
    skipped: 0,
    protectedCount: 0,
    mergedWithPsCount,
    mergedTotal,
    ignoredAccounts: Array.from(ignoredAccounts),
    unmappedAccounts: Array.from(unmappedAccounts),
    unmappedCategories: [],          // shape parity with PS summary
    total: inserted + linked,
  };
}

/** Stamp sync_metadata so the UI can show when fin last pulled bank-feed. */
async function recordSync(status, count) {
  await db.query(
    `UPDATE sync_metadata
       SET last_sync_at = NOW(), last_sync_status = $1, last_sync_count = $2
     WHERE sync_type = 'bank_feed_transactions'`,
    [status, count]
  );
}

/** Full pipeline: ingest then promote. Mirrors the PS {ingest, sync} response. */
async function refresh({ sinceDays = 14, since } = {}) {
  try {
    const ingestResult = await ingest({ sinceDays, since });
    const sync = await promote();
    await recordSync('success', (sync.inserted || 0) + (sync.linked || 0));
    return { ingest: ingestResult, sync };
  } catch (err) {
    // best-effort status stamp; don't mask the original error
    try { await recordSync('error', 0); } catch { /* ignore */ }
    throw err;
  }
}

module.exports = {
  refresh,
  ingest,
  ingestBalances,
  ingestRecentBalances,
  syncUpstream,
  promote,
  buildAccountIdToUuid,
  dedupEnabled,
  _isoDaysAgo: isoDaysAgo,
};
