'use strict';

const { sumWithinBalanceWindow, BALANCE_WINDOW_FLOOR_SQL } = require('./openingBalanceWindow');
/**
 * reconcileManual.js — CR033 manual (non-fed) reconciliation engine.
 *
 * The non-fed twin of reconcileToFeed.js (CR023). Reconciles ONE balance-sheet
 * account that has NO bank feed to a CURRENT balance the user typed in
 * (`manual_balances`), the way that account is configured
 * (`accounts.manual_reconcile_mode`):
 *
 *   'mtm' (brokerage) — post/refresh a month-end Unrealized-G/L (category 88,
 *     source='mtm') adjustment = entered(monthEnd) − computed(monthEnd). Same
 *     cat-88 audit trail and 15%-phantom-gain guard as the feed path.
 *
 *   'calibrate' (cash) — re-anchor opening_balance = entered − Σtx so the
 *     computed balance equals the entered figure.
 *
 * Deliberately a PARALLEL module to reconcileToFeed.js (not a shared refactor):
 * the live CR023 feed path stays untouched. The only material differences are
 * the balance source (manual_balances, not bankfeed_balances) and the sign
 * convention — the manual figure is already in fin's stored convention, so
 * `expected = entered` with no feed_sign normalization.
 *
 * Idempotent ('mtm' deletes this month's prior mtm row before recomputing) and
 * atomic (one db.transaction). The action is MANUAL (button) — never on a cron.
 */

const db = require('../db');
const AppError = require('../utils/AppError');
const { usdBaseAmount } = require('./fx');
const { bookAdjustment } = require('./reconcileAdjust');

const UNREALIZED_GL_CATEGORY_ID = 88; // accounts.id "Unrealized G/L" (expense)
const MTM_SOURCE = 'mtm';
const MTM_DESCRIPTION = 'Unrealized G/L (manual MTM)';
const TOLERANCE = 0.01;
// Same guard as reconcileToFeed: an MTM this large a share of the entered value
// almost certainly means basis was never anchored — block apply unless forced.
const MTM_IMPLAUSIBLE_PCT = 0.15;

/**
 * Upsert the user-entered current balance for a non-fed account. Stored in fin's
 * signed convention (assets +, liabilities −). Last-write-per-date wins.
 * @param {number} accountId
 * @param {object} opts
 * @param {number} opts.balance signed current balance
 * @param {string|null} [opts.balanceDate] YYYY-MM-DD; defaults to today.
 * @param {string|null} [opts.note]
 * @returns {Promise<object>} the stored row
 */
async function setManualBalance(accountId, opts = {}) {
  await assertNotRegisterManaged(db, accountId);
  return setManualBalanceTx(db, accountId, opts);
}

/**
 * CR097 — refuse a direct write to an account whose balance the holdings register
 * owns. The register is then the ONLY writer of its manual_balances and marks; a
 * typed figure, a calibrate re-anchor or a reconcile at another date would make
 * the ledger and the register disagree. The register itself writes through the
 * client-accepting internals below, which skip this check by construction.
 */
async function assertNotRegisterManaged(querier, accountId) {
  const r = (await querier.query(
    `SELECT manual_holdings_enabled FROM accounts WHERE id = $1`, [accountId]
  )).rows[0];
  if (r && r.manual_holdings_enabled) {
    throw AppError.badRequest(
      `account ${accountId} is valued by its holdings register — save a valuation there, ` +
      'or disable the register first'
    );
  }
}

/**
 * setManualBalance on a caller's client (CR097 §5.1): the register writes the
 * balance inside the same transaction as its snapshot and MTM row, which a write
 * through the pool could not see. No register guard — callers own that.
 */
async function setManualBalanceTx(client, accountId, { balance, balanceDate = null, note = null } = {}) {
  if (balance == null || !Number.isFinite(Number(balance))) {
    throw new Error('balance must be a finite number');
  }
  const acct = (await client.query(
    `SELECT id, currency, section FROM accounts WHERE id = $1`, [accountId]
  )).rows[0];
  if (!acct) throw new Error(`account ${accountId} not found`);
  if (acct.section !== 'balance_sheet') {
    throw new Error(`account ${accountId} is not a balance-sheet account`);
  }
  const fed = (await client.query(
    `SELECT 1 FROM account_source_mappings
     WHERE source = 'bank-feed' AND account_id = $1 AND ignored IS NOT TRUE LIMIT 1`,
    [accountId]
  )).rows[0];
  if (fed) throw new Error(`account ${accountId} is on a bank feed — use Balance Calibration`);

  const r = await client.query(
    `INSERT INTO manual_balances (account_id, balance, balance_date, currency, note)
     VALUES ($1, $2, COALESCE($3::date, CURRENT_DATE), $4, $5)
     ON CONFLICT (account_id, balance_date)
     DO UPDATE SET balance = EXCLUDED.balance, currency = EXCLUDED.currency,
                   note = EXCLUDED.note, entered_at = now()
     RETURNING account_id, balance, balance_date::text AS balance_date, currency, note`,
    [accountId, balance, balanceDate, acct.currency, note]
  );
  const row = r.rows[0];
  row.balance = Number(row.balance);
  return row;
}

