import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/**
 * CR107 P0 — the manual reconcile page: one date per statement, preview first.
 *
 * It used to write from a one-sentence confirm, with a page-level "Book MTM entry
 * as of" date that could point at a day with no statement.
 */

const ROWS = [{
  account_id: 51, name: "CVC Fund VIII", account_type: "asset", currency: "EUR",
  reconcile_mode: "mtm", holdings_enabled: false, opening_balance: 0,
  computed_balance: 609844.37, comparison_date: "2026-09-30",
  tx_after_count: 5, tx_after_sum: 4580.01,
  entered_balance: 609744.37, entered_date: "2026-09-30",
  drift: 100, reconciled: false,
}];

const PREVIEW = {
  mode: "mtm", month_end: "2026-09-30", entered_date: "2026-09-30",
  entered_balance: 609744.37, computed_excl_mtm: 609844.37, mtm_amount: -100,
  refused: false, applied: false,
};

const post = vi.fn(async (url, body) => (body?.dryRun ? PREVIEW : { ...PREVIEW, applied: true }));
vi.mock("../../js/rest.js", () => ({
  default: {
    get: vi.fn(async () => ({ asOf: "2026-12-01", accounts: ROWS })),
    post: (...a) => post(...a),
    put: vi.fn(), patch: vi.fn(), del: vi.fn(), unwrap: (x) => x,
  },
}));

const { default: ManualReconciliation } = await import("./ManualReconciliation.jsx");

const renderPage = () => render(<MemoryRouter><ManualReconciliation /></MemoryRouter>);

describe("ManualReconciliation (CR107 P0)", () => {
  beforeEach(() => {
    post.mockClear();
    post.mockImplementation(async (url, body) => (body?.dryRun ? PREVIEW : { ...PREVIEW, applied: true }));
  });
  afterEach(cleanup);

  it("has no page-level booking date box", async () => {
    renderPage();
    await screen.findByText("CVC Fund VIII");
    expect(screen.queryByText(/Book MTM entry as of/i)).toBeNull();
  });

  it("states the comparison date and the activity after it", async () => {
    renderPage();
    await screen.findByText("on 2026-09-30");
    expect(screen.getByText(/\+5 tx since: 4,580\.01 EUR/)).toBeTruthy();
  });

  it("Reconcile previews (dry run), and Apply books the previewed figure with expect", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Reconcile" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Reconcile to statement");
    expect(post.mock.calls[0][1]).toEqual({ dryRun: true });
    expect(within(dialog).getByText("Statement dated")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const body = post.mock.calls[1][1];
    expect(body).toEqual({
      dryRun: false,
      expect: { entered_date: "2026-09-30", entered_balance: 609744.37, mtm_amount: -100 },
    });
  });

  it("a 409 keeps the dialog open on the server's current figures, marked stale", async () => {
    const current = { ...PREVIEW, mtm_amount: -250, computed_excl_mtm: 609994.37 };
    post.mockImplementation(async (url, body) => {
      if (body?.dryRun) return PREVIEW;
      const err = new Error("The figures changed after you previewed them, so nothing was written.");
      err.status = 409; err.code = "PREVIEW_STALE"; err.current = current;
      throw err;
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Reconcile" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Statement dated");
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await within(dialog).findByText(/The figures moved and nothing was written/);
    expect(within(dialog).getByText(/\(250\.00\) EUR/)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Apply updated figures" })).toBeTruthy();
  });
});
