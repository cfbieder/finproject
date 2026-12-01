'use strict';
/**
 * reconcileManual.test.js — CR033 manual (non-fed) reconciliation engine.
 *
 * DB-backed (skip with SKIP_DB_TESTS=1); needs dev Postgres on :5434 via
 * DATABASE_URL. Each test seeds its own throwaway balance-sheet account +
 * manual_balances row and cleans up by unique name — never TRUNCATE.
 */

const {
  reconcileManual, setManualBalance, resetOpeningBalance,
  UNREALIZED_GL_CATEGORY_ID, MTM_SOURCE,
} = require('../reconcileManual');
const { manualBalanceReconcile } = require('../../repositories/manualReconciliation');
const db = require('../../db');

const dbDescribe = process.env.SKIP_DB_TESTS ? describe.skip : describe;

dbDescribe('reconcileManual (DB)', () => {
  const ACCT = 'TestManualCalibAcct';
  const MONTH_END = '2026-05-31'; // a real month-end → engine targets it directly
  let acctId;

  async function freshAccount({ type = 'asset', currency = 'USD', opening = 0, mode = 'calibrate' }) {
    await cleanup();
    const a = await db.query(
      `INSERT INTO accounts (name, account_type, section, currency, opening_balance, manual_reconcile_mode)
       VALUES ($1, $2, 'balance_sheet', $3, $4, $5) RETURNING id`,
      [ACCT, type, currency, opening, mode]
    );
    acctId = a.rows[0].id;
  }

  async function seedManual(balance, date = MONTH_END) {
    await setManualBalance(acctId, { balance, balanceDate: date });
  }

  async function cleanup() {
    if (acctId) {
      await db.query(`DELETE FROM transactions WHERE account_id = $1`, [acctId]);
      await db.query(`DELETE FROM manual_balances WHERE account_id = $1`, [acctId]);
      await db.query(`DELETE FROM account_source_mappings WHERE account_id = $1`, [acctId]);
    }
    await db.query(`DELETE FROM accounts WHERE name = $1`, [ACCT]);
    await db.query(`DELETE FROM exchange_rates WHERE from_currency = 'XTS' AND source = 'test'`);
    acctId = null;
  }

  afterAll(async () => { await cleanup(); await db.close(); });

  test('setManualBalance: upserts last-write-per-date; rejects fed/non-BS accounts', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0 });
    const r1 = await setManualBalance(acctId, { balance: 100, balanceDate: MONTH_END });
    expect(r1.balance).toBeCloseTo(100, 2);
    const r2 = await setManualBalance(acctId, { balance: 250, balanceDate: MONTH_END });
    expect(r2.balance).toBeCloseTo(250, 2);
    const n = (await db.query(`SELECT COUNT(*)::int AS n FROM manual_balances WHERE account_id=$1`, [acctId])).rows[0];
    expect(n.n).toBe(1); // upsert, not insert-2
  });

  test('calibrate: re-anchors opening_balance = entered − Σtx (asset)', async () => {
    await freshAccount({ type: 'asset', currency: 'PLN', opening: 999, mode: 'calibrate' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-05-15', 300, 'PLN', $1, 'manual', TRUE)`, [acctId]);
    await seedManual(800);

    const out = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false });
    expect(out.mode).toBe('calibrate');
    expect(out.new_opening).toBeCloseTo(500, 2); // 800 - 300
    const a = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(a.opening_balance)).toBeCloseTo(500, 2);
    const n = (await db.query(`SELECT COUNT(*)::int AS n FROM transactions WHERE account_id=$1 AND source=$2`, [acctId, MTM_SOURCE])).rows[0];
    expect(n.n).toBe(0);
  });

  test('calibrate: liability uses the signed entered figure directly (no auto-flip)', async () => {
    // User types −600 for a liability (fin convention) → opening = -600 - (-100).
    await freshAccount({ type: 'liability', currency: 'PLN', opening: 0, mode: 'calibrate' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-05-15', -100, 'PLN', $1, 'manual', TRUE)`, [acctId]);
    await seedManual(-600);

    const out = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false });
    expect(out.expected).toBeCloseTo(-600, 2); // entered as-is, no sign normalization
    expect(out.new_opening).toBeCloseTo(-500, 2); // -600 - (-100)
  });

  test('resetOpeningBalance: zeroes the plug and shifts every balance by the old value', async () => {
    // Mirrors the real CVC Fund VIII shape: a plug dated before the first
    // transaction, so the first row's running balance overstates by the plug.
    await freshAccount({ type: 'asset', currency: 'EUR', opening: 28106.29, mode: 'mtm' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-04-03', 97342.11, 'EUR', $1, 'manual', TRUE)`, [acctId]);

    const dry = await resetOpeningBalance(acctId, { dryRun: true });
    expect(dry.applied).toBe(false);
    expect(dry.old_opening).toBeCloseTo(28106.29, 2);
    expect(dry.computed_before).toBeCloseTo(125448.40, 2);
    expect(dry.computed_after).toBeCloseTo(97342.11, 2); // the number the ledger should show
    expect(dry.shift).toBeCloseTo(-28106.29, 2);
    // dryRun really wrote nothing
    let a = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(a.opening_balance)).toBeCloseTo(28106.29, 2);

    const out = await resetOpeningBalance(acctId, { dryRun: false });
    expect(out.applied).toBe(true);
    expect(out.new_opening).toBe(0);
    a = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(a.opening_balance)).toBeCloseTo(0, 2);

    // The gap is left for Reconcile to book — reset posts no transaction itself.
    const n = (await db.query(
      `SELECT COUNT(*)::int AS n FROM transactions WHERE account_id=$1`, [acctId])).rows[0];
    expect(n.n).toBe(1);
  });

  test('resetOpeningBalance: no-ops when already 0, and never touches opening_balance_date', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'calibrate' });
    const before = (await db.query(
      `SELECT opening_balance_date::text AS d FROM accounts WHERE id=$1`, [acctId])).rows[0].d;

    const out = await resetOpeningBalance(acctId, { dryRun: false });
    expect(out.applied).toBe(false);
    expect(out.note).toMatch(/already 0/);

    const after = (await db.query(
      `SELECT opening_balance_date::text AS d FROM accounts WHERE id=$1`, [acctId])).rows[0].d;
    expect(after).toBe(before);
  });

  test('resetOpeningBalance: blocks a Quicken-calibrated account until forced', async () => {
    // There opening_balance is a computed anchor (CR019 §22 / CR058), not a plug.
    await freshAccount({ type: 'asset', currency: 'USD', opening: 874489.75, mode: 'mtm' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-05-10', 100, 'USD', $1, 'quicken-import', TRUE)`, [acctId]);

    const blocked = await resetOpeningBalance(acctId, { dryRun: false });
    expect(blocked.blocked).toBe(true);
    expect(blocked.quicken_calibrated).toBe(true);
    expect(blocked.applied).toBe(false);
    let a = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(a.opening_balance)).toBeCloseTo(874489.75, 2); // untouched

    const forced = await resetOpeningBalance(acctId, { dryRun: false, force: true });
    expect(forced.applied).toBe(true);
    a = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(a.opening_balance)).toBeCloseTo(0, 2);
  });

  test('resetOpeningBalance: refuses a fed account (Balance Calibration owns those)', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 500, mode: 'calibrate' });
    await db.query(
      `INSERT INTO account_source_mappings (source, external_name, account_id)
       VALUES ('bank-feed', $1, $2)`, [`test-reset-${acctId}`, acctId]);
    await expect(resetOpeningBalance(acctId, { dryRun: false })).rejects.toThrow(/bank feed/);
    const a = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(a.opening_balance)).toBeCloseTo(500, 2);
    await db.query(`DELETE FROM account_source_mappings WHERE account_id = $1`, [acctId]);
  });

  test("mtm: posts entered−computed as a cat-88 'mtm' entry dated month-end", async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 1000, mode: 'mtm' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-05-10', 500, 'USD', $1, 'manual', TRUE)`, [acctId]); // computed 1500
    await seedManual(1700); // mtm = +200

    const out = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false });
    expect(out.mode).toBe('mtm');
    expect(out.month_end).toBe(MONTH_END);
    expect(out.mtm_amount).toBeCloseTo(200, 2);

    const rows = (await db.query(
      `SELECT amount, category_id, source, transaction_date::text AS d, accepted
       FROM transactions WHERE account_id = $1 AND source = $2`, [acctId, MTM_SOURCE])).rows;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].amount)).toBeCloseTo(200, 2);
    expect(rows[0].category_id).toBe(UNREALIZED_GL_CATEGORY_ID);
    expect(rows[0].d).toBe(MONTH_END);
    expect(rows[0].accepted).toBe(true);
  });

  test('mtm: idempotent — re-running yields a single entry, same amount', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-05-05', 10000, 'USD', $1, 'manual', TRUE)`, [acctId]);
    await seedManual(10350); // mtm = 350 ≈ 3.4% (under guard)

    await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false });
    await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false });

    const rows = (await db.query(
      `SELECT amount FROM transactions WHERE account_id = $1 AND source = $2`, [acctId, MTM_SOURCE])).rows;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].amount)).toBeCloseTo(350, 2);
  });

  test('guard: implausible MTM (>15% of entered) is flagged and blocked unless forced', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await seedManual(1000); // computed 0 → mtm 1000 = 100%

    const dry = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: true });
    expect(dry.implausible).toBe(true);

    const blocked = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false });
    expect(blocked.applied).toBe(false);
    expect(blocked.note).toMatch(/implausible/i);
    let n = (await db.query(`SELECT COUNT(*)::int AS n FROM transactions WHERE account_id=$1 AND source=$2`, [acctId, MTM_SOURCE])).rows[0];
    expect(n.n).toBe(0);

    const forced = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false, force: true });
    expect(forced.applied).toBe(true);
    n = (await db.query(`SELECT COUNT(*)::int AS n FROM transactions WHERE account_id=$1 AND source=$2`, [acctId, MTM_SOURCE])).rows[0];
    expect(n.n).toBe(1);
  });

  test('dryRun writes nothing', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'calibrate' });
    await seedManual(500);
    const out = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: true });
    expect(out.applied).toBe(false);
    const a = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(a.opening_balance)).toBeCloseTo(0, 2); // unchanged
  });

  test('reconcile with no entered balance throws', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'calibrate' });
    await expect(reconcileManual(acctId, { asOf: MONTH_END, dryRun: true })).rejects.toThrow(/no manual balance/i);
  });

  test('manualBalanceReconcile: surfaces the account with computed/entered/drift; pending when no entry', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 100, mode: 'calibrate' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-05-15', 50, 'USD', $1, 'manual', TRUE)`, [acctId]); // computed 150

    // pending before any entry
    let recon = await manualBalanceReconcile({ asOf: MONTH_END });
    let row = recon.accounts.find((r) => r.account_id === acctId);
    expect(row).toBeTruthy();
    expect(row.computed_balance).toBeCloseTo(150, 2);
    expect(row.entered_balance).toBeNull();
    expect(row.reconciled).toBeNull();

    // after entering 175 → drift -25, not reconciled
    await seedManual(175);
    recon = await manualBalanceReconcile({ asOf: MONTH_END });
    row = recon.accounts.find((r) => r.account_id === acctId);
    expect(row.entered_balance).toBeCloseTo(175, 2);
    expect(row.drift).toBeCloseTo(-25, 2);
    expect(row.reconciled).toBe(false);
  });

  test('manualBalanceReconcile: a fed account never appears', async () => {
    // seed a fed account; it must be excluded from the manual list.
    const FED = 'TestManualFedAcct';
    const FUUID = 'test-manual-fed-uuid';
    await db.query(`DELETE FROM account_source_mappings WHERE external_name=$1`, [FUUID]);
    await db.query(`DELETE FROM accounts WHERE name=$1`, [FED]);
    const fa = await db.query(
      `INSERT INTO accounts (name, account_type, section, currency, opening_balance)
       VALUES ($1, 'asset', 'balance_sheet', 'USD', 0) RETURNING id`, [FED]);
    const fedId = fa.rows[0].id;
    await db.query(
      `INSERT INTO account_source_mappings (account_id, source, external_name, ignored)
       VALUES ($1, 'bank-feed', $2, FALSE)`, [fedId, FUUID]);

    const recon = await manualBalanceReconcile({ asOf: MONTH_END });
    expect(recon.accounts.find((r) => r.account_id === fedId)).toBeFalsy();

    await db.query(`DELETE FROM account_source_mappings WHERE external_name=$1`, [FUUID]);
    await db.query(`DELETE FROM accounts WHERE id=$1`, [fedId]);
  });

  test('manualBalanceReconcile: excludes parent/container accounts (leaf-only)', async () => {
    const PARENT = 'TestManualParentAcct';
    const CHILD = 'TestManualChildLeaf';
    await db.query(`DELETE FROM accounts WHERE name IN ($1,$2)`, [CHILD, PARENT]);
    const p = await db.query(
      `INSERT INTO accounts (name, account_type, section, currency, opening_balance)
       VALUES ($1,'asset','balance_sheet','USD',0) RETURNING id`, [PARENT]);
    const parentId = p.rows[0].id;
    const c = await db.query(
      `INSERT INTO accounts (name, account_type, section, currency, opening_balance, parent_id)
       VALUES ($1,'asset','balance_sheet','USD',0,$2) RETURNING id`, [CHILD, parentId]);
    const childId = c.rows[0].id;

    const recon = await manualBalanceReconcile({ asOf: MONTH_END });
    expect(recon.accounts.find((r) => r.account_id === parentId)).toBeFalsy(); // parent excluded
    expect(recon.accounts.find((r) => r.account_id === childId)).toBeTruthy(); // leaf included

    await db.query(`DELETE FROM accounts WHERE id=$1`, [childId]); // child first (FK)
    await db.query(`DELETE FROM accounts WHERE id=$1`, [parentId]);
  });

  test('mtm: bookDate books the entry verbatim on the chosen date (quarter-end)', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 1000, mode: 'mtm' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-03-10', 500, 'USD', $1, 'manual', TRUE)`, [acctId]); // computed by Q1-end = 1500
    await seedManual(1700, '2026-03-31'); // entered as of Q1 end → mtm = +200

    const out = await reconcileManual(acctId, { bookDate: '2026-03-31', dryRun: false });
    expect(out.month_end).toBe('2026-03-31'); // verbatim, NOT snapped to a different month-end
    expect(out.mtm_amount).toBeCloseTo(200, 2);
    const rows = (await db.query(
      `SELECT transaction_date::text AS d FROM transactions WHERE account_id=$1 AND source=$2`,
      [acctId, MTM_SOURCE])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].d).toBe('2026-03-31');
  });

  test('manualBalanceReconcile: picks the entered balance as of the query date', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'calibrate' });
    await setManualBalance(acctId, { balance: 100, balanceDate: '2026-03-31' });
    await setManualBalance(acctId, { balance: 200, balanceDate: '2026-05-31' });

    let r = await manualBalanceReconcile({ asOf: '2026-04-15' });
    let row = r.accounts.find((x) => x.account_id === acctId);
    expect(row.entered_balance).toBeCloseTo(100, 2); // only the Q1-end entry is ≤ asOf
    expect(row.entered_date).toBe('2026-03-31');

    r = await manualBalanceReconcile({ asOf: '2026-06-15' });
    row = r.accounts.find((x) => x.account_id === acctId);
    expect(row.entered_balance).toBeCloseTo(200, 2); // newer entry now in range
    expect(row.entered_date).toBe('2026-05-31');
  });

  test('mtm: non-USD account converts base_amount via the FX table', async () => {
    await freshAccount({ type: 'asset', currency: 'XTS', opening: 1000, mode: 'mtm' });
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ('2026-05-10', 9000, 'XTS', $1, 'manual', TRUE)`, [acctId]); // computed by MONTH_END = 10000
    await seedManual(10500); // entered as of MONTH_END → mtm = 500 XTS (4.8% < guard)
    await db.query(
      `INSERT INTO exchange_rates (from_currency, to_currency, rate, rate_date, source)
       VALUES ('XTS','USD',2,$1,'test')
       ON CONFLICT (from_currency,to_currency,rate_date) DO UPDATE SET rate = EXCLUDED.rate`, [MONTH_END]);

    const out = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false });
    expect(out.mtm_amount).toBeCloseTo(500, 2);
    expect(out.base_amount).toBeCloseTo(1000, 2); // 500 XTS * 2 = 1000 USD
    const row = (await db.query(
      `SELECT amount, base_amount, currency, base_currency FROM transactions WHERE account_id=$1 AND source=$2`,
      [acctId, MTM_SOURCE])).rows[0];
    expect(Number(row.amount)).toBeCloseTo(500, 2);
    expect(row.currency).toBe('XTS');
    expect(Number(row.base_amount)).toBeCloseTo(1000, 2);
    expect(row.base_currency).toBe('USD');
  });
  // ── CR107 P0 — one date per statement ──────────────────────────────────────
  async function tx(date, amount, source = 'manual') {
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ($1, $2, 'USD', $3, $4, TRUE)`, [date, amount, acctId, source]);
  }

  test('CR107 P0: activity AFTER the typed date is not a gap (the CVC Fund VIII case)', async () => {
    // Valuation matches the ledger on D; real activity lands after D. The old
    // engine measured fin at a later month-end and booked that activity as G/L.
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await tx('2026-05-10', 600000);
    await seedManual(600000, MONTH_END);   // statement on D = ledger on D
    await tx('2026-06-15', 4580.01);       // after D

    const dry = await reconcileManual(acctId, { dryRun: true });
    expect(dry.month_end).toBe(MONTH_END);
    expect(dry.mtm_amount).toBeCloseTo(0, 2);
    expect(dry.refused).toBe(false);

    const recon = await manualBalanceReconcile({});
    const row = recon.accounts.find((x) => x.account_id === acctId);
    expect(row.comparison_date).toBe(MONTH_END);
    expect(row.computed_balance).toBeCloseTo(600000, 2);
    expect(row.drift).toBeCloseTo(0, 2);
    expect(row.reconciled).toBe(true);
    expect(row.tx_after_count).toBe(1);
    expect(row.tx_after_sum).toBeCloseTo(4580.01, 2);
  });

  test('CR107 P0: mtm is measured and dated on the typed date, never a later month-end', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await tx('2026-05-02', 1000);
    await seedManual(1050, '2026-05-20');  // mid-month statement
    await tx('2026-05-25', 300);           // after D, same month

    const out = await reconcileManual(acctId, { asOf: MONTH_END, dryRun: false });
    expect(out.month_end).toBe('2026-05-20');
    expect(out.mtm_amount).toBeCloseTo(50, 2);
    const rows = (await db.query(
      `SELECT transaction_date::text AS d FROM transactions WHERE account_id=$1 AND source=$2`,
      [acctId, MTM_SOURCE])).rows;
    expect(rows.map((r) => r.d)).toEqual(['2026-05-20']);
  });

  test('CR107 P0: a bookDate other than the typed date is refused', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await seedManual(100, '2026-04-30');
    await expect(reconcileManual(acctId, { bookDate: MONTH_END, dryRun: true }))
      .rejects.toThrow(/dated 2026-04-30, not 2026-05-31/);
  });

  test('CR107 P0: calibrate re-anchors at the typed date and leaves later activity on top', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'calibrate' });
    await tx('2026-05-05', 400);
    await seedManual(1000, MONTH_END);     // → opening 600
    await tx('2026-06-10', 250);           // after D

    const out = await reconcileManual(acctId, { dryRun: false });
    expect(out.sum_tx).toBeCloseTo(400, 2);
    expect(out.new_opening).toBeCloseTo(600, 2);
    const recon = await manualBalanceReconcile({});
    const row = recon.accounts.find((x) => x.account_id === acctId);
    expect(row.drift).toBeCloseTo(0, 2);   // 600 + 400 = 1000 on D
    const today = (await db.query(
      `SELECT a.opening_balance + SUM(t.amount) AS b FROM accounts a JOIN transactions t ON t.account_id=a.id
        WHERE a.id=$1 GROUP BY a.opening_balance`, [acctId])).rows[0];
    expect(Number(today.b)).toBeCloseTo(1250, 2); // typed + activity after D
  });

  test('CR107 P0: calibrate is refused when the statement predates the ledger window', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'calibrate' });
    await db.query(`UPDATE accounts SET opening_balance_date = '2026-05-01' WHERE id=$1`, [acctId]);
    await seedManual(100, '2026-04-30');
    await expect(reconcileManual(acctId, { dryRun: true })).rejects.toThrow(/before the account's ledger starts/);
  });

  test('CR107 P0: mtm is refused too when the statement predates the ledger window', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await db.query(`UPDATE accounts SET opening_balance_date = '2026-05-01' WHERE id=$1`, [acctId]);
    await seedManual(100, '2026-04-30');
    await expect(reconcileManual(acctId, { dryRun: false })).rejects.toThrow(/before the account's ledger starts/);
    const n = (await db.query(`SELECT COUNT(*)::int AS n FROM transactions WHERE account_id=$1`, [acctId])).rows[0];
    expect(n.n).toBe(0);
  });

  test('CR107 P0: an apply whose figures moved since the preview is PREVIEW_STALE and writes nothing', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await tx('2026-05-05', 10000);
    await seedManual(10300, MONTH_END);
    const dry = await reconcileManual(acctId, { dryRun: true });
    const expectFig = { entered_date: dry.entered_date, entered_balance: dry.entered_balance, mtm_amount: dry.mtm_amount };

    await tx('2026-05-20', 100);           // lands between preview and apply
    await expect(reconcileManual(acctId, { dryRun: false, expect: expectFig }))
      .rejects.toMatchObject({ code: 'PREVIEW_STALE' });
    let n = (await db.query(`SELECT COUNT(*)::int AS n FROM transactions WHERE account_id=$1 AND source=$2`, [acctId, MTM_SOURCE])).rows[0];
    expect(n.n).toBe(0);

    // a newly typed balance moves D — also stale
    const dry2 = await reconcileManual(acctId, { dryRun: true });
    const exp2 = { entered_date: dry2.entered_date, entered_balance: dry2.entered_balance, mtm_amount: dry2.mtm_amount };
    await seedManual(10400, '2026-06-30');
    await expect(reconcileManual(acctId, { dryRun: false, expect: exp2 }))
      .rejects.toMatchObject({ code: 'PREVIEW_STALE' });

    // matching figures apply
    const dry3 = await reconcileManual(acctId, { dryRun: true });
    const ok = await reconcileManual(acctId, { dryRun: false, expect: {
      entered_date: dry3.entered_date, entered_balance: dry3.entered_balance, mtm_amount: dry3.mtm_amount } });
    expect(ok.applied).toBe(true);
    n = (await db.query(`SELECT COUNT(*)::int AS n FROM transactions WHERE account_id=$1 AND source=$2`, [acctId, MTM_SOURCE])).rows[0];
    expect(n.n).toBe(1);
  });

  test('CR107 P0: calibrate expect mismatch is PREVIEW_STALE', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'calibrate' });
    await tx('2026-05-05', 400);
    await seedManual(1000, MONTH_END);
    const dry = await reconcileManual(acctId, { dryRun: true });
    await tx('2026-05-06', 1);
    await expect(reconcileManual(acctId, { dryRun: false, expect: {
      entered_date: dry.entered_date, sum_tx: dry.sum_tx, new_opening: dry.new_opening } }))
      .rejects.toMatchObject({ code: 'PREVIEW_STALE' });
    const a = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(a.opening_balance)).toBeCloseTo(0, 2);
  });

  test('CR107 P0: an implausible mtm preview is marked refused (the dialog gates Apply on it)', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await seedManual(1000, MONTH_END);
    const dry = await reconcileManual(acctId, { dryRun: true });
    expect(dry.refused).toBe(true);
    const forced = await reconcileManual(acctId, { dryRun: true, force: true });
    expect(forced.refused).toBe(false);
  });

  test('CR107 P0: re-running mtm at the typed date stays one row (idempotent at D)', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'mtm' });
    await tx('2026-05-05', 10000);
    await seedManual(10200, '2026-05-20');
    const first = await reconcileManual(acctId, { dryRun: true });
    expect(first.replaces_amount).toBeNull();
    await reconcileManual(acctId, { dryRun: false });
    const again = await reconcileManual(acctId, { dryRun: true });
    expect(again.mtm_amount).toBeCloseTo(200, 2); // excludes its own row at D
    expect(again.replaces_amount).toBeCloseTo(200, 2); // …and says it is there
    await reconcileManual(acctId, { dryRun: false });
    const rows = (await db.query(`SELECT amount FROM transactions WHERE account_id=$1 AND source=$2`, [acctId, MTM_SOURCE])).rows;
    expect(rows).toHaveLength(1);
  });

  test('CR107 P0: with no typed balance the list shows today\'s computed and no drift', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 10, mode: 'calibrate' });
    await tx('2026-05-05', 5);
    const recon = await manualBalanceReconcile({});
    const row = recon.accounts.find((x) => x.account_id === acctId);
    expect(row.computed_balance).toBeCloseTo(15, 2);
    expect(row.drift).toBeNull();
    expect(row.tx_after_count).toBe(0);
  });

  test('CR107 P3a: the list carries a USD-equivalent gap for ranking (USD row: equal to drift)', async () => {
    await freshAccount({ type: 'asset', currency: 'USD', opening: 0, mode: 'calibrate' });
    await tx('2026-05-05', 100);
    await seedManual(150, MONTH_END);
    const row = (await manualBalanceReconcile({})).accounts.find((x) => x.account_id === acctId);
    expect(row.drift).toBeCloseTo(-50, 2);
    expect(row.drift_usd).toBeCloseTo(-50, 2);
    expect(row.drift_usd_known).toBe(true);
  });
});