/**
 * @param {number} accountId balance-sheet account with NO active bank-feed mapping
 * @param {object} [opts]
 * @param {string|null} [opts.asOf] YYYY-MM-DD; defaults to today.
 * ⚠️ CR107 P0 — ONE DATE PER STATEMENT (owner decision, 2026-12-01). Both modes
 * compare and book on the date of the typed balance itself (the latest ≤ asOf):
 * the statement says X on D, fin is measured on D, any adjustment is dated D.
 * This used to take the typed figure (e.g. 09/30) but measure fin — and date the
 * mtm row — at a page-chosen month-end (11/30), so every transaction between the
 * two dates was booked as Unrealized G/L (CVC Fund VIII: −4,580.01 of real
 * activity), and calibrate absorbed later activity into the opening plug.
 *
 * @param {string|null} [opts.bookDate] YYYY-MM-DD; accepted only when it EQUALS the
 *   typed balance's date — any other date is refused (there is no statement for
 *   it). Kept so an older client that still sends one fails loudly, not silently.
 * @param {boolean} [opts.dryRun] compute only, write nothing.
 * @param {boolean} [opts.force] override the implausible-MTM guard.
 * @param {object|null} [opts.expect] the previewed figures; an apply whose figures
 *   differ throws PREVIEW_STALE (route → 409). mtm: {entered_date, entered_balance,
 *   mtm_amount}; calibrate: {entered_date, sum_tx, new_opening}.
 * @param {string} [opts.action] 'adjust' (CR107 P1) books the difference as an ordinary
 *   transaction to `categoryId` (else the account's remembered category) instead of the
 *   account's mode; expect {date, amount, category_id}; `remember` stores the category.
 * @returns {Promise<object>} action summary; `refused` is always present.
 */
async function reconcileManual(accountId, {
  asOf = null, dryRun = false, force = false, bookDate = null, expect = null,
  action = null, categoryId = null, remember = false,
} = {}) {
  await assertNotRegisterManaged(db, accountId);
  const m = (await db.query(
    `SELECT a.name, a.account_type, a.currency, a.opening_balance,
            a.manual_reconcile_mode, a.section,
            EXISTS (
              SELECT 1 FROM account_source_mappings asm
              WHERE asm.source = 'bank-feed' AND asm.account_id = a.id
                AND asm.ignored IS NOT TRUE
            ) AS is_fed
     FROM accounts a WHERE a.id = $1`,
    [accountId]
  )).rows[0];
  if (!m) throw new Error(`account ${accountId} not found`);
  if (m.section !== 'balance_sheet') throw new Error(`account ${accountId} is not a balance-sheet account`);
  if (m.is_fed) throw new Error(`account ${accountId} is on a bank feed — use Balance Calibration`);

  const asOfDate = (await db.query(
    `SELECT COALESCE($1::date, CURRENT_DATE)::text AS d`, [asOf]
  )).rows[0].d;

  // D = the typed balance's own date. The refusal lives HERE, not in mtm(): the
  // holdings register calls mtm() directly (manualHoldings.js) with the date it
  // has just written, which already satisfies the rule.
  const entry = await latestEntered(db, accountId, asOfDate);
  if (!entry) throw AppError.badRequest(`no manual balance for account ${accountId} on/before ${asOfDate}`);
  // A statement dated before the account's ledger window cannot be reconciled in
  // either mode: calibrate's window would be empty (the new opening would equal the
  // typed figure at a date the app never shows), and an mtm row below the floor is
  // invisible to every balance read yet counted by period reports — while the list
  // keeps showing the same drift and inviting another click.
  const { opening_balance_date: floor } = (await db.query(
    `SELECT opening_balance_date::text FROM accounts WHERE id = $1`, [accountId]
  )).rows[0];
  if (floor && entry.balance_date < floor) {
    throw AppError.badRequest(
      `the typed balance for "${m.name}" is dated ${entry.balance_date}, before the account's ledger ` +
      `starts (${floor}) — type a balance dated on or after ${floor}`
    );
  }
  if (bookDate) {
    const requested = await normalizeDate(db, bookDate);
    if (requested !== entry.balance_date) {
      throw AppError.badRequest(
        `"${m.name}" has a typed balance dated ${entry.balance_date}, not ${requested}. ` +
        `A reconcile is dated on its statement's date — type the ${requested} balance first.`
      );
    }
  }

  if (action === 'adjust') {
    // Fin on D counts EVERY source (an mtm or adjustment already on D included) —
    // the same figure the list compares, so booking the difference closes the row.
    return db.transaction(async (client) => {
      const sumTx = await sumWithinBalanceWindow(client, accountId, entry.balance_date);
      return bookAdjustment(client, {
        accountId, currency: m.currency, date: entry.balance_date,
        expected: Number(entry.balance),
        computed: Math.round((Number(m.opening_balance) + sumTx) * 100) / 100,
        categoryId, dryRun, expect, remember,
        extra: { name: m.name, entered_date: entry.balance_date, entered_balance: Number(entry.balance) },
      });
    });
  }
  if (action != null) throw AppError.badRequest(`unknown action '${action}'`);

  if (m.manual_reconcile_mode === 'mtm') {
    return db.transaction((client) => mtm(client, accountId, m, entry.balance_date, dryRun, force, expect));
  }
  return db.transaction((client) => calibrate(client, accountId, m, entry.balance_date, dryRun, expect));
}

