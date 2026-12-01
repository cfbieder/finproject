/**
 * Bank-feed ↔ PocketSmith reconciliation (CR022 §G trust signal).
 *
 * The promote-time `merged_with_ps_count` proves bank-feed rows aren't inventing
 * duplicates — but it is BLIND to the dangerous failure mode: transactions PS
 * has that bank-feed MISSED. Those PS rows just promote normally and nothing
 * flags them. This query surfaces that gap per account so the ≥1-month parallel
 * run has a real "no data-quality regressions" gate before PS removal.
 *
 * Per mapped + un-ignored bank-feed account, over a window, three buckets:
 *   matched         — PS rows covered by bank-feed (linked via bank_feed_external_id
 *                     OR having a distinct bank-feed twin on the match key)
 *   ps_only         — PS rows with NO bank-feed coverage  ← the regression signal
 *   bank_feed_only  — bank-feed rows with no PS twin (usually bank-feed being
 *                     more complete; informational)
 *
 * Match key mirrors findPsMatch: (account_id, ABS(amount), currency) within ±1 day.
 * A clean parallel run trends ps_only → 0 for every account.
 */

const db = require('../db');
const { rateAsOf } = require('../services/fx');

/**
 * @param {object} opts
 * @param {number} [opts.sinceDays=30] window size in days (by transaction_date)
 * @returns {Promise<{since: string, accounts: Array}>}
 */
async function reconcile({ sinceDays = 30 } = {}) {
  // Window lower bound as a YYYY-MM-DD string (computed in SQL to stay TZ-stable).
  const sql = `
    WITH win AS (
      SELECT (CURRENT_DATE - ($1::int))::date AS since
    ),
    -- mapped, un-ignored bank-feed accounts STILL in PS↔bank-feed parallel run.
    -- An account with a cutoff (promote_from_date) is already cut over — the feed
    -- owns it from the cutoff on — so PS↔bank-feed row-matching is meaningless for
    -- it (its PS rows are pre-cutoff history, not "missed" by the feed). Excluding
    -- cutoff accounts scopes this gate (and total_ps_only) to genuinely-parallel
    -- accounts (CR023); the panel depopulates as accounts are cut over.
    mapped AS (
      SELECT m.external_name AS feed_uuid, m.account_id
      FROM account_source_mappings m
      WHERE m.source = 'bank-feed' AND m.ignored IS NOT TRUE AND m.account_id IS NOT NULL
        AND m.promote_from_date IS NULL
    ),
    ps AS (
      SELECT t.id, t.account_id, t.amount, t.currency, t.transaction_date, t.bank_feed_external_id
      FROM transactions t, win
      WHERE t.source = 'pocketsmith'
        AND t.transaction_date >= win.since
        AND t.account_id IN (SELECT account_id FROM mapped)
    ),
    bf AS (
      SELECT t.id, t.account_id, t.amount, t.currency, t.transaction_date
      FROM transactions t, win
      WHERE t.source = 'bank-feed'
        AND t.transaction_date >= win.since
        AND t.account_id IN (SELECT account_id FROM mapped)
    ),
    -- a PS row is "covered" if it was linked, OR a distinct bank-feed row matches
    -- it on the dedup key within ±1 day.
    ps_classified AS (
      SELECT ps.account_id,
             CASE
               WHEN ps.bank_feed_external_id IS NOT NULL THEN 'matched'
               WHEN EXISTS (
                 SELECT 1 FROM bf
                 WHERE bf.account_id = ps.account_id
                   AND bf.currency = ps.currency
                   AND ROUND(ABS(bf.amount), 2) = ROUND(ABS(ps.amount), 2)
                   AND ABS(bf.transaction_date - ps.transaction_date) <= 1
               ) THEN 'matched'
               ELSE 'ps_only'
             END AS bucket
      FROM ps
    ),
    -- a bank-feed row is "bank_feed_only" if no PS row matches it on the key.
    bf_only AS (
      SELECT bf.account_id
      FROM bf
      WHERE NOT EXISTS (
        SELECT 1 FROM ps
        WHERE ps.account_id = bf.account_id
          AND ps.currency = bf.currency
          AND ROUND(ABS(ps.amount), 2) = ROUND(ABS(bf.amount), 2)
          AND ABS(ps.transaction_date - bf.transaction_date) <= 1
      )
    )
    SELECT
      m.feed_uuid,
      m.account_id,
      a.name AS account_name,
      COALESCE(SUM(CASE WHEN c.bucket = 'matched' THEN 1 ELSE 0 END), 0)::int AS matched,
      COALESCE(SUM(CASE WHEN c.bucket = 'ps_only' THEN 1 ELSE 0 END), 0)::int AS ps_only,
      (SELECT COUNT(*)::int FROM bf_only WHERE bf_only.account_id = m.account_id) AS bank_feed_only
    FROM mapped m
    JOIN accounts a ON a.id = m.account_id
    LEFT JOIN ps_classified c ON c.account_id = m.account_id
    GROUP BY m.feed_uuid, m.account_id, a.name
    ORDER BY ps_only DESC, a.name
  `;
  const { rows } = await db.query(sql, [sinceDays]);
  const sinceRow = await db.query(`SELECT (CURRENT_DATE - ($1::int))::date::text AS since`, [sinceDays]);

  return {
    since: sinceRow.rows[0].since,
    sinceDays,
    accounts: rows,
    // a clean parallel run has total_ps_only === 0
    total_ps_only: rows.reduce((s, r) => s + r.ps_only, 0),
  };
}

