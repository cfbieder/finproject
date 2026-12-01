/**
 * /api/v2/manual-calibration/* — CR033 Manual Calibration for non-fed accounts.
 *
 * The non-fed twin of the bank-feed reconcile endpoints (CR023, in bankFeed.js).
 * Same workflow — computed-vs-target drift + a source-aware reconcile action —
 * but the target balance is a figure the user TYPES in (manual_balances), not a
 * feed value. No upstream sync (there is no feed); writes are confirm-gated in
 * the UI and idempotent server-side.
 */

const express = require('express');
const router = express.Router();

const manualReconciliation = require('../repositories/manualReconciliation');
const {
  reconcileManual, setManualBalance, resetOpeningBalance, assertNotRegisterManaged,
} = require('../services/reconcileManual');
const db = require('../db');
const validate = require('../utils/validate');

/**
 * GET /api/v2/manual-calibration/recon?asOf=YYYY-MM-DD
 * Per non-fed balance-sheet account: computed balance vs the user-entered current
 * balance, drift, and reconcile mode. Read-only.
 */
router.get('/recon', async (req, res, next) => {
  try {
    const asOf = req.query.asOf || null;
    const result = await manualReconciliation.manualBalanceReconcile({ asOf });
    res.json(result);
  } catch (err) {
    console.error('[v2/manual-calibration] recon failed:', err.message);
    next(err);
  }
});

/**
 * PUT /api/v2/manual-calibration/balance/:accountId  body: { balance, balanceDate?, note? }
 * Record/overwrite the user-entered current balance (fin's signed convention).
 */
router.put('/balance/:accountId', async (req, res, next) => {
  try {
    const accountId = Number(req.params.accountId);
    if (!Number.isInteger(accountId)) return res.status(400).json({ error: 'invalid accountId' });
    const { balance, balanceDate = null, note = null } = req.body || {};
    if (balance == null || !Number.isFinite(Number(balance))) {
      return res.status(400).json({ error: 'balance must be a finite number' });
    }
    validate.assertDateString(balanceDate, 'balanceDate', { optional: true });
    const row = await setManualBalance(accountId, { balance: Number(balance), balanceDate, note });
    res.json({ data: row });
  } catch (err) {
    console.error('[v2/manual-calibration] set balance failed:', err.message);
    res.status(400).json({ error: err.message });
  }
});

/**
 * DELETE /api/v2/manual-calibration/balance/:accountId
 * Clear the user-entered balance(s) for a non-fed account — resets it to
 * "pending" (e.g. to remove a figure entered with the wrong date).
 */
router.delete('/balance/:accountId', async (req, res, next) => {
  try {
    const accountId = Number(req.params.accountId);
    if (!Number.isInteger(accountId)) return res.status(400).json({ error: 'invalid accountId' });
    await assertNotRegisterManaged(db, accountId);
    const r = await db.query(`DELETE FROM manual_balances WHERE account_id = $1 RETURNING id`, [accountId]);
    res.json({ data: { account_id: accountId, deleted: r.rowCount } });
  } catch (err) {
    console.error('[v2/manual-calibration] clear balance failed:', err.message);
    next(err);
  }
});

/**
 * PATCH /api/v2/manual-calibration/reconcile-mode/:accountId  body: { mode }
 * Set how a non-fed account reconciles — 'calibrate' (re-anchor opening_balance)
 * or 'mtm' (post an Unrealized-G/L entry). Harmless on its own.
 */
router.patch('/reconcile-mode/:accountId', async (req, res, next) => {
  try {
    const accountId = Number(req.params.accountId);
    const { mode } = req.body || {};
    if (!Number.isInteger(accountId)) return res.status(400).json({ error: 'invalid accountId' });
    if (!['calibrate', 'mtm'].includes(mode)) {
      return res.status(400).json({ error: "mode must be 'calibrate' or 'mtm'" });
    }
    // CR097: calibrate would re-anchor opening_balance and absorb every mark the
    // register booked — refuse while the register owns the account.
    await assertNotRegisterManaged(db, accountId);
    const r = await db.query(
      `UPDATE accounts SET manual_reconcile_mode = $2
       WHERE id = $1 AND section = 'balance_sheet'
       RETURNING id AS account_id, manual_reconcile_mode AS reconcile_mode`,
      [accountId, mode]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'no balance-sheet account with that id' });
    res.json({ data: r.rows[0] });
  } catch (err) {
    console.error('[v2/manual-calibration] set reconcile-mode failed:', err.message);
    next(err);
  }
});

