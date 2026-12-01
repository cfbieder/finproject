import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Rest from "../../js/rest.js";
import ResetOpeningPreviewModal from "./ResetOpeningPreviewModal.jsx";
import ReconcilePreviewModal from "../BalanceReconciliation/ReconcilePreviewModal.jsx";
import { differenceDisplay, DIFFERENCE_TITLE } from "../BalanceReconciliation/reconcileDisplay.jsx";
import { lastMonthEndISO } from "../MtmDateControl.jsx";
import { formatMoney } from "../Money/formatMoney.js";
// Reuse the bank-feed diagnostic styles (bfd-* / num / generate-report-button).
import "../../pages/BankFeedDiagnostic.css";
// The title row and "? Help" toggle share the bank-feed page's styles (CR107 P3a).
import "../BalanceReconciliation/BalanceReconciliation.css";

// CR087 P1 — one money contract, shared with `<Money>`. This surface states each
// row's currency in its own cell, so the figures themselves stay bare; what the
// shared helper fixes here is the locale (`toLocaleString(undefined, …)` renders
// 1.234,56 on a pl-PL browser) and null → `—` rather than a fabricated zero.
function fmtNum(n, decimals = 2) {
  return formatMoney(n, { currency: null, decimals });
}

function StatusPill({ label, kind }) {
  return <span className={`bfd-pill bfd-pill-${kind}`}>{label}</span>;
}

/**
 * ManualReconciliation (CR033) — the non-fed twin of BalanceReconciliation.
 * Per balance-sheet account WITHOUT a bank feed: fin's computed balance vs a
 * CURRENT balance the user types in, with the same source-aware "Reconcile"
 * action (brokerage → month-end Unrealized-G/L MTM entry; cash → re-anchor
 * opening_balance). No feed/sign toggles — the entered figure is already in
 * fin's signed convention. Self-contained: loads its own data on mount.
 *
 * CR107 P0 — ONE DATE PER STATEMENT (owner, 2026-12-01). Each row compares the
 * typed balance with fin's balance ON THE TYPED DATE, and Reconcile books on that
 * date. The page-level "Book MTM entry as of" box is gone: it could only point at a
 * day with no statement, which is how a 09/30 figure got booked as an 11/30 entry
 * against two months of real activity. Reconcile previews first (server dry run,
 * shared ReconcilePreviewModal) and applies with `expect`, so the figure written is
 * the figure shown — this page used to write from a one-sentence confirm.
 */
