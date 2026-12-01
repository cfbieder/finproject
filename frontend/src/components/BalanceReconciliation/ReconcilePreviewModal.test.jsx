import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import ReconcilePreviewModal from "./ReconcilePreviewModal.jsx";

/**
 * The refused state (CR080 guards + CR087 P0c preview).
 *
 * Regression: a refused accrue preview used to render "Accrual −2.52 · Books to
 * Interest Income · Dated 2026-08-30" with Apply enabled — a proposal for a
 * transaction the server had already decided it would not write. Clicking Apply
 * changed nothing but a toast. These pin that the dialog states the outcome.
 */

const account = { account_id: 8, name: "Wise - USD", currency: "USD", reconcile_mode: "accrue" };
const fmtNum = (n) => (n == null ? "—" : Number(n).toFixed(2));

const refusedPreview = {
  mode: "accrue",
  feed_date: "2026-09-01",
  book_date: "2026-08-30",
  accrual_amount: -2.52,
  category_name: "Interest Income",
  implied_apy: -0.0476,
  period_days: 5,
  implausible: true,
  refused: true,
  applied: false,
  note: "-2.52 over 5 day(s) on 3862.29 implies -4.76%/yr, outside the plausible band.",
};

const okPreview = { ...refusedPreview, accrual_amount: 1.52, implied_apy: 0.0287, implausible: false, refused: false, note: undefined };

const renderModal = (preview) =>
  render(
    <ReconcilePreviewModal
      open
      preview={preview}
      account={account}
      busy={false}
      error={null}
      stale={false}
      onCancel={() => {}}
      onApply={() => {}}
      fmtNum={fmtNum}
    />
  );

afterEach(cleanup);

describe("ReconcilePreviewModal — refused", () => {
  it("offers no Apply, and closes rather than cancels", () => {
    renderModal(refusedPreview);
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    // "Cancel" implies an action is pending. Nothing is; there is only Close
    // (the footer's, alongside Modal's own ✕ — same name, same effect).
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Close" }).length).toBeGreaterThan(0);
  });

  it("states the outcome and the reason", () => {
    renderModal(refusedPreview);
    expect(screen.getByText("Not booked")).toBeTruthy();
    expect(screen.getByText(/Refused — nothing was written/)).toBeTruthy();
    expect(screen.getByText(/outside the plausible band/)).toBeTruthy();
  });

  it("names the figure a gap, and drops the category nothing books to", () => {
    renderModal(refusedPreview);
    expect(screen.getByText("Gap (not booked)")).toBeTruthy();
    expect(screen.queryByText("Accrual")).toBeNull();
    expect(screen.queryByText("Books to")).toBeNull();
    expect(screen.queryByText("Interest Income")).toBeNull();
    // The evidence for the refusal stays on the page.
    expect(screen.getByText("-4.76%/yr over 5d")).toBeTruthy();
  });

  it("a plausible preview is still a proposal with an Apply", () => {
    renderModal(okPreview);
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByText("Accrual")).toBeTruthy();
    expect(screen.getByText("Books to")).toBeTruthy();
    expect(screen.queryByText(/Refused/)).toBeNull();
  });
});

/**
 * CR089 P1 — the observation is this ROW's question, asked in its own dialog. It used to be a
 * page-level box that silently applied to every row reconciled while it was set.
 */