/**
 * Bank-balance reconciliation (CR023 §4.C — the live cutover gate now PS is off).
 *
 * Per mapped + un-ignored bank-feed account: fin's COMPUTED balance
 * (`opening_balance + Σ(amount)`, all sources) vs the bank's reported balance
 * (latest `bankfeed_balances` ≤ asOf). This is a DIFFERENT comparison from
 * `reconcile()` above (which counts PS-vs-bank-feed row coverage) — it is the
 * money-level "does fin agree with the bank?" signal that drives the
 * source-aware calibrate / MTM action.
 *
 * Sign convention: fin stores liabilities negative; the feed reports the
 * positive amount owed. So the reconciled target is `expected = -feed` for
 * liabilities, `feed` for assets. `drift = computed - expected`.
 *
 * Read-only. Brokerage accounts flagged `balance_from_feed` will show a large
 * drift by design — that is the un-booked market move the MTM entry recognizes;
 * the read-override hides it on the balance sheet, this surfaces it here.
 *
 * @param {object} opts
 * @param {string} [opts.asOf] YYYY-MM-DD; defaults to today (CURRENT_DATE).
 * @param {number} [opts.tolerance=0.01] |drift| below this counts as reconciled.
 * @returns {Promise<{asOf: string, accounts: Array, total_unreconciled: number}>}
 */