export default function ManualReconciliation() {
  const [recon, setRecon] = useState(null);
  const [reconcilingId, setReconcilingId] = useState(null);
  const [resettingId, setResettingId] = useState(null);
  const [msg, setMsg] = useState(null);
  // CR107 P0 — the reconcile preview: { account, data, error, stale }.
  const [preview, setPreview] = useState(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  // CR087 P1 — the reset-opening preview: { account, preview, stale, error, busy }.
  const [resetPreview, setResetPreview] = useState(null);
  const [savingMode, setSavingMode] = useState(null);
  const [savingBalanceId, setSavingBalanceId] = useState(null);
  const [edits, setEdits] = useState({}); // { [accountId]: "string being typed" }
  const [typeFilter, setTypeFilter] = useState("all"); // asset | liability
  // CR107 P3a — opens on what needs action; matched rows are one click away.
  const [statusFilter, setStatusFilter] = useState("review");
  const [showHelp, setShowHelp] = useState(false);
  // Default "as of" for a newly typed balance: the last month-end (owner, CR107 §8 Q4) —
  // statements are month-end, so the common case needs no date edit.
  const defaultBalanceDate = lastMonthEndISO();

  const load = async () => {
    try {
      const res = await Rest.get("/manual-calibration/recon");
      setRecon(res);
    } catch (err) {
      setMsg(`Failed to load — ${err.message}`);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const setMode = async (accountId, mode) => {
    setSavingMode(accountId);
    setMsg(null);
    try {
      await Rest.patch(`/manual-calibration/reconcile-mode/${accountId}`, { mode });
      await load();
    } catch (err) {
      setMsg(`mode change failed — ${err.message}`);
    } finally {
      setSavingMode(null);
    }
  };

  // edits[accountId] = { balance?: string, date?: string } (in-progress per-row edit)
  const patchEdit = (id, patch) => setEdits((ed) => ({ ...ed, [id]: { ...ed[id], ...patch } }));
  const clearEdit = (id) =>
    setEdits((ed) => {
      const { [id]: _drop, ...rest } = ed;
      return rest;
    });

  // Persist the typed balance + its as-of date (commits once when focus leaves
  // the cell). Skips when nothing was edited or the value/date is unchanged.
  const saveBalance = async (a) => {
    const e = edits[a.account_id];
    if (!e || (e.balance == null && e.date == null)) return; // nothing edited
    const rawBal = e.balance != null ? e.balance : a.entered_balance != null ? String(a.entered_balance) : "";
    const trimmed = String(rawBal).trim();
    if (trimmed === "") return;
    const val = Number(trimmed);
    if (!Number.isFinite(val)) {
      setMsg(`${a.name}: "${trimmed}" is not a number`);
      return;
    }
    // as-of date: the edited date, else the existing entry's date, else the last
    // month-end (CR107 §8 Q4).
    const date = (e.date != null ? e.date : a.entered_date) || defaultBalanceDate;
    if (a.entered_balance != null && val === Number(a.entered_balance) && date === a.entered_date) {
      clearEdit(a.account_id); // unchanged
      return;
    }
    setSavingBalanceId(a.account_id);
    setMsg(null);
    try {
      await Rest.put(`/manual-calibration/balance/${a.account_id}`, { balance: val, balanceDate: date });
      clearEdit(a.account_id);
      await load();
    } catch (err) {
      setMsg(`${a.name}: save failed — ${err.message}`);
    } finally {
      setSavingBalanceId(null);
    }
  };

  // Clear an account's entered balance (back to pending) — e.g. one entered with
  // the wrong date. Clears the local edit first so the cell-blur can't re-save.
  const resetBalance = async (a) => {
    clearEdit(a.account_id);
    setSavingBalanceId(a.account_id);
    setMsg(null);
    try {
      await Rest.del(`/manual-calibration/balance/${a.account_id}`);
      await load();
      setMsg(`${a.name}: entered balance cleared`);
    } catch (err) {
      setMsg(`${a.name}: clear failed — ${err.message}`);
    } finally {
      setSavingBalanceId(null);
    }
  };

  // CR107 P0 — preview first: a server dry run on the typed balance's date.
  const askReconcile = async (a) => {
    setMsg(null);
    setPreview({ account: a, data: null, error: null, stale: false });
    setPreviewBusy(true);
    try {
      const res = await Rest.post(`/manual-calibration/reconcile/${a.account_id}`, { dryRun: true });
      setPreview((p) => (p && p.account.account_id === a.account_id ? { ...p, data: res } : p));
    } catch (err) {
      setPreview((p) => (p && p.account.account_id === a.account_id
        ? { ...p, error: `Could not compute the preview — ${err.message}` } : p));
    } finally {
      setPreviewBusy(false);
    }
  };

  // "Reset opening" — zero the pre-history plug so the ledger starts at the
  // account's first real transaction.
  //
  // 🔴 CR087 P1. This used to build its confirmation from figures computed HERE
  // (`a.opening_balance`, `computed_balance − opening_balance`) while the write
  // is computed on the server, and the apply carried no expectation — so a row
  // that moved between render and click was written anyway, under a dialog that
  // looked verified. It now previews with a server dry run and applies against
  // what that preview returned; the server refuses anything else (409).
  const askResetOpening = async (a) => {
    setMsg(null);
    setResetPreview({ account: a, preview: null, stale: false, error: null, busy: false });
    setResettingId(a.account_id);
    try {
      const res = Rest.unwrap(
        await Rest.post(`/manual-calibration/reset-opening/${a.account_id}`, { dryRun: true })
      );
      setResetPreview((s) => (s && s.account.account_id === a.account_id
        ? { ...s, preview: res } : s));
    } catch (err) {
      setResetPreview((s) => (s && s.account.account_id === a.account_id
        ? { ...s, error: `Could not compute the preview — ${err.message}` } : s));
    } finally {
      setResettingId(null);
    }
  };

  const applyResetOpening = async (force = false) => {
    const state = resetPreview;
    const a = state?.account;
    const preview = state?.preview;
    if (!a || !preview) return;
    setResetPreview((s) => ({ ...s, busy: true, error: null }));
    setResettingId(a.account_id);
    try {
      const res = Rest.unwrap(
        await Rest.post(`/manual-calibration/reset-opening/${a.account_id}`, {
          dryRun: false,
          force,
          // What was on screen when the owner approved it. The server recomputes
          // and refuses if either figure has moved.
          expect: { old_opening: preview.old_opening, sum_tx: preview.sum_tx },
        })
      );
      // Blocked is not an error: a Quicken-calibrated account holds a computed
      // anchor rather than a plug, so the modal offers a deliberate override.
      if (res.blocked && !force) {
        setResetPreview((s) => ({ ...s, preview: res, busy: false, stale: false }));
        return;
      }
      setMsg(
        res.applied
          ? `${a.name}: opening_balance ${fmtNum(res.old_opening)} → 0 ` +
              `(computed ${fmtNum(res.computed_before)} → ${fmtNum(res.computed_after)})`
          : `${a.name}: ${res.note || "nothing to reset"}`
      );
      setResetPreview(null);
      await load();
    } catch (err) {
      // 409 — the figures moved. Show the server's CURRENT ones and let the
      // owner approve those; re-previewing would only recompute the same thing.
      if (err.status === 409 && err.current) {
        setResetPreview((s) => ({ ...s, preview: err.current, stale: true, busy: false, error: null }));
        return;
      }
      setResetPreview((s) => ({ ...s, busy: false, error: `Reset failed — ${err.message}` }));
    } finally {
      setResettingId(null);
    }
  };

  // CR107 P1 — preview booking the difference to a category instead of the mode.
  const runAdjustPreview = async (categoryId) => {
    const a = preview?.account;
    if (!a) return;
    setPreview({ account: a, data: null, error: null, stale: false });
    setPreviewBusy(true);
    try {
      const res = await Rest.post(`/manual-calibration/reconcile/${a.account_id}`, {
        dryRun: true, action: "adjust", categoryId,
      });
      setPreview((p) => (p ? { ...p, data: res } : p));
    } catch (err) {
      setPreview((p) => (p ? { ...p, error: `Could not compute the preview — ${err.message}` } : p));
    } finally {
      setPreviewBusy(false);
    }
  };

  // Apply what the preview showed. `force` is the dialog's "Book anyway" on a
  // refused (implausible) mtm. The approved figures travel as `expect`; the server
  // answers 409 with its current ones if anything moved, and writes nothing.
  const doReconcile = async (force = false, opts = {}) => {
    const a = preview?.account;
    const d = preview?.data;
    if (!a || !d) return;
    setPreviewBusy(true);
    setReconcilingId(a.account_id);
    setMsg(null);
    try {
      const body = d.mode === "adjust"
        ? {
            dryRun: false, action: "adjust", categoryId: d.category_id, remember: opts.remember === true,
            expect: { date: d.date, amount: d.amount, category_id: d.category_id },
          }
        : {
            dryRun: false,
            expect: d.mode === "mtm"
              ? { entered_date: d.entered_date, entered_balance: d.entered_balance, mtm_amount: d.mtm_amount }
              : { entered_date: d.entered_date, sum_tx: d.sum_tx, new_opening: d.new_opening },
            ...(force === true ? { force: true } : {}),
          };
      const res = await Rest.post(`/manual-calibration/reconcile/${a.account_id}`, body);
      setMsg(
        res.mode === "adjust" && res.applied === false
          ? `${a.name}: NOT booked — ${res.note || "refused"}`
          : res.mode === "adjust"
          ? `${a.name}: booked ${fmtNum(res.amount)} ${a.currency} to ${res.category_name} dated ${res.date}` +
              (res.remembered ? ` (remembered for this account)` : "")
          : res.mode === "mtm"
          ? res.applied
            ? `${a.name}: booked MTM ${fmtNum(res.mtm_amount)} dated ${res.month_end}` +
                (res.note ? ` — ${res.note}` : "")
            : `${a.name}: NOT booked — ${res.note || "refused"}`
          : `${a.name}: opening balance ${fmtNum(res.old_opening)} → ${fmtNum(res.new_opening)} ` +
              `(balance on ${res.entered_date} now matches the statement)`
      );
      setPreview(null);
      await load();
    } catch (err) {
      if (err.status === 409 || err.code === "PREVIEW_STALE") {
        // Show the server's CURRENT figures; the owner approves those.
        setPreview((p) => (p ? { ...p, data: err.current || p.data, stale: true, error: err.message } : p));
      } else {
        setPreview((p) => (p ? { ...p, error: `Reconcile failed — ${err.message}` } : p));
      }
    } finally {
      setPreviewBusy(false);
      setReconcilingId(null);
    }
  };

  if (!recon) return null;

  // Reconciliation status: pending (no balance entered) / reconciled / mtm / drift.
  const rowStatus = (a) =>
    a.holdings_enabled
      ? "register"
      : a.reconciled == null
        ? "pending"
        : a.reconciled
          ? "reconciled"
          : a.reconcile_mode === "mtm"
            ? "mtm"
            : "drift";
  const needsReview = (a) => ["drift", "mtm"].includes(rowStatus(a));

  const byType =
    typeFilter === "all"
      ? recon.accounts
      : recon.accounts.filter((a) => a.account_type === typeFilter);
  const statusCounts = byType.reduce((m, a) => {
    const s = rowStatus(a);
    m[s] = (m[s] || 0) + 1;
    return m;
  }, {});
  const reviewCount = byType.filter(needsReview).length;
  const visible =
    statusFilter === "all"
      ? byType
      : statusFilter === "review"
        ? byType.filter(needsReview)
        : byType.filter((a) => rowStatus(a) === statusFilter);

  return (
    <section className="bfd-section recon-panel">
      <div className="recon-title-row">
        <h2>Reconcile manual accounts</h2>
        <button
          type="button"
          className="recon-help-toggle"
          aria-expanded={showHelp}
          onClick={() => setShowHelp((v) => !v)}
          title="How manual reconciliation works"
        >
          {showHelp ? "Hide help ×" : "? Help"}
        </button>
      </div>
      <p className="bfd-subtitle">
        Type a statement balance and its date; fin compares its own balance on that date.{" "}
        <strong>Difference</strong> is what Reconcile would book — red when negative.
      </p>
      {showHelp && (
        <div className="recon-help">
          <p className="bfd-subtitle">
            Per non-fed balance-sheet account: a <strong>statement balance you type in</strong>,
            with its date, against <strong>fin&apos;s balance on that same date</strong>.
            Anything booked is dated on the statement&apos;s date; transactions after it are
            listed, not counted. <strong>Drift = fin − statement</strong>; RECONCILED only when
            they match. <strong>Brokerage</strong> (mtm) accounts post a month-end
            Unrealized-G/L entry; <strong>cash/bank</strong> accounts re-anchor the
            opening balance.
      </p>
              <p className="bfd-subtitle" style={{ marginTop: 0 }}>
            Enter the balance in <strong>fin&apos;s own sign convention</strong> — the same
            signed figure fin shows (an asset is <code>+</code>, a liability
            is <code>−</code>). There is no feed, so no balance-sign or flip-tx toggle.
      </p>
              <p className="bfd-subtitle" style={{ marginTop: 0 }}>
The <strong>Opening</strong> column is the plug the computed balance starts from.{" "}
            <strong>Reset</strong> under it zeroes an account&apos;s{" "}
            <code>opening_balance</code> so its ledger starts at its first real
            transaction. It shifts <em>every</em> balance on that account — today&apos;s
            included — so the account will show a gap of the old amount until you
            Reconcile it, which books that amount as a dated entry instead of a hidden plug.
      </p>
        </div>
      )}
      <div className="bfd-feed-card-header">
        <StatusPill
          label={reviewCount === 0 ? "all match" : `${reviewCount} need review`}
          kind={reviewCount === 0 ? "ok" : "warn"}
        />
        <label className="bfd-muted">
          Type{" "}
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            title="Filter rows by account type"
          >
            <option value="all">All types ({recon.accounts.length})</option>
            <option value="asset">Assets</option>
            <option value="liability">Liabilities</option>
          </select>
        </label>
        <label className="bfd-muted">
          Status{" "}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            title="Filter rows by reconciliation status"
          >
            <option value="review">Needs review ({reviewCount})</option>
            <option value="all">All ({byType.length})</option>
            {[
              ["reconciled", "Matches"],
              ["pending", "No statement"],
              ["register", "Holdings register"],
            ].map(([val, lbl]) => (
              <option key={val} value={val}>
                {lbl} ({statusCounts[val] || 0})
              </option>
            ))}
          </select>
        </label>
      </div>
      {msg && (
        <p className="bfd-muted" style={{ margin: "6px 0 0", lineHeight: 1.4 }}>{msg}</p>
      )}
      <table className="bfd-accounts">
        <thead>
          <tr>
            <th>Account</th>
            <th>Type</th>
            <th className="num">Opening</th>
            <th className="num">Fin on statement date</th>
            <th className="num">Statement</th>
            <th className="num" title={DIFFERENCE_TITLE}>Difference</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {visible.map((a) => {
            const isMtm = a.reconcile_mode === "mtm";
            const hasOpening = a.opening_balance != null && Math.abs(a.opening_balance) >= 0.01;
            const status = rowStatus(a);
            // CR107 P3a — the amount Reconcile would book, coloured by its sign only.
            const diff = differenceDisplay(a.drift, fmtNum);
            const edit = edits[a.account_id] || {};
            const balVal =
              edit.balance != null ? edit.balance : a.entered_balance != null ? String(a.entered_balance) : "";
            const dateVal = edit.date != null ? edit.date : a.entered_date || defaultBalanceDate;
            return (
              <tr key={a.account_id}>
                <td>
                  {a.name}
                  {/* CR097 — a USD account can carry a holdings register; once it
                      does, the register is the only writer of its balance. */}
                  {(a.holdings_enabled || a.currency === "USD") && (
                    <div className="bfd-row-link">
                      <Link to={`/holdings/${a.account_id}`}>
                        {a.holdings_enabled ? "Holdings register" : "Holdings…"}
                      </Link>
                    </div>
                  )}
                </td>
                <td className="bfd-muted">
                  <select
                    value={a.reconcile_mode || "calibrate"}
                    disabled={savingMode === a.account_id || a.holdings_enabled}
                    onChange={(e) => setMode(a.account_id, e.target.value)}
                    title={a.holdings_enabled
                      ? "Set by the holdings register (mtm) — disable the register to change it"
                      : "How this account reconciles: bank (re-anchor opening_balance, shows DRIFT) vs brokerage (post Unrealized-G/L, shows MTM GAP)"}
                  >
                    <option value="calibrate">bank (calibrate)</option>
                    <option value="mtm">brokerage (mtm)</option>
                  </select>
                  <div className="bfd-muted" style={{ fontSize: "0.7rem" }}>
                    {a.account_type} · {a.currency}
                  </div>
                </td>
                <td className="num">
                  <div className="bfd-opening-cell">
                    <span>{fmtNum(a.opening_balance)}</span>
                    {hasOpening && (
                      <button
                        type="button"
                        className="bfd-opening-reset"
                        disabled={resettingId === a.account_id}
                        onClick={() => askResetOpening(a)}
                        title={`Zero this opening balance so the ledger starts at the account's first transaction — shifts every balance, today's included`}
                      >
                        {resettingId === a.account_id ? "…" : "Reset"}
                      </button>
                    )}
                  </div>
                </td>
                <td className="num">
                  {fmtNum(a.computed_balance)}
                  <div className="bfd-muted" style={{ fontSize: "0.7rem" }}>
                    {a.entered_date ? `on ${a.comparison_date}` : `today`}
                  </div>
                  {a.tx_after_count > 0 && (
                    <div
                      className="bfd-muted"
                      style={{ fontSize: "0.7rem" }}
                      title="Transactions dated after the statement are not part of this comparison"
                    >
                      +{a.tx_after_count} tx since: {fmtNum(a.tx_after_sum)} {a.currency}
                    </div>
                  )}
                </td>
                <td className="num">
                  {a.holdings_enabled ? (
                    <span className="bfd-muted" title="This balance is set by each valuation saved on the holdings register">
                      {fmtNum(a.entered_balance)} · from register
                    </span>
                  ) : (
                  <div
                    className="bfd-balance-cell"
                    onBlur={(e) => {
                      // commit once when focus leaves the whole cell (not when
                      // moving between the balance and date inputs)
                      if (!e.currentTarget.contains(e.relatedTarget)) saveBalance(a);
                    }}
                  >
                    <input
                      type="number"
                      step="0.01"
                      className="num bfd-balance-amt"
                      value={balVal}
                      placeholder="enter…"
                      disabled={savingBalanceId === a.account_id}
                      onChange={(ev) => patchEdit(a.account_id, { balance: ev.target.value })}
                      onKeyDown={(ev) => {
                        if (ev.key === "Enter") ev.currentTarget.blur();
                      }}
                      title="Balance in fin's sign convention (asset +, liability −). Saves on blur / Enter."
                    />
                    <div className="bfd-balance-asof">
                      <span className="bfd-muted">as of</span>
                      <input
                        type="date"
                        value={dateVal}
                        disabled={savingBalanceId === a.account_id}
                        onChange={(ev) => patchEdit(a.account_id, { date: ev.target.value })}
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter") ev.currentTarget.blur();
                        }}
                        title="The statement's date. Fin is compared on this date and any adjustment is dated it. Defaults to the last month-end."
                      />
                      {a.entered_balance != null && (
                        <button
                          type="button"
                          className="bfd-balance-reset"
                          aria-label="Clear entered balance"
                          disabled={savingBalanceId === a.account_id}
                          onClick={() => resetBalance(a)}
                          title="Clear the entered balance for this account (back to pending)"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>
                  )}
                </td>
                <td className={`num ${diff.className}`} title={DIFFERENCE_TITLE}>{diff.text}</td>
                <td>
                  {status === "register" ? (
                    <StatusPill label="holdings register" kind="ok" />
                  ) : status === "pending" ? (
                    <StatusPill label="no statement" kind="warn" />
                  ) : status === "reconciled" ? (
                    <StatusPill label="matches" kind="ok" />
                  ) : status === "mtm" ? (
                    <span title="A market-value gap — the month-end mark books it">
                      <StatusPill label="needs review" kind="warn" />
                    </span>
                  ) : (
                    <StatusPill label="needs review" kind="danger" />
                  )}
                </td>
                <td>
                  <button
                    className="generate-report-button"
                    disabled={reconcilingId === a.account_id || a.entered_balance == null || a.holdings_enabled}
                    onClick={() => askReconcile(a)}
                    title={
                      a.holdings_enabled
                        ? "Booked by each valuation on the holdings register"
                        : a.entered_balance == null
                        ? "Enter a current balance first"
                        : isMtm
                          ? `Preview an Unrealized-G/L (MTM) entry dated ${a.entered_date}`
                          : `Preview re-anchoring so the balance on ${a.entered_date} matches`
                    }
                  >
                    {reconcilingId === a.account_id ? "…" : "Reconcile"}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <ReconcilePreviewModal
        open={preview != null}
        source="statement"
        preview={preview?.data || null}
        account={preview?.account || null}
        busy={previewBusy}
        error={preview?.error || null}
        stale={preview?.stale === true}
        fmtNum={fmtNum}
        onCancel={() => setPreview(null)}
        onApply={(opts) => doReconcile(false, opts)}
        onForce={() => doReconcile(true)}
        onAdjustPreview={runAdjustPreview}
        onBack={() => preview?.account && askReconcile(preview.account)}
      />

      {/* Reset opening has its own preview, on the Radix `<Modal>` — the figures
          come from a server dry run and the apply is refused if they move. */}
      <ResetOpeningPreviewModal
        open={resetPreview != null}
        account={resetPreview?.account}
        preview={resetPreview?.preview}
        stale={resetPreview?.stale}
        error={resetPreview?.error}
        busy={resetPreview?.busy}
        onCancel={() => setResetPreview(null)}
        onApply={(force) => applyResetOpening(force)}
      />
    </section>
  );
}
