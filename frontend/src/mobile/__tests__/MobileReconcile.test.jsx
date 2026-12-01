import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

/**
 * CR107 P0 — the phone's manual reconcile.
 *
 * It used to send `bookDate: lastMonthEnd()` with no preview: a statement typed
 * for 09/30 was booked as an 11/30 mark against two months of real activity.
 * Now tap 1 is a dry run whose figure the button names, tap 2 books exactly that
 * figure (`expect`), and a refused run books nothing.
 */

const MANUAL = [{
  account_id: 51, name: "CVC Fund VIII", currency: "EUR", reconcile_mode: "mtm",
  reconciled: false, drift: -100, computed_balance: 609844.37,
  entered_balance: 609744.37, entered_date: "2026-09-30",
}];

const DRY = {
  mode: "mtm", month_end: "2026-09-30", entered_date: "2026-09-30",
  entered_balance: 609744.37, mtm_amount: -100, refused: false, applied: false,
};

let dryResult = DRY;
let applyError = null;
const fetchJson = vi.fn(async (url, init) => {
  if (url.includes("bank-feed/balance-recon")) return { accounts: [] };
  // reconcile/ BEFORE recon — "…/reconcile/51" also contains "…/recon".
  if (url.includes("manual-calibration/reconcile/")) {
    const body = JSON.parse(init.body);
    if (!body.dryRun && applyError) throw applyError;
    return body.dryRun ? dryResult : { ...DRY, applied: true };
  }
  if (url.includes("manual-calibration/recon")) return { accounts: MANUAL };
  return {};
});

vi.mock("../../js/rest.js", () => ({
  default: { fetchJson: (...args) => fetchJson(...args) },
}));

const { default: MobileReconcile } = await import("../pages/MobileReconcile.jsx");

const reconcilePosts = () =>
  fetchJson.mock.calls
    .filter(([url]) => url.includes("manual-calibration/reconcile/"))
    .map(([, init]) => JSON.parse(init.body));

describe("MobileReconcile — manual rows (CR107 P0)", () => {
  beforeEach(() => { fetchJson.mockClear(); dryResult = DRY; applyError = null; });
  afterEach(cleanup);

  it("previews first, names the figure and the statement date, then books it with expect", async () => {
    render(<MobileReconcile />);
    fireEvent.click(await screen.findByRole("button", { name: /Preview/ }));
    const confirm = await screen.findByRole("button", { name: /Tap again: book \(100\.00\) EUR on 2026-09-30/ });
    expect(reconcilePosts()).toEqual([{ dryRun: true }]);

    fireEvent.click(confirm);
    await waitFor(() => expect(reconcilePosts()).toHaveLength(2));
    const apply = reconcilePosts()[1];
    expect(apply).toEqual({
      dryRun: false,
      expect: { entered_date: "2026-09-30", entered_balance: 609744.37, mtm_amount: -100 },
    });
    expect(apply.bookDate).toBeUndefined(); // never a page-chosen month-end
  });

  it("a refused preview books nothing and says why", async () => {
    dryResult = { ...DRY, refused: true, note: "MTM -100 is 20% of the entered balance — implausible." };
    render(<MobileReconcile />);
    fireEvent.click(await screen.findByRole("button", { name: /Preview/ }));
    await screen.findByText(/not booked — MTM -100 is 20%/);
    expect(reconcilePosts()).toEqual([{ dryRun: true }]);
    expect(screen.queryByRole("button", { name: /Tap again/ })).toBeNull();
  });

  const stale = (current) => Object.assign(new Error("The figures changed"), {
    status: 409, code: "PREVIEW_STALE", current,
  });

  it("a 409 re-arms the server's current figure for a fresh confirm", async () => {
    applyError = stale({ ...DRY, mtm_amount: -250 });
    render(<MobileReconcile />);
    fireEvent.click(await screen.findByRole("button", { name: /Preview/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Tap again: book \(100\.00\)/ }));
    await screen.findByRole("button", { name: /Tap again: book \(250\.00\) EUR on 2026-09-30/ });
    expect(screen.getByText(/the figures changed/)).toBeTruthy();
  });

  it("a 409 whose current figures are refused does not re-arm", async () => {
    applyError = stale({ ...DRY, mtm_amount: -250000, refused: true, note: "now implausible." });
    render(<MobileReconcile />);
    fireEvent.click(await screen.findByRole("button", { name: /Preview/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Tap again: book/ }));
    await screen.findByText(/not booked — now implausible\./);
    expect(screen.queryByRole("button", { name: /Tap again/ })).toBeNull();
  });

  it("a date that already has a mark shows the net change, not the gross entry", async () => {
    dryResult = { ...DRY, replaces_amount: -100 };
    render(<MobileReconcile />);
    fireEvent.click(await screen.findByRole("button", { name: /Preview/ }));
    await screen.findByRole("button", { name: /Tap again: re-mark 2026-09-30 \(net change 0\.00 EUR\)/ });
  });
});