async function balanceReconcile({ asOf = null, tolerance = 0.01 } = {}) {
  const sql = `
    WITH mapped AS (
      SELECT m.external_name AS feed_uuid, m.account_id,
             m.balance_from_feed, m.promote_from_date, m.trade_treatment, m.reconcile_mode,
             m.feed_sign, m.feed_negate_tx, m.accrual_category_id
      FROM account_source_mappings m
      WHERE m.source = 'bank-feed' AND m.ignored IS NOT TRUE AND m.account_id IS NOT NULL
    ),
    computed AS (
      -- CR087 P1: the ACCOUNT's own currency, distinct from the feed's. They
      -- agree on every live mapping today, and where they do not that is a real
      -- finding rather than a display problem -- see currency_mismatch below.
      SELECT a.id AS account_id, a.name, a.account_type, a.currency AS account_currency,
             ROUND(a.opening_balance + COALESCE(SUM(t.amount), 0), 2) AS computed_balance
      FROM accounts a
      LEFT JOIN transactions t ON t.account_id = a.id
      WHERE a.id IN (SELECT account_id FROM mapped)
      GROUP BY a.id, a.name, a.account_type, a.currency, a.opening_balance
    ),
    -- CR065: the unpaired-leg check. A neutralized securities trade is two rows
    -- that cancel; paired_with_id records which two. An ACCEPTED row in the
    -- neutralize category with no partner is therefore a leg whose counter-leg
    -- went missing — a 1:1 error in the account balance, and one otherwise
    -- indistinguishable from an un-booked market move. It is what would have
    -- caught the 2026-07-30 double-claim the day it happened, instead of five
    -- days later via a $107,830.71 drift.
    --
    -- Bounded to id > watermark (migration 053) because pairing was only
    -- RECORDED from that migration forward: pre-CR065 pair-path neutralizes left
    -- no trace, and this category has also carried genuine CROSS-account
    -- transfers, whose counter-leg legitimately sits in another account. Without
    -- the bound this reports ~1,800 legacy legs across five accounts and becomes
    -- a permanent red number nobody reads. A missing watermark key (never
    -- migrated) yields NULL and matches nothing, which fails quiet rather than
    -- loud-and-wrong; a fresh DB stores 0 and checks everything.
    sec_transfer AS (
      SELECT t.account_id,
             COUNT(*) AS unpaired_legs,
             ROUND(SUM(t.amount), 2) AS imbalance
      FROM transactions t
      JOIN accounts cat ON cat.id = t.category_id AND cat.name = 'Transfer - Securities Trades'
      WHERE t.account_id IN (SELECT account_id FROM mapped)
        AND t.accepted = TRUE
        AND t.paired_with_id IS NULL
        AND t.id > (SELECT (value #>> '{}')::bigint FROM app_data WHERE key = 'cr065_pairing_since_tx_id')
      GROUP BY t.account_id
    ),
    feed AS (
      -- CR035: feed_synced_at = the upstream connection's real last-sync time
      -- (source_synced_at, from fintable's "⚡ Last Update"), NOT fetched_at (fin's
      -- own daily poll) — so a stale feed reads "synced N days ago", not "today".
      SELECT m.account_id, bb.balance AS feed_balance, bb.balance_date AS feed_date,
             bb.source_synced_at AS feed_synced_at, bb.currency
      FROM mapped m
      LEFT JOIN LATERAL (
        SELECT balance, balance_date, source_synced_at, currency
        FROM bankfeed_balances b
        WHERE b.feed_account_external_id = m.feed_uuid
          AND b.balance_date <= COALESCE($1::date, CURRENT_DATE)
        ORDER BY b.balance_date DESC
        LIMIT 1
      ) bb ON TRUE
    )
    SELECT
      c.account_id, c.name, c.account_type, c.computed_balance, c.account_currency,
      m.feed_uuid AS feed_external_id,
      ROUND(f.feed_balance, 2) AS feed_balance,
      f.feed_date::text AS feed_date,
      f.feed_synced_at::text AS feed_synced_at,
      f.currency,
      m.balance_from_feed, m.promote_from_date::text AS promote_from_date, m.trade_treatment, m.reconcile_mode,
      m.feed_sign, m.feed_negate_tx, m.accrual_category_id,
      -- CR080: the category an accrue-mode account's yield books to, for display.
      (SELECT ac.name FROM accounts ac WHERE ac.id = m.accrual_category_id) AS accrual_category_name,
      -- CR107 P1: the category *book to a category* last used on this account.
      (SELECT a2.reconcile_offset_category_id FROM accounts a2 WHERE a2.id = c.account_id) AS offset_category_id,
      -- The latest month-end MTM mark on/before the as-of date, and the latest COMPLETED
      -- month-end. A brokerage row is reconciled by an MTM entry, not by re-anchoring, so
      -- "Last calibrated" never shows it; these let the page say when it was last marked and
      -- treat a row marked at the latest month-end as current, not as work.
      (SELECT t.transaction_date::text FROM transactions t
        WHERE t.account_id = c.account_id AND t.source = 'mtm'
          AND t.transaction_date <= COALESCE($1::date, CURRENT_DATE)
        ORDER BY t.transaction_date DESC, t.id DESC LIMIT 1) AS last_mtm_date,
      (SELECT ROUND(t.amount, 2) FROM transactions t
        WHERE t.account_id = c.account_id AND t.source = 'mtm'
          AND t.transaction_date <= COALESCE($1::date, CURRENT_DATE)
        ORDER BY t.transaction_date DESC, t.id DESC LIMIT 1) AS last_mtm_amount,
      (date_trunc('month', COALESCE($1::date, CURRENT_DATE)) - INTERVAL '1 day')::date::text AS last_month_end,
      -- feed_sign converts the feed's reported balance into fin's stored sign.
      -- NULL → account_type heuristic (liability -1, asset +1) = pre-029 behavior.
      ROUND(f.feed_balance * COALESCE(m.feed_sign, CASE WHEN c.account_type = 'liability' THEN -1 ELSE 1 END), 2) AS expected_balance,
      CASE WHEN f.feed_balance IS NULL THEN NULL
           ELSE ROUND(c.computed_balance
                - f.feed_balance * COALESCE(m.feed_sign, CASE WHEN c.account_type = 'liability' THEN -1 ELSE 1 END), 2)
      END AS drift,
      COALESCE(st.imbalance, 0) AS transfer_imbalance,
      COALESCE(st.unpaired_legs, 0) AS transfer_unpaired_legs,
    -- CR087 P0a: when this account's opening_balance was last re-anchored, and
    -- by how much. Sourced from audit_log (migration 074's trigger), NOT from
    -- accounts.last_calibrated_at — that column has been stale since 2026-06-03
    -- and nothing writes it; 074 COMMENTs it as superseded for the same reason.
    -- The trail starts empty and fills forward, so NULL here means "not since
    -- 074", not "never calibrated". The UI must say so.
    (SELECT al.created_at::text FROM audit_log al
      WHERE al.table_name = 'accounts' AND al.record_id = c.account_id
        AND al.action = 'opening_balance'
      ORDER BY al.id DESC LIMIT 1) AS last_calibrated_at,
    (SELECT (al.new_values->>'delta') FROM audit_log al
      WHERE al.table_name = 'accounts' AND al.record_id = c.account_id
        AND al.action = 'opening_balance'
      ORDER BY al.id DESC LIMIT 1) AS last_calibrated_delta,
    (SELECT COUNT(*) FROM audit_log al
      WHERE al.table_name = 'accounts' AND al.record_id = c.account_id
        AND al.action = 'opening_balance'
        AND al.created_at >= NOW() - INTERVAL '90 days') AS calibrations_90d
    FROM computed c
    JOIN mapped m ON m.account_id = c.account_id
    LEFT JOIN feed f ON f.account_id = c.account_id
    LEFT JOIN sec_transfer st ON st.account_id = c.account_id
  `;
  const { rows } = await db.query(sql, [asOf]);
  const asOfRow = await db.query(`SELECT COALESCE($1::date, CURRENT_DATE)::text AS as_of`, [asOf]);

  const accounts = rows
    .map((r) => ({
      ...r,
      computed_balance: r.computed_balance != null ? Number(r.computed_balance) : null,
      feed_balance: r.feed_balance != null ? Number(r.feed_balance) : null,
      expected_balance: r.expected_balance != null ? Number(r.expected_balance) : null,
      drift: r.drift != null ? Number(r.drift) : null,
      balance_from_feed: r.balance_from_feed === true,
      // reconciled is undefined when there is no feed balance to compare against
      reconciled: r.drift == null ? null : Math.abs(Number(r.drift)) < tolerance,
      // CR065: unlike `drift`, this needs no feed balance and admits no benign
      // reading — a securities-transfer leg without its counter-leg is always an
      // error, so it is reported on its own terms rather than folded into drift.
      // Keyed off the LEG COUNT, not the amount: two unpaired legs that happen to
      // cancel are still two errors, and a zero sum must not read as healthy.
      transfer_imbalance: Number(r.transfer_imbalance || 0),
      transfer_unpaired_legs: Number(r.transfer_unpaired_legs || 0),
      transfer_balanced: Number(r.transfer_unpaired_legs || 0) === 0,
      // CR087 P0a. `last_calibrated_at` NULL = no re-anchor recorded since
      // migration 074, which is not the same as never — say that, don't imply it.
      last_calibrated_delta:
        r.last_calibrated_delta != null ? Number(r.last_calibrated_delta) : null,
      calibrations_90d: Number(r.calibrations_90d || 0),
      last_mtm_amount: r.last_mtm_amount != null ? Number(r.last_mtm_amount) : null,
      // An MTM row marked at (or after) the latest completed month-end is CURRENT: its drift is
      // activity since that mark, which the next month-end's mark recognizes. `reconciled` stays
      // drift-only — the drift is real — but such a row is not counted as unreconciled work.
      // The date is the mark's, so the page can say "current to 2026-10-31".
      mtm_current_to:
        r.reconcile_mode === 'mtm' && r.last_mtm_date && r.last_mtm_date >= r.last_month_end
          ? r.last_mtm_date : null,
      // CR087 P1 — the currency the figures on this row are IN.
      //
      // `f.currency` is the FEED's; `account_currency` is fin's own. They agree
      // on every live mapping today, so the display value coalesces — but where
      // they disagree that is a REAL finding, not a formatting choice: it is the
      // actuals-side twin of the forecast's R11 rule (a module whose currency
      // disagrees with its account), the one shape no balance check can see,
      // because the values agree and are simply in different units. §5 kept
      // exactly this rule and dropped the noisy ones.
      currency: r.currency || r.account_currency || null,
      account_currency: r.account_currency || null,
      feed_currency: r.currency || null,
      currency_mismatch:
        Boolean(r.currency) && Boolean(r.account_currency) && r.currency !== r.account_currency,
    }));

  // SPLIT-FUNDED CARD PAYMENTS (2026-10-01). When a Wise currency balance cannot
  // cover a card payment, Wise funds the shortfall from another currency — and
  // the feed books the FULL amount on the paying currency AND the converted part
  // on the funding one, under the same `CARD-<n>` id. The shortfall is counted
  // twice: WISE - EUR sat 45.85 adrift from 2026-09-21, and in accrue mode no
  // reconcile can clear it (the rate guard rightly refuses a 45.85 "yield").
  // Name the pair so the drift explains itself; the repair is an adjusting row
  // on the PAYING account — the one in the card's face currency ("Card
  // transaction of 54.10 EUR"); the funding side's converted row is correct.
  // A manual row on the paying account naming the CARD id marks it repaired.
  // Anchored on ^CARD-, which skips "Wise Charges for:".
  const { rows: splits } = await db.query(`
    WITH c AS (
      SELECT t.id, t.account_id, a.name AS account_name, t.transaction_date::text AS date,
             t.amount::float AS amount, t.currency,
             substring(s.description FROM '^CARD-([0-9]+)') AS card,
             substring(s.description FROM 'Card transaction of [0-9.,]+ ([A-Z]{3})') AS face_currency
        FROM transactions t
        JOIN bankfeed_staging s ON s.promoted_transaction_id = t.id
        JOIN accounts a ON a.id = t.account_id
       WHERE t.transaction_date >= COALESCE($1::date, CURRENT_DATE) - 60
         AND s.description ~ '^CARD-[0-9]+'
    )
    SELECT c1.account_id, c1.card, c1.date, c1.id, c1.amount, c1.currency,
           c2.account_name AS other_account, c2.id AS other_id,
           c2.amount AS other_amount, c2.currency AS other_currency
      FROM c c1 JOIN c c2 ON c1.card = c2.card AND c1.account_id <> c2.account_id
     WHERE c1.currency = c1.face_currency AND c2.currency <> c1.face_currency
       AND NOT EXISTS (
         SELECT 1 FROM transactions x
          WHERE x.account_id = c1.account_id AND x.source = 'manual'
            AND x.description1 ~ ('CARD-' || c1.card || '([^0-9]|$)'))
     ORDER BY c1.date, c1.card`, [asOf]);
  for (const a of accounts) {
    a.split_card_payments = splits
      .filter((r) => r.account_id === a.account_id)
      .map(({ account_id: _ignored, ...rest }) => rest);
  }

  // CR087 P1 — SORT THE QUEUE ON USD-EQUIVALENT DRIFT.
  //
  // ⚠️ It sorted on raw |drift| across currencies, so a 5,000 PLN drift
  // outranked a $3,000 USD one and the runbook worked the queue in the wrong
  // order. 10 of the 20 live calibrate accounts are non-USD (PLN 7 · EUR 3),
  // so this is half the queue, not an edge case.
  //
  // Uses the SHARED fx helper, which returns null rather than silently falling
  // back to 1 — a 1:1 fallback on an unknown currency is the defect CR087 §8
  // records on the actuals side of reports.js. A row we cannot convert keeps its
  // native magnitude for ordering and says so, rather than being ranked on a
  // number that is not money.
  const asOfText = asOfRow.rows[0].as_of;
  const rates = new Map();
  for (const a of accounts) {
    const ccy = a.currency || 'USD';
    if (!rates.has(ccy)) rates.set(ccy, await rateAsOf(db, ccy, asOfText));
  }
  for (const a of accounts) {
    const rate = rates.get(a.currency || 'USD');
    a.drift_usd = a.drift != null && rate != null ? Math.round(a.drift * rate * 100) / 100 : null;
    a.drift_usd_known = a.drift == null || rate != null;
  }
  accounts.sort(
    (a, b) =>
      Math.abs(b.drift_usd ?? b.drift ?? 0) - Math.abs(a.drift_usd ?? a.drift ?? 0)
  );

  return {
    asOf: asOfRow.rows[0].as_of,
    tolerance,
    accounts,
    total_unreconciled: accounts.filter((a) => a.reconciled === false && !a.mtm_current_to).length,
    total_transfer_imbalanced: accounts.filter((a) => a.transfer_balanced === false).length,
  };
}

module.exports = { reconcile, balanceReconcile };