/** Throw PREVIEW_STALE when an apply's figures differ from the ones previewed. */
function assertMatchesPreview(expect, actual, summary) {
  const drifted = Object.keys(actual).some((k) => String(expect[k]) !== String(actual[k]));
  if (!drifted) return;
  // Plain sentence for the dialog; the figures themselves travel in err.summary.
  const err = new Error(
    'The figures changed after you previewed them, so nothing was written. ' +
    'The figures shown now are the current ones — check them and apply again.'
  );
  err.code = 'PREVIEW_STALE';
  err.summary = { ...summary, expected_by_client: { ...expect } };
  throw err;
}

/** Validate + normalize a YYYY-MM-DD string to a real date (throws on garbage). */
async function normalizeDate(conn, s) {
  return (await conn.query(`SELECT $1::date::text AS d`, [s])).rows[0].d;
}

/** Latest user-entered balance on/before a cutoff date. */
async function latestEntered(client, accountId, cutoff) {
  return (await client.query(
    `SELECT balance, balance_date::text AS balance_date FROM manual_balances
     WHERE account_id = $1 AND balance_date <= $2::date
     ORDER BY balance_date DESC LIMIT 1`,
    [accountId, cutoff]
  )).rows[0];
}

async function mtm(client, accountId, m, monthEnd, dryRun, force = false, expect = null) {
  const entry = await latestEntered(client, accountId, monthEnd);
  if (!entry) throw new Error(`no manual balance for account ${accountId} on/before ${monthEnd}`);

  const comp = (await client.query(
    `SELECT $2::numeric + COALESCE(SUM(amount), 0) AS computed
     FROM transactions
     WHERE account_id = $1 AND transaction_date <= $3::date
       ${BALANCE_WINDOW_FLOOR_SQL}
       AND NOT (source = $4 AND transaction_date = $3::date)`,
    [accountId, m.opening_balance, monthEnd, MTM_SOURCE]
  )).rows[0];

  const expected = Number(entry.balance); // fin convention — no sign normalization
  const computed = Number(comp.computed);
  const amount = Math.round((expected - computed) * 100) / 100;

  // The mark already booked on this date, which an apply replaces. `computed`
  // excludes it (so a re-run is idempotent) — without this figure a preview on an
  // already-reconciled row reads as a NEW entry of the same size.
  const prior = (await client.query(
    `SELECT SUM(amount) AS s FROM transactions
      WHERE account_id = $1 AND source = $2 AND transaction_date = $3::date`,
    [accountId, MTM_SOURCE, monthEnd]
  )).rows[0].s;

  const implausiblePct = expected !== 0 ? Math.abs(amount) / Math.abs(expected) : 0;
  const implausible = implausiblePct > MTM_IMPLAUSIBLE_PCT;

  const summary = {
    account_id: accountId, name: m.name, mode: 'mtm', month_end: monthEnd,
    entered_date: entry.balance_date, entered_balance: expected, computed_excl_mtm: computed,
    mtm_amount: amount, category_id: UNREALIZED_GL_CATEGORY_ID,
    replaces_amount: prior == null ? null : Number(prior),
    implausible, implausible_pct: Math.round(implausiblePct * 1000) / 1000,
    refused: false, applied: false,
  };

  // USD base_amount for the (account-currency) MTM amount — only when posting.
  // Non-USD converts via the FX table; a missing rate is a hard blocker.
  let baseAmount = null;
  if (Math.abs(amount) >= TOLERANCE) {
    baseAmount = await usdBaseAmount(client, amount, m.currency, monthEnd);
    if (baseAmount == null) {
      throw new Error(`no USD exchange rate for ${m.currency} on/before ${monthEnd} — cannot book MTM for account ${accountId} (${m.name})`);
    }
    summary.base_amount = baseAmount;
  }

  if (implausible && !force) {
    summary.note = `MTM ${amount} is ${(implausiblePct * 100).toFixed(1)}% of the entered balance — ` +
      `implausible (basis likely unanchored). Check the statement figure and the account's transactions, ` +
      `or book it anyway below if you have checked it.`;
    // The shared preview dialog gates Apply on `refused`; an implausible run that
    // left it false offered Apply on a write this function then declines.
    summary.refused = true;
    if (!dryRun) return summary;
  }

  if (!dryRun && expect) {
    assertMatchesPreview(expect, {
      entered_date: entry.balance_date, entered_balance: expected, mtm_amount: amount,
    }, summary);
  }

  if (!dryRun) {
    await client.query(
      `DELETE FROM transactions WHERE account_id = $1 AND source = $2 AND transaction_date = $3::date`,
      [accountId, MTM_SOURCE, monthEnd]
    );
    if (Math.abs(amount) >= TOLERANCE) {
      await client.query(
        `INSERT INTO transactions
           (transaction_date, description1, amount, currency, base_amount, base_currency,
            account_id, category_id, source, accepted)
         VALUES ($1, $2, $3, $4, $5, 'USD', $6, $7, $8, TRUE)`,
        [monthEnd, MTM_DESCRIPTION, amount, m.currency, baseAmount, accountId,
         UNREALIZED_GL_CATEGORY_ID, MTM_SOURCE]
      );
    } else {
      summary.note = 'no adjustment posted (< tolerance)';
    }
    summary.applied = true;
  } else if (Math.abs(amount) < TOLERANCE) {
    summary.note = 'no adjustment needed (< tolerance)';
  }
  return summary;
}

