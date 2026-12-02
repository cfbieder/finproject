import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AccountPicker, { buildHierarchyOptions } from "../../components/AccountPicker/AccountPicker.jsx";
import CategorySelector from "../../components/CategorySelector/CategorySelector.jsx";
import {
  computeTransactionBaseAmount,
  useTransactionExchangeRates,
  useTransactionCurrencyOptions,
} from "./TransactionTable.jsx";
import { useCoa } from "../../hooks/useCoa.js";
import Rest from "../../js/rest.js";
import { useToast } from "../../contexts";
import { getToday } from "../../utils/dateHelpers.js";
import { evaluateAmountFormula, isFormula } from "../../utils/amountFormula.js";
import "./ManualEntryForm.css";

/**
 * The one manual-entry form (CR025), used by the Manual entry page and by the
 * Ledger's Add drawer. Saves a single actual transaction (source='manual',
 * accepted). After a save that keeps the form open, account/date/currency stay
 * and the rest clears, so a run of entries is fast.
 *
 * Props:
 *  - defaultAccountName: pre-selects this account once the account list loads.
 *  - onSaved({ accountId, accountName, keepOpen }): called after each save.
 *  - onCancel: when given, the form is in "drawer" mode — a Cancel button plus
 *    "Add & close" (Enter) and "Add another". Without it, the single button
 *    always keeps the form open (the page's behaviour).
 */
