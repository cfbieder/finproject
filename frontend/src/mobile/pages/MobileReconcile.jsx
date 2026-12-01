/**
 * MobileReconcile — phone-friendly balance reconciliation (CR038 P4).
 *
 * Closes the weekly loop on mobile: lists the fed + manual accounts that need
 * action (drift, MTM gap, stale feed) and offers a tap-to-reconcile with a
 * two-tap confirm. Deliberately minimal — no flip-tx, no mode editing, no
 * phantom-gain override, no statement upload; anything unusual points back to
 * the desktop calibration pages.
 *
 * Endpoints (same as the desktop pages):
 *  - GET  /api/v2/bank-feed/balance-recon
 *  - GET  /api/v2/manual-calibration/recon
 *  - POST /api/v2/bank-feed/reconcile/:id        { bookDate? }  (mtm only)
 *  - POST /api/v2/manual-calibration/reconcile/:id { dryRun } then { expect }
 *
 * CR107 P0 — manual rows: the first tap is a server DRY RUN and the button then
 * names the exact figure and date; the second tap books it with `expect`, so a
 * figure that moved is a 409, not a silent write. Manual rows are compared and
 * booked on the typed statement's own date — this page used to send
 * `bookDate: lastMonthEnd()`, booking a 09/30 figure against 11/30 activity.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2, Scale, CheckCircle2, AlertTriangle } from "lucide-react";
import Rest from "../../js/rest.js";
import { formatLocalDate } from "../../utils/dateHelpers.js";
import { toBook } from "../../components/BalanceReconciliation/reconcileDisplay.jsx";

const fmtAmount = (n) => {
  const v = Number(n) || 0;
  const s = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(v));
  return v < 0 ? `(${s})` : s;
};

const lastMonthEnd = () => {
  const now = new Date();
  return formatLocalDate(new Date(now.getFullYear(), now.getMonth(), 0));
};

const staleDays = (syncedAt) => {
  if (!syncedAt) return null;
  const t = new Date(syncedAt).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.floor((Date.now() - t) / 86400000);
};

export default function MobileReconcile() {
  const [fed, setFed] = useState(null);
  const [manual, setManual] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [status, setStatus] = useState(null); // { type, message }
  const [armedKey, setArmedKey] = useState(null); // two-tap confirm
  const [armedPreview, setArmedPreview] = useState(null); // manual: the dry run being confirmed
  const [busyKey, setBusyKey] = useState(null);

  const load = useCallback(async () => {
    setIsLoading(true);
    try {
      const [fedRes, manRes] = await Promise.all([
        Rest.fetchJson("/api/v2/bank-feed/balance-recon").catch(() => null),
        Rest.fetchJson("/api/v2/manual-calibration/recon").catch(() => null),
      ]);
      setFed(fedRes?.accounts ?? null);
      setManual(manRes?.accounts ?? null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Manual rows: tap 1 previews (dry run), tap 2 books exactly what was shown.
  const doManual = async (acct) => {
    const key = `manual:${acct.account_id}`;
    const url = `/api/v2/manual-calibration/reconcile/${acct.account_id}`;
    const post = (body) => Rest.fetchJson(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusyKey(key);
    setStatus(null);
    try {
      if (armedKey !== key || !armedPreview) {
        const dry = await post({ dryRun: true });
        if (dry?.refused) {
          setArmedKey(null);
          setArmedPreview(null);
          setStatus({ type: "error", message: `${acct.name}: not booked — ${dry.note || "refused"} Review on desktop.` });
          return;
        }
        setArmedKey(key);
        setArmedPreview(dry);
        return;
      }
      const d = armedPreview;
      const expect = d.mode === "mtm"
        ? { entered_date: d.entered_date, entered_balance: d.entered_balance, mtm_amount: d.mtm_amount }
        : { entered_date: d.entered_date, sum_tx: d.sum_tx, new_opening: d.new_opening };
      setArmedKey(null);
      setArmedPreview(null);
      const res = await post({ dryRun: false, expect });
      setStatus({
        type: res?.applied === false ? "error" : "success",
        message: res?.applied === false
          ? `${acct.name}: not booked — ${res.note || "refused"}`
          : d.mode === "mtm"
            ? `${acct.name}: booked MTM ${fmtAmount(res?.mtm_amount)} dated ${res?.month_end}`
            : `${acct.name}: re-anchored — balance on ${res?.entered_date} matches.`,
      });
      await load();
    } catch (err) {
      if (err?.status === 409 && err.current?.refused) {
        // Moved AND now refused: nothing to arm — say why, as the dry run does.
        setArmedKey(null);
        setArmedPreview(null);
        setStatus({ type: "error", message: `${acct.name}: not booked — ${err.current.note || "refused"} Review on desktop.` });
      } else if (err?.status === 409 && err.current) {
        // The figures moved: arm the server's CURRENT ones for a fresh confirm.
        setArmedKey(key);
        setArmedPreview(err.current);
        setStatus({ type: "error", message: `${acct.name}: the figures changed — check the button and tap again.` });
      } else {
        setStatus({ type: "error", message: `${acct.name}: ${err?.message ?? "reconcile failed"}` });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const doReconcile = async (kind, acct) => {
    if (busyKey) return;
    if (kind === "manual") return doManual(acct);
    const key = `${kind}:${acct.account_id}`;
    if (armedKey !== key) {
      setArmedKey(key);
      setArmedPreview(null);
      return;
    }
    setArmedKey(null);
    setBusyKey(key);
    setStatus(null);
    try {
      const isMtm = acct.reconcile_mode === "mtm";
      const body = isMtm ? { bookDate: lastMonthEnd() } : {};
      const res = await Rest.fetchJson(`/api/v2/bank-feed/reconcile/${acct.account_id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res?.implausible) {
        setStatus({
          type: "error",
          message: `${acct.name}: MTM looks implausible (${Math.round((res.implausible_pct || 0) * 100)}%) — review on desktop.`,
        });
      } else {
        setStatus({
          type: "success",
          message: isMtm
            ? `${acct.name}: booked MTM ${fmtAmount(res?.mtm_amount)} (${res?.month_end || lastMonthEnd()})`
            : `${acct.name}: re-anchored — reconciled.`,
        });
      }
      await load();
    } catch (err) {
      setStatus({
        type: "error",
        message: `${acct.name}: ${err?.message ?? "reconcile failed"}`,
      });
    } finally {
      setBusyKey(null);
    }
  };

  // What tap 2 will do, from the dry run — named exactly, never a generic "confirm".
  const confirmLabel = (kind, a) => {
    if (kind !== "manual" || !armedPreview) return "Tap again to confirm";
    const d = armedPreview;
    if (d.mode === "mtm" && d.replaces_amount != null) {
      const net = Math.round((d.mtm_amount - d.replaces_amount) * 100) / 100;
      return `Tap again: re-mark ${d.month_end} (net change ${fmtAmount(net)} ${a.currency})`;
    }
    return d.mode === "mtm"
      ? `Tap again: book ${fmtAmount(d.mtm_amount)} ${a.currency} on ${d.month_end}`
      : `Tap again: opening ${fmtAmount(d.old_opening)} → ${fmtAmount(d.new_opening)}`;
  };

  const renderRow = (kind, a) => {
    const key = `${kind}:${a.account_id}`;
    const days = kind === "fed" ? staleDays(a.feed_synced_at) : null;
    const isStale = days != null && days >= 3;
    const target = kind === "fed" ? a.feed_balance : a.entered_balance;
    // A brokerage row marked at the latest month-end is current; its gap is next month's.
    const actionable = a.reconciled === false && !a.mtm_current_to;
    const isMtm = a.reconcile_mode === "mtm";
    return (
      <div className="m-tx" key={key}>
        <span className="m-tx__desc">
          {a.name} <span style={{ color: "var(--muted)" }}>· {isMtm ? "MTM" : "calibrate"}</span>
        </span>
        {/* CR107 P3a — the amount Reconcile would book (statement/bank − fin), red
            only when negative; it used to show fin − statement, the opposite sign. */}
        <span className={"m-tx__amt" + ((toBook(a.drift) ?? 0) < 0 ? " m-tx__amt--neg" : "")}>
          {(toBook(a.drift) ?? 0) > 0 ? "+" : ""}{fmtAmount(toBook(a.drift))}
        </span>
        <span className="m-tx__meta">
          book {fmtAmount(a.computed_balance)} vs {kind === "fed" ? "feed" : "statement"}{" "}
          {target != null ? fmtAmount(target) : "—"}
          {kind === "manual" && a.entered_date ? ` on ${a.entered_date}` : ""}
          {isStale ? ` · synced ${days}d ago` : ""}
        </span>
        {actionable && (
          <button
            type="button"
            className={"m-btn" + (armedKey === key ? " m-btn--primary" : "")}
            style={{ width: "100%", marginTop: 8 }}
            disabled={busyKey != null}
            onClick={() => doReconcile(kind, a)}
          >
            {busyKey === key ? (
              <Loader2 size={16} className="m-spin" />
            ) : (
              <Scale size={16} />
            )}
            {busyKey === key
              ? "Working…"
              : armedKey === key
              ? confirmLabel(kind, a)
              : kind === "manual"
              ? "Preview"
              : isMtm
              ? `Book MTM (${lastMonthEnd()})`
              : "Reconcile"}
          </button>
        )}
        {!actionable && isStale && (
          <span className="m-tx__meta" style={{ color: "var(--warning, var(--muted))" }}>
            Feed stale — upload a statement from the desktop page if it stays dead.
          </span>
        )}
      </div>
    );
  };

  const fedNeedy = (fed || []).filter(
    (a) => (a.reconciled === false && !a.mtm_current_to) || (staleDays(a.feed_synced_at) ?? 0) >= 3
  );
  const manualNeedy = (manual || []).filter((a) => a.reconciled === false);
  const allClear = !isLoading && fedNeedy.length === 0 && manualNeedy.length === 0;

  return (
    <div>
      {isLoading && (
        <div className="m-state">
          <Loader2 size={28} className="m-spin" />
          <span>Loading reconciliation…</span>
        </div>
      )}

      {status && (
        <div
          className="m-pill"
          style={{
            display: "flex",
            width: "100%",
            justifyContent: "center",
            marginBottom: 14,
            color: status.type === "error" ? "var(--danger)" : "var(--success, var(--primary))",
          }}
        >
          {status.type === "error" ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
          {status.message}
        </div>
      )}

      {allClear && (
        <div className="m-state">
          <CheckCircle2 size={28} />
          <span>All accounts reconciled — nothing to do.</span>
        </div>
      )}

      {!isLoading && fedNeedy.length > 0 && (
        <>
          <h2 className="m-section-h">Fed accounts</h2>
          <div className="m-tx-list">{fedNeedy.map((a) => renderRow("fed", a))}</div>
        </>
      )}

      {!isLoading && manualNeedy.length > 0 && (
        <>
          <h2 className="m-section-h">Manual accounts</h2>
          <div className="m-tx-list">{manualNeedy.map((a) => renderRow("manual", a))}</div>
        </>
      )}

      <p style={{ marginTop: 14, fontSize: 13, color: "var(--muted)", lineHeight: 1.5 }}>
        Fed MTM accounts book to the last completed month-end; manual accounts are
        compared and booked on their statement&apos;s date. Sign flips, reconcile
        modes, overrides, and statement uploads live on the desktop calibration
        pages.
      </p>
    </div>
  );
}