describe("ReconcilePreviewModal — the observation to mark against", () => {
  const mtmAccount = { account_id: 3, name: "Fidelity Stocks", currency: "USD", reconcile_mode: "mtm" };
  const staleMtm = {
    mode: "mtm", feed_date: "2026-08-31", month_end: "2026-08-31", mtm_amount: 24352.57,
    refused: true, applied: false, note: "synced before 2026-08-31 ended",
    later_observations: [
      { balance_date: "2026-09-02", balance: 1000000, synced_on: "2026-09-02" },
      { balance_date: "2026-09-03", balance: 1000500, synced_on: "2026-09-03" },
    ],
  };
  const renderWith = (props) =>
    render(
      <ReconcilePreviewModal
        open account={mtmAccount} busy={false} error={null} stale={false}
        onCancel={() => {}} onApply={() => {}} fmtNum={fmtNum} {...props}
      />
    );

  it("pre-fills the first later observation but does not apply it", () => {
    const onBalanceDateChange = vi.fn();
    renderWith({ preview: staleMtm, onBalanceDateChange });
    expect(screen.getByLabelText(/Mark against balance dated/).value).toBe("2026-09-02");
    expect(onBalanceDateChange).not.toHaveBeenCalled();
    expect(screen.getByText(/engine's own pick/)).toBeTruthy();
  });

  it("picking a candidate re-previews against it", () => {
    const onBalanceDateChange = vi.fn();
    renderWith({ preview: staleMtm, onBalanceDateChange });
    fireEvent.click(screen.getByRole("button", { name: "2026-09-03" }));
    expect(onBalanceDateChange).toHaveBeenCalledWith("2026-09-03");
  });

  it("a chosen date can be changed back to the engine's pick", () => {
    const onBalanceDateChange = vi.fn();
    renderWith({ preview: { ...staleMtm, refused: false }, balanceDate: "2026-09-02", onBalanceDateChange });
    expect(screen.getByText(/measured against the balance dated 2026-09-02/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Engine's pick" }));
    expect(onBalanceDateChange).toHaveBeenCalledWith("");
  });

  it("a calibrate row is not asked", () => {
    render(
      <ReconcilePreviewModal
        open account={{ ...mtmAccount, reconcile_mode: "calibrate" }}
        preview={{ mode: "calibrate", feed_date: "2026-09-01", old_opening: 0, new_opening: 1 }}
        busy={false} error={null} stale={false} fmtNum={fmtNum}
        onCancel={() => {}} onApply={() => {}} onBalanceDateChange={() => {}}
      />
    );
    expect(screen.queryByLabelText(/Mark against balance dated/)).toBeNull();
  });
});

/**
 * "Book anyway" — a refused MTM booked deliberately. At 2026-09-30 a bank-feed
 * stall left no observation the guards would accept, and the only way to book
 * the month was a script. Armed by an explicit acknowledgement; mtm only.
 */
describe("ReconcilePreviewModal — book a refused MTM anyway", () => {
  const mtmAccount = { account_id: 3, name: "Fidelity Bond", currency: "USD", reconcile_mode: "mtm" };
  const refusedMtm = {
    mode: "mtm", feed_date: "2026-10-02", month_end: "2026-09-30", mtm_amount: -23110.86,
    refused: true, applied: false, note: "feed balance unchanged across three syncs",
    later_observations: [],
  };
  const renderWith = (props) =>
    render(
      <ReconcilePreviewModal
        open account={mtmAccount} busy={false} error={null} stale={false}
        onCancel={() => {}} onApply={() => {}} fmtNum={fmtNum} {...props}
      />
    );

  it("is disarmed until the figure is acknowledged, then calls onForce", () => {
    const onForce = vi.fn();
    renderWith({ preview: refusedMtm, onForce });
    const button = screen.getByRole("button", { name: /Book anyway: -23110\.86 USD on 2026-09-30/ });
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(onForce).toHaveBeenCalledTimes(1);
  });

  it("is not offered on a refused accrue, nor without a handler", () => {
    render(
      <ReconcilePreviewModal
        open account={account} preview={refusedPreview} busy={false} error={null} stale={false}
        onCancel={() => {}} onApply={() => {}} fmtNum={fmtNum} onForce={() => {}}
      />
    );
    expect(screen.queryByRole("button", { name: /Book anyway/ })).toBeNull();
    cleanup();
    renderWith({ preview: refusedMtm });
    expect(screen.queryByRole("button", { name: /Book anyway/ })).toBeNull();
  });

  it("is not offered when the preview is not refused", () => {
    renderWith({ preview: { ...refusedMtm, refused: false }, onForce: () => {} });
    expect(screen.queryByRole("button", { name: /Book anyway/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
  });
});

describe("ReconcilePreviewModal — statement source (CR107 P0)", () => {
  const acct = { account_id: 51, name: "CVC Fund VIII", currency: "EUR", reconcile_mode: "mtm" };
  const base = {
    mode: "mtm", month_end: "2026-06-30", entered_date: "2026-06-30", entered_balance: 590814,
    computed_excl_mtm: 594365.81, mtm_amount: -3551.81, refused: false, applied: false,
  };
  const show = (preview) => render(
    <ReconcilePreviewModal open source="statement" preview={preview} account={acct} busy={false}
      error={null} stale={false} onCancel={() => {}} onApply={() => {}} fmtNum={fmtNum} />
  );

  it("labels a statement preview by its date, not a feed observation", () => {
    show({ ...base, replaces_amount: null });
    expect(screen.getByText("Reconcile to statement")).toBeTruthy();
    expect(screen.getByText("Statement dated")).toBeTruthy();
    expect(screen.queryByText("Feed observation")).toBeNull();
  });

  it("a mark already on the date is shown as replaced, with a zero net change", () => {
    show({ ...base, replaces_amount: -3551.81 });
    expect(screen.getByText("Mark already booked that day")).toBeTruthy();
    expect(screen.getByText("MTM entry (replaces it)")).toBeTruthy();
    const net = screen.getByText("Net change").parentElement;
    expect(net.textContent).toContain("0.00");
  });
});