/**
 * Zero an account's opening_balance ("Reset opening").
 *
 * `opening_balance` is a plug: every ledger balance is `opening_balance + Σ tx`,
 * so an account whose real history starts at its first transaction should carry
 * 0 there. Resetting shifts the WHOLE balance column — today's included — down by
 * the old value. That is both the point (a pre-history plug stops inflating every
 * date) and the risk (net worth moves, and the account then shows drift / an MTM
 * gap against its entered balance).
 *
 * Deliberately does NOT compensate. Clearing the resulting gap is the existing
 * Reconcile action's job, which posts a dated, visible Unrealized-G/L row rather
 * than hiding the amount back in an account field.
 *
 * Blocked (unless forced) on Quicken-promoted accounts: there opening_balance is
 * a computed anchor (CR019 §22 calibration, CR058 valuation anchors), not a plug,
 * and zeroing it moves every anchored valuation date.
 *
 * @param {number} accountId balance-sheet account with NO active bank-feed mapping
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun] compute only, write nothing.
 * @param {boolean} [opts.force] override the Quicken-calibrated guard.
 * @returns {Promise<object>} action summary
 */
async function resetOpeningBalance(accountId, { dryRun = false, force = false, expect = null } = {}) {
  await assertNotRegisterManaged(db, accountId);
  const m = (await db.query(
    `SELECT a.name, a.currency, a.section, a.opening_balance,
            EXISTS (
              SELECT 1 FROM account_source_mappings asm
              WHERE asm.source = 'bank-feed' AND asm.account_id = a.id
                AND asm.ignored IS NOT TRUE
            ) AS is_fed,
            EXISTS (
              SELECT 1 FROM transactions t
              WHERE t.account_id = a.id AND t.source LIKE 'quicken%'
            ) AS quicken_calibrated
     FROM accounts a WHERE a.id = $1`,
    [accountId]
  )).rows[0];
  if (!m) throw new Error(`account ${accountId} not found`);
  if (m.section !== 'balance_sheet') throw new Error(`account ${accountId} is not a balance-sheet account`);
  if (m.is_fed) throw new Error(`account ${accountId} is on a bank feed — use Balance Calibration`);

  const sumTx = await sumWithinBalanceWindow(db, accountId);
  const oldOpening = Number(m.opening_balance);

  const summary = {
    account_id: accountId, name: m.name, currency: m.currency,
    old_opening: oldOpening, new_opening: 0, sum_tx: Math.round(sumTx * 100) / 100,
    computed_before: Math.round((oldOpening + sumTx) * 100) / 100,
    computed_after: Math.round(sumTx * 100) / 100,
    shift: Math.round(-oldOpening * 100) / 100,
    quicken_calibrated: m.quicken_calibrated === true,
    blocked: false, applied: false,
  };

  if (Math.abs(oldOpening) < TOLERANCE) {
    summary.note = 'opening_balance is already 0 — nothing to reset';
    return summary;
  }
  if (summary.quicken_calibrated && !force) {
    summary.blocked = true;
    summary.note =
      `"${m.name}" carries Quicken-promoted rows, so its opening_balance is a computed ` +
      `anchor rather than a plug — zeroing it moves every anchored valuation date. ` +
      `Pass force to override.`;
    return summary;
  }

  // CR087 P1 — REFUSE AN APPLY THAT NO LONGER MATCHES ITS PREVIEW.
  //
  // The same guard P0c put in front of `calibrate()`, for the last write in this
  // page family that lacked it. Until now the figures the owner approved were
  // computed in the BROWSER while the write is computed here, and nothing
  // compared the two — so a row that moved between render and click was written
  // anyway, under a dialog that looked verified.
  //
  // Two fields, because either can move independently and each changes a number
  // the owner read: `old_opening` IS the shift (every balance moves by it), and
  // `sum_tx` decides `computed_after` — what the account will show afterwards.
  // A calibrate Reconcile re-anchors `opening_balance`, and the runbook has both
  // buttons on the same page, so this is a live race, not a theoretical one.
  if (!dryRun && expect) {
    const drifted =
      Number(expect.old_opening) !== summary.old_opening ||
      (expect.sum_tx !== undefined && Number(expect.sum_tx) !== summary.sum_tx);
    if (drifted) {
      const err = new Error(
        `the figures moved since you previewed them: opening ${expect.old_opening} ` +
        `(Σtx ${expect.sum_tx}) → ${summary.old_opening} (Σtx ${summary.sum_tx}). ` +
        'Nothing was written. Preview again.'
      );
      err.code = 'PREVIEW_STALE';
      err.summary = { ...summary, expected_by_client: { ...expect } };
      throw err;
    }
  }

  if (!dryRun) {
    // opening_balance_date is left alone for the same reason calibrate() leaves
    // it alone (see the comment there) — moving it to the sentinel would pin a
    // balance the app then does not show for pre-2000 rows.
    await db.query(`UPDATE accounts SET opening_balance = 0 WHERE id = $1`, [accountId]);
    summary.applied = true;
  }
  return summary;
}