/**
 * POST /api/v2/manual-calibration/reconcile/:accountId
 *   body: { asOf?, dryRun?, force?, bookDate?, expect? }
 * The source-aware reconcile action, on the typed balance's own date (CR107 P0):
 * brokerage posts an Unrealized-G/L (MTM) entry, cash re-anchors opening_balance.
 * An apply carrying `expect` (the previewed figures) that no longer matches gets
 * 409 PREVIEW_STALE with the current figures — nothing is written.
 */
router.post('/reconcile/:accountId', async (req, res, next) => {
  try {
    const accountId = Number(req.params.accountId);
    if (!Number.isInteger(accountId)) return res.status(400).json({ error: 'invalid accountId' });
    const {
      asOf = null, dryRun = false, force = false, bookDate = null, expect = null,
      action = null, categoryId = null, remember = false,
    } = req.body || {};
    validate.assertDateString(asOf, 'asOf', { optional: true });
    validate.assertDateString(bookDate, 'bookDate', { optional: true });
    const isDryRun = dryRun === true;
    const result = await reconcileManual(accountId, {
      asOf, dryRun: isDryRun, force: force === true, bookDate,
      action, categoryId, remember: !isDryRun && remember === true,
      // Only an apply carries an expectation; a preview has nothing to compare to.
      expect: isDryRun || !expect || typeof expect !== 'object' ? null : expect,
    });
    res.json(result);
  } catch (err) {
    if (err.code === 'PREVIEW_STALE') {
      return res.status(409).json({ error: err.message, code: 'PREVIEW_STALE', current: err.summary });
    }
    console.error('[v2/manual-calibration] reconcile failed:', err.message);
    res.status(400).json({ error: err.message });
  }
});

/**
 * POST /api/v2/manual-calibration/reset-opening/:accountId  body: { dryRun?, force? }
 * Zero the account's opening_balance so its ledger starts at its first real
 * transaction. Shifts every balance on the account (today's included) down by the
 * old value — the resulting gap is cleared with the normal Reconcile action, which
 * posts a dated row instead of hiding the amount in an account field.
 */
router.post('/reset-opening/:accountId', async (req, res, next) => {
  try {
    const accountId = Number(req.params.accountId);
    if (!Number.isInteger(accountId)) return res.status(400).json({ error: 'invalid accountId' });
    const { dryRun = false, force = false, expect = null } = req.body || {};
    const isDryRun = dryRun === true;
    const result = await resetOpeningBalance(accountId, {
      dryRun: isDryRun, force: force === true,
      // Only an apply carries an expectation; a preview has nothing to compare to.
      expect: isDryRun ? null : expect,
    });
    // Enveloped ({data}) — the CR043 N8 target shape; the caller reads it via
    // Rest.unwrap(). The neighbouring bare handlers are pre-N8 and unconverted.
    res.json({ data: result });
  } catch (err) {
    // CR087 P1 — a stale preview is not a bad request, it is a conflict: the
    // client's view of the figures is out of date. 409 with the CURRENT figures,
    // so the UI can offer those for approval rather than reporting a generic
    // failure and leaving the owner to guess what moved.
    if (err.code === 'PREVIEW_STALE') {
      console.warn('[v2/manual-calibration] reset-opening refused, preview stale:', err.message);
      return res.status(409).json({ error: err.message, code: 'PREVIEW_STALE', current: err.summary });
    }
    console.error('[v2/manual-calibration] reset-opening failed:', err.message);
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
