import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import ManualEntryForm from "../ManualEntryForm.jsx";

/**
 * The shared manual-entry form (Manual entry page + the Ledger's Add drawer).
 * Pins what the Ledger relies on: the preset account is what gets booked, a
 * typed sum is stored as its result, and the two drawer buttons differ only in
 * whether the drawer stays open.
 */

vi.mock("../../../js/rest", () => ({
  default: {
    fetchAccountsV2: vi.fn().mockResolvedValue([
      { id: 7, name: "PKO TFI", currency: "PLN", parent_id: null, section: "balance_sheet" },
      { id: 9, name: "Chase Checking", currency: "USD", parent_id: null, section: "balance_sheet" },
    ]),
    fetchCategoriesV2: vi.fn().mockResolvedValue([]),
    buildUrl: (p) => p,
  },
}));
vi.mock("../TransactionTable.jsx", () => ({
  computeTransactionBaseAmount: (amount) => amount / 4,
  useTransactionExchangeRates: () => ({}),
  useTransactionCurrencyOptions: () => ["USD", "PLN"],
}));
vi.mock("../../../hooks/useCoa.js", () => ({ useCoa: () => ({ plTree: [] }) }));
const showSuccess = vi.fn();
vi.mock("../../../contexts", () => ({ useToast: () => ({ showSuccess, showError: vi.fn() }) }));

let fetchMock;
beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  globalThis.fetch = fetchMock;
  showSuccess.mockClear();
});
afterEach(cleanup);

const amountInput = () => screen.getByPlaceholderText(/or a sum/);
const postedBody = () => JSON.parse(fetchMock.mock.calls[0][1].body);

async function renderWithPreset(props) {
  render(<ManualEntryForm defaultAccountName="PKO TFI" {...props} />);
  // Preset resolves once accounts load: the account's currency is selected.
  await waitFor(() => expect(screen.getByDisplayValue("PLN")).toBeTruthy());
}

describe("ManualEntryForm", () => {
  it("books to the preset account, stores a typed sum as its result, and closes on Add & close", async () => {
    const onSaved = vi.fn();
    await renderWithPreset({ onSaved, onCancel: vi.fn() });

    fireEvent.change(amountInput(), { target: { value: "100-25" } });
    expect(screen.getByText("= 75.00 PLN")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add & close" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(postedBody()).toMatchObject({
      account_id: 7,
      amount: 75,
      currency: "PLN",
      base_amount: 18.75,
      source: "manual",
      accepted: true,
    });
    expect(onSaved).toHaveBeenCalledWith({ accountId: 7, accountName: "PKO TFI", keepOpen: false });
    expect(showSuccess).toHaveBeenCalledWith("Transaction added to PKO TFI");
  });

  it("Add another keeps the drawer open and clears the amount", async () => {
    const onSaved = vi.fn();
    await renderWithPreset({ onSaved, onCancel: vi.fn() });

    fireEvent.change(amountInput(), { target: { value: "-40" } });
    fireEvent.click(screen.getByRole("button", { name: "Add another" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onSaved.mock.calls[0][0].keepOpen).toBe(true);
    expect(amountInput().value).toBe("");
  });

  it("on the page (no onCancel) has one button and always stays open", async () => {
    const onSaved = vi.fn();
    await renderWithPreset({ onSaved });

    expect(screen.queryByRole("button", { name: "Add & close" })).toBeNull();
    fireEvent.change(amountInput(), { target: { value: "12.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Add transaction" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onSaved.mock.calls[0][0].keepOpen).toBe(true);
    expect(postedBody().amount).toBe(12.5);
  });
});
