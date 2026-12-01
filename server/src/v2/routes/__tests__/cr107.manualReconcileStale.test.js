/**
 * CR107 P0 — the manual reconcile route's 409 contract.
 *
 * Both clients (the desktop dialog and the phone) re-show the server's CURRENT
 * figures from `current` when an apply no longer matches its preview. Their
 * tests mock this response, so the shape is pinned here: status 409,
 * `code: 'PREVIEW_STALE'`, `current` = the engine's summary. And `expect` only
 * travels on an apply — a preview has nothing to compare against.
 */

const express = require('express');
const http = require('http');

const mockReconcile = jest.fn();
jest.mock('../../services/reconcileManual', () => ({
  reconcileManual: (...a) => mockReconcile(...a),
  setManualBalance: jest.fn(),
  resetOpeningBalance: jest.fn(),
  assertNotRegisterManaged: jest.fn(),
}));
jest.mock('../../repositories/manualReconciliation', () => ({ manualBalanceReconcile: jest.fn() }));

const router = require('../manualCalibration');

function post(path, body) {
  const app = express();
  app.use(express.json());
  app.use('/m', router);
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const req = http.request({
        hostname: 'localhost', port: server.address().port, path: `/m${path}`,
        method: 'POST', headers: { 'Content-Type': 'application/json' },
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data) }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      req.write(JSON.stringify(body));
      req.end();
    });
  });
}

describe('POST /manual-calibration/reconcile/:id — CR107 P0', () => {
  beforeEach(() => mockReconcile.mockReset());

  test('PREVIEW_STALE → 409 with code and the current figures', async () => {
    const current = { mode: 'mtm', entered_date: '2026-09-30', mtm_amount: -100, refused: false };
    mockReconcile.mockImplementation(async () => {
      const err = new Error('The figures changed after you previewed them, so nothing was written.');
      err.code = 'PREVIEW_STALE';
      err.summary = current;
      throw err;
    });
    const res = await post('/reconcile/51', { dryRun: false, expect: { mtm_amount: -90 } });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PREVIEW_STALE');
    expect(res.body.current).toEqual(current);
  });

  test('expect is passed on an apply and dropped on a preview', async () => {
    mockReconcile.mockResolvedValue({ applied: false });
    await post('/reconcile/51', { dryRun: true, expect: { mtm_amount: 1 } });
    expect(mockReconcile.mock.calls[0][1].expect).toBeNull();
    await post('/reconcile/51', { dryRun: false, expect: { mtm_amount: 1 } });
    expect(mockReconcile.mock.calls[1][1].expect).toEqual({ mtm_amount: 1 });
  });

  test('any other failure is a 400 with the message', async () => {
    mockReconcile.mockRejectedValue(new Error('no manual balance for account 51'));
    const res = await post('/reconcile/51', { dryRun: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no manual balance/);
  });
});
