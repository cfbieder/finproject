'use strict';
/**
 * reconcileAdjust.test.js — CR107 P1: book a reconcile gap as an ordinary
 * transaction to a category the owner names, on both engines.
 *
 * DB-backed (skip with SKIP_DB_TESTS=1); needs dev Postgres on :5434 via
 * DATABASE_URL. Seeds its own accounts, categories, mapping and feed balances,
 * cleaned up by unique name — never TRUNCATE.
 *
 * What can lie here: the sign (asset vs liability, feed_sign), the date (the
 * comparison date, never a page date), the category (a transfer or a
 * balance-sheet account must be refused, not booked), and the base a fed
 * adjustment measures against (the observation the preview showed).
 */

const { reconcileManual, setManualBalance } = require('../reconcileManual');
const { reconcileToFeed } = require('../reconcileToFeed');
const { manualBalanceReconcile } = require('../../repositories/manualReconciliation');
const { ADJUST_SOURCE } = require('../reconcileAdjust');
const db = require('../../db');

const dbDescribe = process.env.SKIP_DB_TESTS ? describe.skip : describe;

dbDescribe('reconcile adjust — CR107 P1 (DB)', () => {
  const ACCT = 'TestAdjustAcct';
  const CAT = 'TestAdjustOptionIncome';
  const CAT_XFER = 'TestAdjustTransfer';
  const CAT_OFF = 'TestAdjustInactive';
  const UUID = 'test-adjust-uuid';
  const D = '2026-08-31';
  let acctId; let catId; let xferId; let offId;

  async function cleanup() {
    await db.query(`DELETE FROM transactions WHERE account_id IN (SELECT id FROM accounts WHERE name = $1)`, [ACCT]);
    await db.query(`DELETE FROM manual_balances WHERE account_id IN (SELECT id FROM accounts WHERE name = $1)`, [ACCT]);
    await db.query(`DELETE FROM account_source_mappings WHERE external_name = $1`, [UUID]);
    await db.query(`DELETE FROM bankfeed_balances WHERE feed_account_external_id = $1`, [UUID]);
    await db.query(`DELETE FROM accounts WHERE name = $1`, [ACCT]);
  }

  async function freshAccount({ type = 'asset', mode = 'calibrate', fed = false, feedSign = null } = {}) {
    await cleanup();
    acctId = (await db.query(
      `INSERT INTO accounts (name, account_type, section, currency, opening_balance, opening_balance_date, manual_reconcile_mode)
       VALUES ($1, $2, 'balance_sheet', 'USD', 0, '1990-01-01', $3) RETURNING id`,
      [ACCT, type, mode]
    )).rows[0].id;
    if (fed) {
      await db.query(
        `INSERT INTO account_source_mappings (account_id, source, external_name, ignored, reconcile_mode, feed_sign)
         VALUES ($1, 'bank-feed', $2, FALSE, $3, $4)`,
        [acctId, UUID, mode, feedSign]
      );
    }
  }

  async function tx(date, amount, source = 'manual') {
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted)
       VALUES ($1, $2, 'USD', $3, $4, TRUE)`, [date, amount, acctId, source]);
  }

  async function seedFeed(balance, date, syncedOn) {
    await db.query(
      `INSERT INTO bankfeed_balances (feed_account_external_id, balance, currency, balance_date, source, source_synced_at)
       VALUES ($1, $2, 'USD', $3, 'fintable', $4::timestamptz)`,
      [UUID, balance, date, `${syncedOn} 04:00:00+00`]
    );
  }

  const adjustRows = async () => (await db.query(
    `SELECT amount, category_id, transaction_date::text AS d, description1, accepted
       FROM transactions WHERE account_id = $1 AND source = $2`, [acctId, ADJUST_SOURCE])).rows;

  beforeAll(async () => {
    await db.query(`DELETE FROM accounts WHERE name IN ($1, $2, $3)`, [CAT, CAT_XFER, CAT_OFF]);
    const mk = (name, extra) => db.query(
      `INSERT INTO accounts (name, account_type, section, currency, is_transfer, is_active)
       VALUES ($1, 'income', 'profit_loss', 'USD', $2, $3) RETURNING id`, [name, ...extra]);
    catId = (await mk(CAT, [false, true])).rows[0].id;
    xferId = (await mk(CAT_XFER, [true, true])).rows[0].id;
    offId = (await mk(CAT_OFF, [false, false])).rows[0].id;
  });

  afterAll(async () => {
    await cleanup();
    await db.query(`DELETE FROM accounts WHERE name IN ($1, $2, $3)`, [CAT, CAT_XFER, CAT_OFF]);
  });

  // ── manual ────────────────────────────────────────────────────────────────
  test('manual: the Tradier case — the gap books to the named category on the statement date', async () => {
    await freshAccount({ mode: 'calibrate' });
    await tx('2026-02-25', 5000);
    await tx('2026-06-30', 999, 'mtm');
    await tx(D, 489, 'mtm');                       // fin on D = 6,488, mtm rows included
    await setManualBalance(acctId, { balance: 6722, balanceDate: D });

    const dry = await reconcileManual(acctId, { action: 'adjust', categoryId: catId, dryRun: true });
    expect(dry).toMatchObject({ mode: 'adjust', date: D, computed: 6488, expected: 6722, amount: 234, category_id: catId, refused: false });
    expect(await adjustRows()).toHaveLength(0);

    const out = await reconcileManual(acctId, {
      action: 'adjust', categoryId: catId, dryRun: false,
      expect: { date: dry.date, amount: dry.amount, category_id: dry.category_id },
    });
    expect(out.applied).toBe(true);
    const rows = await adjustRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ category_id: catId, d: D, description1: 'Reconcile adjustment', accepted: true });
    expect(Number(rows[0].amount)).toBeCloseTo(234, 2);

    const row = (await manualBalanceReconcile({})).accounts.find((x) => x.account_id === acctId);
    expect(row.drift).toBeCloseTo(0, 2);           // the row closes
    const open = (await db.query(`SELECT opening_balance FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(Number(open.opening_balance)).toBe(0);  // nothing hidden in the plug
  });

  test('manual: "remember" stores the category, and a later run with none uses it', async () => {
    await freshAccount();
    await setManualBalance(acctId, { balance: 100, balanceDate: D });
    await reconcileManual(acctId, { action: 'adjust', categoryId: catId, dryRun: false, remember: true });
    const a = (await db.query(`SELECT reconcile_offset_category_id FROM accounts WHERE id=$1`, [acctId])).rows[0];
    expect(a.reconcile_offset_category_id).toBe(catId);

    await setManualBalance(acctId, { balance: 150, balanceDate: '2026-09-30' });
    const dry = await reconcileManual(acctId, { action: 'adjust', dryRun: true });
    expect(dry).toMatchObject({ category_id: catId, amount: 50 });

    const row = (await manualBalanceReconcile({})).accounts.find((x) => x.account_id === acctId);
    expect(row.offset_category_id).toBe(catId);    // the list pre-fills from it
  });

  test('manual: no category given and none remembered is refused', async () => {
    await freshAccount();
    await setManualBalance(acctId, { balance: 100, balanceDate: D });
    await expect(reconcileManual(acctId, { action: 'adjust', dryRun: true })).rejects.toThrow(/choose the category/);
  });

  test('a transfer, an inactive or a balance-sheet category is refused, and nothing is written', async () => {
    await freshAccount();
    await setManualBalance(acctId, { balance: 100, balanceDate: D });
    await expect(reconcileManual(acctId, { action: 'adjust', categoryId: xferId, dryRun: false }))
      .rejects.toThrow(/is a transfer/);
    await expect(reconcileManual(acctId, { action: 'adjust', categoryId: offId, dryRun: false }))
      .rejects.toThrow(/inactive/);
    await expect(reconcileManual(acctId, { action: 'adjust', categoryId: acctId, dryRun: false }))
      .rejects.toThrow(/not an income or expense category/);
    expect(await adjustRows()).toHaveLength(0);
  });

  test('a zero difference writes nothing', async () => {
    await freshAccount();
    await tx('2026-08-01', 100);
    await setManualBalance(acctId, { balance: 100, balanceDate: D });
    const out = await reconcileManual(acctId, { action: 'adjust', categoryId: catId, dryRun: false });
    expect(out.applied).toBe(true);
    expect(out.amount).toBe(0);
    expect(await adjustRows()).toHaveLength(0);
  });

  test('an apply whose figures moved is PREVIEW_STALE and writes nothing', async () => {
    await freshAccount();
    await setManualBalance(acctId, { balance: 100, balanceDate: D });
    const dry = await reconcileManual(acctId, { action: 'adjust', categoryId: catId, dryRun: true });
    await tx('2026-08-15', 30);
    await expect(reconcileManual(acctId, {
      action: 'adjust', categoryId: catId, dryRun: false,
      expect: { date: dry.date, amount: dry.amount, category_id: dry.category_id },
    })).rejects.toMatchObject({ code: 'PREVIEW_STALE' });
    expect(await adjustRows()).toHaveLength(0);
  });

  test('manual liability: the typed figure is already in fin sign — no flip', async () => {
    await freshAccount({ type: 'liability' });
    await tx('2026-08-01', -500);                  // fin owes 500
    await setManualBalance(acctId, { balance: -520, balanceDate: D });
    const dry = await reconcileManual(acctId, { action: 'adjust', categoryId: catId, dryRun: true });
    expect(dry.amount).toBeCloseTo(-20, 2);        // 20 more owed → −20 on the liability
  });

  // ── fed ───────────────────────────────────────────────────────────────────
  test('fed: measured against the observation accrue would pick, dated the day it speaks for', async () => {
    await freshAccount({ fed: true, mode: 'accrue' });
    await tx('2026-11-01', 539.81, 'bank-feed');
    await seedFeed(562.12, '2026-11-30', '2026-11-30'); // speaks for 11-29 (synced 11-30)
    const dry = await reconcileToFeed(acctId, { action: 'adjust', categoryId: catId, dryRun: true, asOf: '2026-12-01' });
    expect(dry).toMatchObject({ mode: 'adjust', date: '2026-11-29', feed_date: '2026-11-30', amount: 22.31, refused: false });
  });

  test('fed liability with feed_sign = -1: the feed figure is negated before the gap is taken', async () => {
    await freshAccount({ type: 'liability', fed: true, mode: 'calibrate', feedSign: -1 });
    await tx('2026-11-01', -1000, 'bank-feed');    // fin: owes 1,000
    await seedFeed(1050, '2026-11-20', '2026-11-21'); // bank reports 1,050 owed, positive
    const dry = await reconcileToFeed(acctId, { action: 'adjust', categoryId: catId, dryRun: true, asOf: '2026-12-01' });
    expect(dry.expected).toBe(-1050);
    expect(dry.amount).toBeCloseTo(-50, 2);
  });

  test('fed: bookDate is refused on an adjustment, and an unknown action is refused first', async () => {
    await freshAccount({ fed: true, mode: 'accrue' });
    await seedFeed(100, '2026-11-20', '2026-11-21');
    await expect(reconcileToFeed(acctId, { action: 'adjust', categoryId: catId, dryRun: true, bookDate: '2026-11-30' }))
      .rejects.toThrow(/bookDate does not apply/);
    await expect(reconcileToFeed(acctId, { action: 'bogus', dryRun: true })).rejects.toThrow(/unknown action 'bogus'/);
  });

  test('fed: a pinned observation (balanceDate) is used even when a newer one exists', async () => {
    await freshAccount({ fed: true, mode: 'accrue' });
    await tx('2026-11-01', 1000, 'bank-feed');
    await seedFeed(1010, '2026-11-10', '2026-11-11');
    await seedFeed(1500, '2026-11-20', '2026-11-21');
    const dry = await reconcileToFeed(acctId, {
      action: 'adjust', categoryId: catId, dryRun: true, asOf: '2026-12-01', balanceDate: '2026-11-10',
    });
    expect(dry).toMatchObject({ feed_date: '2026-11-10', date: '2026-11-10', amount: 10 });
  });
});

