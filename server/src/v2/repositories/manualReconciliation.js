/**
 * Manual balance reconciliation (CR033) — the non-fed analog of
 * bankFeedReconciliation.balanceReconcile (CR023 §4.C).
 *
 * Per balance-sheet account that has NO active bank feed: fin's COMPUTED balance
 * vs the latest balance the user has typed in (`manual_balances`, latest ≤ asOf),
 * BOTH ON THE TYPED BALANCE'S OWN DATE.
 *
 * ⚠️ CR107 P0: `computed` used to be `opening_balance + Σ ALL tx` — no date cut-off
 * and no opening-balance window — compared against a figure typed for, say, 09/30.
 * Every transaction after the typed date then showed as drift (CVC Fund VIII's
 * whole 4,580.01 "gap" was post-09/30 activity) and Reconcile booked it. The
 * comparison date is now the typed date (`comparison_date`); activity after it is
 * reported separately (`tx_after_count` / `tx_after_sum`, up to today — future-
 * dated rows exist) and is never part of the drift. With no typed balance the row
 * shows today's computed balance and no drift. The window is the same one every
 * balance read uses (transaction_date >= opening_balance_date), so this figure
 * and the engine's (reconcileManual.js) are one base. This drives the same source-aware
 * calibrate / MTM "Reconcile" action the feed page uses, except the comparison
 * target is hand-entered rather than fed.
 *
 * Sign convention: unlike the feed (whose external format forces a per-mapping
 * `feed_sign`), the manual figure is the user's own — they type it in fin's
 * stored convention (assets +, liabilities −, i.e. the same number the Computed
 * column shows). So `expected = entered` directly, `drift = computed − expected`,
 * no sign normalization.
 *
 * "No active bank feed" = no account_source_mappings row with source='bank-feed',
 * ignored IS NOT TRUE, account_id IS NOT NULL (the exact complement of the feed
 * page's account set). Read-only.
 *
 * @param {object} opts
 * @param {string} [opts.asOf] YYYY-MM-DD; defaults to today (CURRENT_DATE).
 * @param {number} [opts.tolerance=0.01] |drift| below this counts as reconciled.
 * @returns {Promise<{asOf: string, tolerance: number, accounts: Array, total_unreconciled: number}>}
 */

const db = require('../db');
const { rateAsOf } = require('../services/fx');

