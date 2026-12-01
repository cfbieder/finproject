'use strict';

/**
 * reconcileAdjust.js — CR107 P1: book a reconcile gap as an ORDINARY transaction
 * to a category the owner names.
 *
 * Shared by the manual (reconcileManual) and fed (reconcileToFeed) engines. Each
 * engine decides the comparison date and the amount (expected − computed on that
 * date, all sources, inside the opening-balance window); this module validates the
 * category, converts to USD and writes ONE row, `source = 'reconcile_adjust'`.
 *
 * Why a separate row and not a re-pointed mtm/accrual: investmentReturns finds an
 * account's mark dates by the Unrealized G/L category, so a mark booked elsewhere
 * would vanish from returns (CR107 §1.2). An adjustment is exactly what the owner
 * would have typed on Manual entry — reports, tax, budget LE and returns read it
 * like any other row, with no new reading rule.
 *
 * No yield band and no 15% guard: those exist to stop an ENGINE guessing a
 * category; here the owner names it. What does apply: the caller's `expect`
 * (stale-preview 409) and the tolerance — a zero difference writes nothing.
 */

const AppError = require('../utils/AppError');
const { usdBaseAmount } = require('./fx');

const ADJUST_SOURCE = 'reconcile_adjust';
const ADJUST_DESCRIPTION = 'Reconcile adjustment';
const TOLERANCE = 0.01;

/**
 * A P&L, non-transfer, active category. An FK cannot say this. A transfer is not
 * offered: a gap that is a transfer is a missing transaction, and belongs in the
 * ledger as one, with its other leg.
 */
async function loadOffsetCategory(client, categoryId) {
  const id = Number(categoryId);
  if (!Number.isInteger(id)) throw AppError.badRequest('categoryId is required to book a difference to a category');
  const c = (await client.query(
    `SELECT id, name, section, is_transfer, is_active FROM accounts WHERE id = $1`, [id]
  )).rows[0];
  if (!c) throw AppError.badRequest(`category ${id} not found`);
  if (c.section !== 'profit_loss') throw AppError.badRequest(`"${c.name}" is not an income or expense category`);
  if (c.is_transfer) {
    throw AppError.badRequest(`"${c.name}" is a transfer — a gap that is a transfer is a missing transaction; enter it with its other leg`);
  }
  if (c.is_active === false) throw AppError.badRequest(`"${c.name}" is inactive`);
  return c;
}

/** The category to use: the one passed, else the account's remembered one. */
async function resolveCategoryId(client, accountId, categoryId) {
  if (categoryId != null && categoryId !== '') return categoryId;
  const r = (await client.query(
    `SELECT reconcile_offset_category_id FROM accounts WHERE id = $1`, [accountId]
  )).rows[0];
  if (!r || r.reconcile_offset_category_id == null) {
    throw AppError.badRequest('choose the category to book this difference to');
  }
  return r.reconcile_offset_category_id;
}

/**
 * @param {object} client  pg client inside the caller's transaction
 * @param {object} p
 * @param {number} p.accountId
 * @param {string} p.currency     the account's currency
 * @param {string} p.date         YYYY-MM-DD — the comparison date, used as the row's date
 * @param {number} p.expected     the statement/feed balance on `date`, fin's sign
 * @param {number} p.computed     fin's balance on `date`, all sources, in window
 * @param {number|string|null} p.categoryId  explicit; else the remembered one
 * @param {boolean} p.dryRun
 * @param {object|null} p.expect  {date, amount, category_id} from the preview
 * @param {boolean} [p.remember]  on apply, store the category on the account
 * @param {object} [p.extra]      fields merged into the summary (engine context)
 */
async function bookAdjustment(client, {
  accountId, currency, date, expected, computed, categoryId, dryRun, expect = null,
  remember = false, extra = {},
}) {
  const cat = await loadOffsetCategory(client, await resolveCategoryId(client, accountId, categoryId));
  const amount = Math.round((expected - computed) * 100) / 100;

  const summary = {
    ...extra,
    account_id: accountId, mode: 'adjust', date,
    expected, computed, amount,
    category_id: cat.id, category_name: cat.name,
    refused: false, applied: false,
  };

  if (!dryRun && expect) {
    const actual = { date, amount, category_id: cat.id };
    if (Object.keys(actual).some((k) => String(expect[k]) !== String(actual[k]))) {
      const err = new Error(
        'The figures changed after you previewed them, so nothing was written. ' +
        'The figures shown now are the current ones — check them and apply again.'
      );
      err.code = 'PREVIEW_STALE';
      err.summary = { ...summary, expected_by_client: { ...expect } };
      throw err;
    }
  }

  if (Math.abs(amount) < TOLERANCE) {
    summary.note = 'no difference to book (< tolerance)';
    if (!dryRun) {
      if (remember) await rememberCategory(client, accountId, cat.id, summary);
      summary.applied = true;
    }
    return summary;
  }

  const baseAmount = await usdBaseAmount(client, amount, currency, date);
  if (baseAmount == null) {
    throw AppError.badRequest(`no USD exchange rate for ${currency} on/before ${date} — cannot book the adjustment`);
  }
  summary.base_amount = baseAmount;

  if (!dryRun) {
    const ins = await client.query(
      `INSERT INTO transactions
         (transaction_date, description1, amount, currency, base_amount, base_currency,
          account_id, category_id, source, accepted)
       VALUES ($1, $2, $3, $4, $5, 'USD', $6, $7, $8, TRUE)
       RETURNING id`,
      [date, ADJUST_DESCRIPTION, amount, currency, baseAmount, accountId, cat.id, ADJUST_SOURCE]
    );
    summary.transaction_id = ins.rows[0].id;
    if (remember) await rememberCategory(client, accountId, cat.id, summary);
    summary.applied = true;
  }
  return summary;
}

/** The one column this path may write on accounts — never a generic account update. */
async function rememberCategory(client, accountId, categoryId, summary) {
  await client.query(
    `UPDATE accounts SET reconcile_offset_category_id = $2 WHERE id = $1`, [accountId, categoryId]
  );
  summary.remembered = true;
}

module.exports = { bookAdjustment, loadOffsetCategory, ADJUST_SOURCE, ADJUST_DESCRIPTION };