dbDescribe('statement upload vs a reconcile adjustment — CR107 P1 (DB)', () => {
  const { classifyRows } = require('../manualStatementImport');
  const ACCT = 'TestAdjustUploadAcct';
  let acctId;

  afterAll(async () => {
    await db.query(`DELETE FROM transactions WHERE account_id IN (SELECT id FROM accounts WHERE name = $1)`, [ACCT]);
    await db.query(`DELETE FROM accounts WHERE name = $1`, [ACCT]);
  });

  test('a real row of the same amount and date is NEW, not a duplicate of the adjustment', async () => {
    await db.query(`DELETE FROM transactions WHERE account_id IN (SELECT id FROM accounts WHERE name = $1)`, [ACCT]);
    await db.query(`DELETE FROM accounts WHERE name = $1`, [ACCT]);
    acctId = (await db.query(
      `INSERT INTO accounts (name, account_type, section, currency) VALUES ($1, 'asset', 'balance_sheet', 'USD') RETURNING id`,
      [ACCT])).rows[0].id;
    const row = { external_id: 'stmt-1', transaction_date: '2026-08-31', amount: 234, currency: 'USD', description: 'OPTION PREMIUM' };

    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted, description1)
       VALUES ('2026-08-31', 234, 'USD', $1, 'reconcile_adjust', TRUE, 'Reconcile adjustment')`, [acctId]);
    let out = await classifyRows(acctId, [row]);
    expect(out.rows[0].classification).toBe('new');

    // control: the same row against a real ledger twin IS a duplicate — the
    // matcher still works, only the adjustment is out of its candidates.
    await db.query(
      `INSERT INTO transactions (transaction_date, amount, currency, account_id, source, accepted, description1)
       VALUES ('2026-08-31', 234, 'USD', $1, 'manual', TRUE, 'OPTION PREMIUM')`, [acctId]);
    out = await classifyRows(acctId, [row]);
    expect(out.rows[0].classification).toBe('ledger-duplicate');
  });
});

afterAll(() => db.close());