async function manualBalanceReconcile({ asOf = null, tolerance = 0.01 } = {}) {
  const sql = `
    WITH fed AS (
      -- accounts owned by a live bank feed — EXCLUDED from manual calibration.
      SELECT DISTINCT account_id
      FROM account_source_mappings
      WHERE source = 'bank-feed' AND ignored IS NOT TRUE AND account_id IS NOT NULL
    ),
    eligible AS (
      -- final leaves only: a parent/container account (one that has children) is
      -- an aggregation node, not something you calibrate directly. Active only.
      SELECT a.id AS account_id, a.name, a.account_type, a.currency,
             a.opening_balance, a.opening_balance_date,
             a.manual_reconcile_mode, a.manual_holdings_enabled,
             a.reconcile_offset_category_id
      FROM accounts a
      WHERE a.section = 'balance_sheet'
        AND a.is_active = TRUE
        AND NOT EXISTS (SELECT 1 FROM accounts ch WHERE ch.parent_id = a.id)
        AND a.id NOT IN (SELECT account_id FROM fed)
    ),
    entered AS (
      SELECT e.account_id, mb.balance AS entered_balance,
             mb.balance_date AS entered_date, mb.currency AS entered_currency,
             mb.note
      FROM eligible e
      LEFT JOIN LATERAL (
        SELECT balance, balance_date, currency, note
        FROM manual_balances b
        WHERE b.account_id = e.account_id
          AND b.balance_date <= COALESCE($1::date, CURRENT_DATE)
        ORDER BY b.balance_date DESC
        LIMIT 1
      ) mb ON TRUE
    ),
    computed AS (
      -- fin's balance ON the comparison date: the typed balance's date, or today
      -- when nothing has been typed. Same window as every balance read.
      SELECT e.account_id,
             COALESCE(en.entered_date, $1::date, CURRENT_DATE) AS comparison_date,
             ROUND(e.opening_balance + COALESCE(SUM(t.amount) FILTER (
               WHERE t.transaction_date <= COALESCE(en.entered_date, $1::date, CURRENT_DATE)), 0), 2)
               AS computed_balance,
             COUNT(t.id) FILTER (
               WHERE en.entered_date IS NOT NULL
                 AND t.transaction_date > en.entered_date
                 AND t.transaction_date <= CURRENT_DATE) AS tx_after_count,
             ROUND(COALESCE(SUM(t.amount) FILTER (
               WHERE en.entered_date IS NOT NULL
                 AND t.transaction_date > en.entered_date
                 AND t.transaction_date <= CURRENT_DATE), 0), 2) AS tx_after_sum
      FROM eligible e
      LEFT JOIN entered en ON en.account_id = e.account_id
      LEFT JOIN transactions t ON t.account_id = e.account_id
                              AND t.transaction_date >= e.opening_balance_date
      GROUP BY e.account_id, e.opening_balance, en.entered_date
    )
    SELECT
      e.account_id, e.name, e.account_type, e.currency,
      e.manual_reconcile_mode AS reconcile_mode,
      -- CR097: valued by its holdings register — the row's direct writes are refused.
      e.manual_holdings_enabled AS holdings_enabled,
      -- CR107 P1: the category *book to a category* last used on this account.
      e.reconcile_offset_category_id AS offset_category_id,
      -- the plug half of computed_balance, so the UI can offer "Reset opening"
      -- only where there is something to reset.
      ROUND(e.opening_balance, 2) AS opening_balance,
      c.computed_balance,
      c.comparison_date::text AS comparison_date,
      c.tx_after_count::int AS tx_after_count,
      c.tx_after_sum,
      ROUND(en.entered_balance, 2) AS entered_balance,
      en.entered_date::text AS entered_date,
      en.note AS entered_note,
      -- expected = entered (fin convention, no sign normalization); drift only
      -- when a balance has been entered.
      ROUND(en.entered_balance, 2) AS expected_balance,
      CASE WHEN en.entered_balance IS NULL THEN NULL
           ELSE ROUND(c.computed_balance - en.entered_balance, 2)
      END AS drift
    FROM eligible e
    JOIN computed c ON c.account_id = e.account_id
    LEFT JOIN entered en ON en.account_id = e.account_id
  `;
  const { rows } = await db.query(sql, [asOf]);
  const asOfRow = await db.query(`SELECT COALESCE($1::date, CURRENT_DATE)::text AS as_of`, [asOf]);

  const accounts = rows
    .map((r) => ({
      ...r,
      opening_balance: r.opening_balance != null ? Number(r.opening_balance) : null,
      computed_balance: r.computed_balance != null ? Number(r.computed_balance) : null,
      tx_after_sum: r.tx_after_sum != null ? Number(r.tx_after_sum) : 0,
      entered_balance: r.entered_balance != null ? Number(r.entered_balance) : null,
      expected_balance: r.expected_balance != null ? Number(r.expected_balance) : null,
      drift: r.drift != null ? Number(r.drift) : null,
      // reconciled is null when no current balance has been entered yet (pending)
      reconciled: r.drift == null ? null : Math.abs(Number(r.drift)) < tolerance,
    }));

  // CR107 P3a — rank by the USD-equivalent gap, not the raw number: a PLN row was
  // outranking USD rows by magnitude alone. Same shared helper and the same rule
  // as the bank-feed list: a currency it cannot convert yields null (never 1:1),
  // and such a row keeps its native magnitude for ordering and says so.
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
  // pending (no entry) sinks to the bottom; otherwise largest USD gap first.
  accounts.sort((a, b) => {
    const ap = a.drift == null ? 1 : 0;
    const bp = b.drift == null ? 1 : 0;
    if (ap !== bp) return ap - bp;
    return Math.abs(b.drift_usd ?? b.drift ?? 0) - Math.abs(a.drift_usd ?? a.drift ?? 0);
  });

  return {
    asOf: asOfRow.rows[0].as_of,
    tolerance,
    accounts,
    total_unreconciled: accounts.filter((a) => a.reconciled === false).length,
  };
}

module.exports = { manualBalanceReconcile };