async function calibrate(client, accountId, m, enteredDate, dryRun, expect = null) {
  const entry = await latestEntered(client, accountId, enteredDate);
  if (!entry) throw new Error(`no manual balance for account ${accountId} on/before ${enteredDate}`);

  const expected = Number(entry.balance); // fin convention — no sign normalization
  // Σ tx in the window UP TO THE TYPED DATE (CR107 P0): activity after it stays on
  // top of the re-anchored balance instead of being absorbed into the plug.
  const sumTx = await sumWithinBalanceWindow(client, accountId, entry.balance_date);
  const newOpening = Math.round((expected - sumTx) * 100) / 100;

  const summary = {
    account_id: accountId, name: m.name, mode: 'calibrate', as_of: entry.balance_date,
    entered_date: entry.balance_date, entered_balance: expected, expected, sum_tx: sumTx,
    old_opening: Number(m.opening_balance), new_opening: newOpening, refused: false, applied: false,
  };

  if (!dryRun && expect) {
    assertMatchesPreview(expect, {
      entered_date: entry.balance_date, sum_tx: sumTx, new_opening: newOpening,
    }, summary);
  }

  if (!dryRun) {
    // Do NOT touch opening_balance_date — see the matching comment in
    // reconcileToFeed.calibrate.
    await client.query(
      `UPDATE accounts SET opening_balance = $2 WHERE id = $1`,
      [accountId, newOpening]
    );
    summary.applied = true;
  }
  return summary;
}

module.exports = {
  reconcileManual, setManualBalance, resetOpeningBalance,
  // CR097 internals — run on the caller's client, no register guard.
  setManualBalanceTx, mtm, assertNotRegisterManaged,
  UNREALIZED_GL_CATEGORY_ID, MTM_SOURCE,
};