export default function ManualEntryForm({ defaultAccountName = "", onSaved, onCancel, className = "" }) {
  const { showSuccess, showError } = useToast();
  const { plTree } = useCoa();
  const rates = useTransactionExchangeRates();
  const currencyOptions = useTransactionCurrencyOptions();

  const [accounts, setAccounts] = useState([]);
  const [accountOptions, setAccountOptions] = useState([]);
  const [categories, setCategories] = useState([]);

  // sticky after save
  const [accountId, setAccountId] = useState("");
  // Local calendar date — toISOString() would hand back yesterday in the hours
  // after local midnight east of UTC.
  const [date, setDate] = useState(getToday);
  const [currency, setCurrency] = useState("USD");
  // cleared after save
  const [amount, setAmount] = useState("");
  const [baseAmount, setBaseAmount] = useState("");
  const [baseEdited, setBaseEdited] = useState(false);
  const [category, setCategory] = useState("");
  const [description1, setDescription1] = useState("");
  const [showMore, setShowMore] = useState(false);
  const [description2, setDescription2] = useState("");
  const [memo, setMemo] = useState("");
  const [note, setNote] = useState("");
  const [labels, setLabels] = useState("");

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const amountRef = useRef(null);

  useEffect(() => {
    (async () => {
      try {
        const rows = await Rest.fetchAccountsV2({ activeOnly: true, leafOnly: true });
        setAccounts(rows);
        setAccountOptions(buildHierarchyOptions(rows));
        const preset = defaultAccountName ? rows.find((a) => a.name === defaultAccountName) : null;
        if (preset) {
          setAccountId(preset.id);
          if (preset.currency) setCurrency(preset.currency);
        }
      } catch (e) {
        setError(e.message);
      }
      try {
        setCategories(await Rest.fetchCategoriesV2({ activeOnly: true }));
      } catch {
        /* category is optional */
      }
    })();
    // Preset applies once, on load; the user may change the account afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onAccountChange = (id) => {
    const newId = id ? Number(id) : "";
    setAccountId(newId);
    const a = accounts.find((x) => x.id === newId);
    if (a?.currency) setCurrency(a.currency);
  };

  // The amount may be typed as arithmetic ("11,000-9,600"); a plain number is
  // the trivial case of the same parse. Evaluated, never eval'd.
  const parsed = useMemo(() => (amount.trim() ? evaluateAmountFormula(amount) : null), [amount]);
  const amt = parsed?.ok ? parsed.value : NaN;
  const amtValid = Number.isFinite(amt) && amt !== 0;
  // Shown only when the field holds more than a plain number, so the figure
  // that will be stored is confirmed before it is committed.
  const amountPreview = isFormula(amount) ? parsed : null;

  // FX: recompute USD base on amount/currency/date change unless manually edited.
  useEffect(() => {
    if (baseEdited) return;
    if (!amtValid) { setBaseAmount(""); return; }
    if (currency === "USD") { setBaseAmount(amt.toFixed(2)); return; }
    const base = computeTransactionBaseAmount(amt, currency, rates);
    setBaseAmount(Number.isFinite(base) ? base.toFixed(2) : ""); // blank → no rate
  }, [currency, rates, baseEdited, amt, amtValid]);

  const fxMissing = currency !== "USD" && amtValid && baseAmount === "";
  const canSave = !!accountId && !!date && amtValid && !fxMissing && !saving;

  const handleSave = useCallback(
    async (e) => {
      e?.preventDefault();
      // Drawer mode: Enter submits via the first submit button ("Add & close").
      const keepOpen = !onCancel || e?.nativeEvent?.submitter?.dataset?.keepOpen === "true";
      if (parsed && !parsed.ok) { setError(parsed.error); return; }
      if (!accountId || !date || !amtValid) return;
      if (fxMissing) {
        setError("No USD rate found for this currency/date — enter the Base amount (USD) manually.");
        return;
      }
      setSaving(true);
      setError("");
      try {
        const category_id = category ? categories.find((c) => c.name === category)?.id ?? null : null;
        const base = currency === "USD" ? amt : parseFloat(baseAmount);
        const payload = {
          transaction_date: date,
          account_id: Number(accountId),
          amount: amt,
          currency,
          base_amount: Number.isFinite(base) ? base : amt,
          base_currency: "USD",
          category_id,
          description1: description1 || null,
          description2: description2 || null,
          memo: memo || null,
          note: note || null,
          labels: labels || null,
          source: "manual",
          accepted: true,
        };
        const res = await fetch(Rest.buildUrl("/api/v2/transactions"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const b = await res.json().catch(() => null);
          throw new Error(b?.error || "Failed to add transaction");
        }
        const accountName = accounts.find((a) => a.id === Number(accountId))?.name || "";
        showSuccess(accountName ? `Transaction added to ${accountName}` : "Transaction added");
        // reset (keep account/date/currency; clear the rest; refocus amount)
        setAmount("");
        setBaseAmount("");
        setBaseEdited(false);
        setCategory("");
        setDescription1("");
        setDescription2("");
        setMemo("");
        setNote("");
        setLabels("");
        amountRef.current?.focus();
        await onSaved?.({ accountId: Number(accountId), accountName, keepOpen });
      } catch (err) {
        setError(err.message);
        showError?.(err.message);
      } finally {
        setSaving(false);
      }
    },
    [onCancel, onSaved, parsed, accountId, accounts, date, amtValid, fxMissing, category, categories,
     currency, amt, baseAmount, description1, description2, memo, note, labels, showSuccess, showError]
  );

  return (
    <form className={`mte-form ${className}`} onSubmit={handleSave}>
      <div className="mte-field">
        <label className="mte-label">Account *</label>
        <AccountPicker
          value={accountId}
          options={accountOptions}
          placeholder="Search accounts…"
          onChange={onAccountChange}
        />
      </div>

      <div className="mte-row">
        <div className="mte-field">
          <label className="mte-label">Date *</label>
          <input type="date" className="mte-input" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="mte-field">
          <label className="mte-label">Currency</label>
          <select className="mte-input" value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {(currencyOptions || []).map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="mte-row">
        <div className="mte-field">
          <label className="mte-label">Amount * <span className="mte-hint">(negative = outflow)</span></label>
          <input
            ref={amountRef}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            className="mte-input"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.00 — or a sum: 11,000-9,600"
          />
          {amountPreview && (
            <p className={`mte-amount-preview${amountPreview.ok ? "" : " mte-amount-preview--error"}`}>
              {amountPreview.ok
                ? `= ${amountPreview.value.toLocaleString(undefined, {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })} ${currency}`
                : amountPreview.error}
            </p>
          )}
        </div>
        <div className="mte-field">
          <label className="mte-label">
            Base amount (USD)
            {currency !== "USD" && <span className="mte-hint"> (auto from FX, editable)</span>}
          </label>
          <input
            type="number"
            step="0.01"
            className={`mte-input ${fxMissing ? "mte-input--warn" : ""}`}
            value={baseAmount}
            disabled={currency === "USD"}
            onChange={(e) => { setBaseAmount(e.target.value); setBaseEdited(true); }}
            placeholder={fxMissing ? "no FX rate — enter manually" : "0.00"}
          />
        </div>
      </div>
      {fxMissing && (
        <div className="mte-warn">No nearby USD rate for {currency} on {date} — enter the Base amount (USD) manually.</div>
      )}

      <div className="mte-field">
        <label className="mte-label">Category</label>
        {plTree?.length > 0 ? (
          <CategorySelector
            plTree={plTree}
            selectedCategories={category ? [category] : []}
            onCategoriesChange={(sel) => setCategory(sel.length ? sel[sel.length - 1] : "")}
            categoryGroupOptions={[]}
          />
        ) : (
          <input className="mte-input" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="Category" />
        )}
      </div>

      <div className="mte-field">
        <label className="mte-label">Description</label>
        <input className="mte-input" value={description1} onChange={(e) => setDescription1(e.target.value)} placeholder="Description" />
      </div>

      <button type="button" className="mte-more-toggle" onClick={() => setShowMore((s) => !s)}>
        {showMore ? "− Less" : "+ More (description 2 / memo / note / labels)"}
      </button>
      {showMore && (
        <div className="mte-more">
          <div className="mte-field">
            <label className="mte-label">Description 2</label>
            <input className="mte-input" value={description2} onChange={(e) => setDescription2(e.target.value)} />
          </div>
          <div className="mte-field">
            <label className="mte-label">Memo</label>
            <input className="mte-input" value={memo} onChange={(e) => setMemo(e.target.value)} />
          </div>
          <div className="mte-field">
            <label className="mte-label">Note</label>
            <input className="mte-input" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <div className="mte-field">
            <label className="mte-label">Labels</label>
            <input className="mte-input" value={labels} onChange={(e) => setLabels(e.target.value)} />
          </div>
        </div>
      )}

      {error && <div className="mte-error">{error}</div>}

      {onCancel ? (
        <div className="mte-actions">
          <button type="button" className="btn btn--sm btn--outline" onClick={onCancel} disabled={saving}>
            Cancel
          </button>
          {/* DOM order sets the Enter default ("Add & close"); CSS order puts it on the right. */}
          <button
            type="submit"
            className="btn btn--sm btn--primary mte-actions__last"
            data-keep-open="false"
            disabled={!canSave}
          >
            {saving ? "Adding…" : "Add & close"}
          </button>
          <button type="submit" className="btn btn--sm btn--outline" data-keep-open="true" disabled={!canSave}>
            Add another
          </button>
        </div>
      ) : (
        <div className="mte-actions">
          <button type="submit" className="btn btn--primary" disabled={!canSave}>
            {saving ? "Adding…" : "Add transaction"}
          </button>
        </div>
      )}
    </form>
  );
}
