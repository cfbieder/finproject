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
  account_id: 52, name: "Tax Reserve - US", account_type: "liability", currency: "USD",
  reconcile_mode: "calibrate", holdings_enabled: false, opening_balance: 0,
  computed_balance: 0, comparison_date: "2026-09-30", tx_after_count: 0, tx_after_sum: 0,
  entered_balance: 0, entered_date: "2026-09-30", drift: 0, reconciled: true,
}, {
  account_id: 51, name: "CVC Fund VIII", account_type: "asset", currency: "EUR",
  reconcile_mode: "mtm", holdings_enabled: false, opening_balance: 0, offset_category_id: 76,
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
    fetchAccountsV2: vi.fn(async () => [
      { id: 76, name: "Option Trade", section: "profit_loss", is_transfer: false, parent_id: null },
    ]),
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

  it("books the difference to the remembered category, sending action, expect and remember", async () => {
    const ADJ = {
      mode: "adjust", date: "2026-09-30", entered_date: "2026-09-30", expected: 609744.37,
      computed: 609844.37, amount: -100, category_id: 76, category_name: "Option Trade",
      refused: false, applied: false,
    };
    post.mockImplementation(async (url, body) => {
      if (body?.action === "adjust") return body.dryRun ? ADJ : { ...ADJ, applied: true, remembered: true };
      return body?.dryRun ? PREVIEW : { ...PREVIEW, applied: true };
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Reconcile" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("button", { name: /Book the difference to a category instead/ }));
    const go = await within(dialog).findByRole("button", { name: "Preview booking" });
    await waitFor(() => expect(go.disabled).toBe(false));
    fireEvent.click(go);
    await waitFor(() => expect(post.mock.calls.at(-1)[1]).toEqual({ dryRun: true, action: "adjust", categoryId: 76 }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Book to Option Trade" }));
    await waitFor(() => expect(post.mock.calls.at(-1)[1]).toEqual({
      dryRun: false, action: "adjust", categoryId: 76, remember: true,
      expect: { date: "2026-09-30", amount: -100, category_id: 76 },
    }));
    await screen.findByText(/booked \(100\.00\) EUR to Option Trade dated 2026-09-30 \(remembered/);
  });

  it("opens on Needs review: a matched row is hidden until 'All' is chosen", async () => {
    renderPage();
    await screen.findByText("CVC Fund VIII");
    expect(screen.queryByText("Tax Reserve - US")).toBeNull();
    fireEvent.change(screen.getByTitle("Filter rows by reconciliation status"), { target: { value: "all" } });
    expect(await screen.findByText("Tax Reserve - US")).toBeTruthy();
    expect(screen.getByText("matches")).toBeTruthy();
  });

  it("shows the difference as the booked amount, red only when negative", async () => {
    renderPage();
    const row = (await screen.findByText("CVC Fund VIII")).closest("tr");
    // drift +100 (fin above the statement) → Reconcile books −100
    const cell = within(row).getByText("(100.00)");
    expect(cell.className).toContain("bfd-danger");
    expect(within(row).getByText("needs review")).toBeTruthy();
  });
});
