import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Rest from "../../js/rest.js";
import ReconcilePreviewModal from "./ReconcilePreviewModal.jsx";
import { differenceDisplay, DIFFERENCE_TITLE } from "./reconcileDisplay.jsx";
import ManualStatementUpload from "../ManualStatementUpload/ManualStatementUpload.jsx";
import MtmDateControl, { lastMonthEndISO } from "../MtmDateControl.jsx";
import { HEALTH_LABEL, attentionAdvice } from "../../utils/feedHealth.js";
import { formatMoney } from "../Money/formatMoney.js";
// Reuse the bank-feed diagnostic styles (bfd-* / num / generate-report-button)…
import "../../pages/BankFeedDiagnostic.css";
// …then layer this panel's own spacing/hierarchy polish on top (scoped .recon-panel).
import "./BalanceReconciliation.css";

// CR087 P1 — the shared money contract (`components/Money/formatMoney.js`), one
// of this CR's two surfaces.
//
// 🔴 What changes here is the LOCALE. This read `toLocaleString(undefined, …)`,
// which means "whatever machine this is": on a pl-PL browser the reconcile queue
// rendered 1.234,56 while the balance sheet rendered $1,234.56 — two conventions
// on one screen, neither labelled, on the page the month-end runbook is worked.
//
// The figures stay BARE: this table states each row's currency in its own cell
// (P1), so repeating it on every number would be noise. That is what
// `currency: null` means — stated once, nearby, not omitted.
function fmtNum(n, decimals = 2) {
  return formatMoney(n, { currency: null, decimals });
}

// "synced N days ago" from the feed's real upstream sync time (CR035:
// source_synced_at = fintable's "⚡ Last Update", distinct from the balance_date the
// figure is for AND from fin's own poll) — flags a feed the bank stopped refreshing
// even while fin keeps polling it. Weekend-tolerant colour: brokerages don't sync
// on non-trading days, so grey ≤2d / amber 3–6d / red ≥7d. null → "synced —".
function fmtSyncedAgo(ts) {
  if (!ts) return { text: "synced —", color: null };
  const then = new Date(ts);
  if (Number.isNaN(then.getTime())) return { text: "synced —", color: null };
  const days = Math.floor((Date.now() - then.getTime()) / 86400000);
  const text = days <= 0 ? "synced today" : days === 1 ? "synced yesterday" : `synced ${days} days ago`;
  const color = days >= 7 ? "var(--danger, #c0392b)" : days >= 3 ? "var(--warning, #b9770e)" : null;
  return { text, color };
}

function StatusPill({ label, kind }) {
  return <span className={`bfd-pill bfd-pill-${kind}`}>{label}</span>;
}

// CR060 — the upstream CONNECTION behind this row's feed.
//
// Deliberately silent when the connection is healthy. The row already carries
// four numbers and a status; a green tick per row would be noise, and the header
// pill says "all feeds healthy" once, which is the reassurance that was missing.
// Only a state that needs a human appears here — and it appears on the ROW,
// because "Bank Pekao is dead" means nothing until it is attached to the account
// whose balance stopped moving.
//
// `null` is NOT rendered as healthy: it means either this account has no upstream
// counterpart, or the health service could not be reached — the banner above
// covers the second case, since a per-row "unknown" on every row would be noise
// of exactly the kind this CR just spent a threshold fix removing.

function ConnectionHealth({ health }) {
  if (!health || !health.attention) return null;
  const label = HEALTH_LABEL[health.state] || health.state;
  // Days since the last finished sync with the bank (bank-feed 04815bd).
  const days = health.days_since_upstream_sync;
  // needs_reconnect is the only state with an action attached, so it is the only
  // one painted as danger; the rest are "look at this", not "do this now".
  const kind = health.state === "needs_reconnect" ? "danger" : "warn";
  return (
    <div
      className={`bfd-${kind}`}
      style={{ fontSize: "0.7rem", fontWeight: 600 }}
      title={
        `${health.institution_name || "This feed"} — ${health.status_text || label}` +
        (days != null ? ` · last bank sync ${days}d ago` : "")
      }
    >
      ⚠ {label}
      {days != null && days > 0 ? ` · ${days}d` : ""}
    </div>
  );
}

/**
 * BalanceReconciliation (CR023 §4.C) — per fed account, fin's computed balance
 * vs the bank's reported `feed_balances`, sign-aware, with a "Reconcile to feed"
 * action (brokerage → month-end Unrealized-G/L MTM entry; cash → re-anchor
 * opening_balance). ⚠️ Since CR087 P0c the action PREVIEWS first — a dry run
 * computes the figures, `ReconcilePreviewModal` shows `old → new (Δ)` on the
 * Radix `<Modal>`, and only then does the apply run, carrying the approved
 * figures so the server can refuse (409) if they moved. Self-contained: loads
 * its own data on mount.
 */
export default function BalanceReconciliation() {
  const [balRecon, setBalRecon] = useState(null);
  const [reconcilingId, setReconcilingId] = useState(null);
  // CR087 P0c — the preview is its own dialog state; `stale` marks a 409.
  const [preview, setPreview] = useState(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [reconcileMsg, setReconcileMsg] = useState(null);
  const [savingMode, setSavingMode] = useState(null);
  const [institutionFilter, setInstitutionFilter] = useState("all"); // feed/institution filter
  // CR107 P3a — opens on what needs action; matched rows are one click away.
  const [statusFilter, setStatusFilter] = useState("review"); // reconciliation-status filter
  const [bookDate, setBookDate] = useState(lastMonthEndISO()); // MTM booking date
  // CR065 §11 / CR089 P1: which OBSERVATION to mark against is chosen PER ROW,
  // in the preview dialog (`preview.balanceDate`). It used to be a page-level box
  // that applied to every row reconciled while it was set — so a date left over
  // from a brokerage month-end pinned the next ACCRUAL to the wrong observation,
  // and an accrual books permanent income that nothing re-examines (CR080 §B4).
  const [uploadAccount, setUploadAccount] = useState(null); // CR036: manual statement upload target
  const [showHelp, setShowHelp] = useState(false); // sign-convention explainer, collapsed by default
  const [showAttention, setShowAttention] = useState(false); // "N feeds need attention" → what to do
  const [plCategories, setPlCategories] = useState([]); // CR080: accrual category options

  // Set how an account reconciles: 'calibrate' (bank/cash → DRIFT), 'mtm'
  // (brokerage / mark-to-market holdings → MTM GAP) or 'accrue' (CR080: yield the
  // feed reports in its balance but never posts as a transaction → ACCRUAL).
  // Harmless on its own — the reconcile action each governs is confirm-gated.
  const setMode = async (accountId, mode) => {
    setSavingMode(accountId);
    setReconcileMsg(null);
    try {
      await Rest.patch(`/bank-feed/reconcile-mode/${accountId}`, { mode });
      await loadBalanceRecon();
    } catch (err) {
      setReconcileMsg(`mode change failed — ${err.message}`);
    } finally {
      setSavingMode(null);
    }
  };

  // CR080: which income category an accrue-mode account's yield books to. There
  // is no default by design — booking yield to Unrealized G/L (an EXPENSE
  // category) is the defect the mode exists to fix, so the server refuses both a
  // NULL category in 'accrue' mode and clearing it while the mode is selected.
  const setAccrualCategory = async (accountId, categoryId) => {
    setSavingMode(accountId);
    setReconcileMsg(null);
    try {
      await Rest.patch(`/bank-feed/accrual-category/${accountId}`, {
        categoryId: categoryId === "" ? null : Number(categoryId),
      });
      await loadBalanceRecon();
    } catch (err) {
      setReconcileMsg(`accrual category change failed — ${err.message}`);
    } finally {
      setSavingMode(null);
    }
  };

  // CR028: mark a feed whose transactions are sign-flipped vs fin (e.g. Chase
  // cards report purchases positive). Governs FUTURE promotes — set before import.
  const setNegateTx = async (accountId, negate) => {
    setSavingMode(accountId);
    setReconcileMsg(null);
    try {
      await Rest.patch(`/bank-feed/feed-negate-tx/${accountId}`, { negate });
      await loadBalanceRecon();
    } catch (err) {
      setReconcileMsg(`tx-sign change failed — ${err.message}`);
    } finally {
      setSavingMode(null);
    }
  };

  const loadBalanceRecon = async () => {
    try {
      const res = await Rest.get("/bank-feed/balance-recon");
      setBalRecon(res);
    } catch (err) {
      setReconcileMsg(`Failed to load reconciliation — ${err.message}`);
    }
  };

  useEffect(() => {
    loadBalanceRecon();
    // CR080: P&L leaves for the accrual-category picker. Non-fatal — the page's
    // job is reconciliation, and an empty list disables the picker rather than
    // taking the whole table down.
    Rest.get("/categories")
      .then((res) => setPlCategories(res?.data || []))
      .catch(() => setPlCategories([]));
  }, []);

  // CR087 P0c — PREVIEW FIRST. The old flow confirmed a sentence with no figures
  // in it and reported `old → new` in a toast AFTER the write, on an operation
  // that shifts every historical date on the account by one constant.
  // `balanceDate` — which OBSERVATION to measure against — now applies to
  // `accrue` too. Until 2026-09-01 the engine fused it with the entry date for
  // accrue, so sending it from here would have moved the booking date without
  // the label saying so; that split is fixed, and the field means one thing.
  //
  // ⚠️ `bookDate` is deliberately NOT sent for accrue. It defaults to last
  // month-end, so sending it would date EVERY accrual at month-end instead of at
  // the day its observation can speak for. The engine accepts it for accrue (for
  // scripts and deliberate use); the page has no business volunteering it.
  const reconcileBody = (a, balanceDate, extra = {}) =>
    a.reconcile_mode === "mtm"
      ? { bookDate, ...(balanceDate ? { balanceDate } : {}), ...extra }
      : a.reconcile_mode === "accrue"
        ? { ...(balanceDate ? { balanceDate } : {}), ...extra }
        : { ...extra };

  // `balanceDate` "" = the engine's own pick. Re-previewing with another date is
  // how the owner changes the observation; nothing is written until Apply.
  const runPreview = async (a, balanceDate = "") => {
    setPreview({ account: a, balanceDate, data: null, error: null, stale: false });
    setPreviewBusy(true);
    try {
      // dryRun computes and writes nothing — and since P0c it no longer syncs
      // upstream or upserts `bankfeed_balances` either (routes/bankFeed.js).
      const res = await Rest.post(
        `/bank-feed/reconcile/${a.account_id}`,
        reconcileBody(a, balanceDate, { dryRun: true })
      );
      setPreview({ account: a, balanceDate, data: res, error: null, stale: false });
    } catch (err) {
      setPreview({ account: a, balanceDate, data: null, error: err.message, stale: false });
    } finally {
      setPreviewBusy(false);
    }
  };

  const askReconcile = (a) => { runPreview(a); };

  // CR107 P1 — preview booking the difference to a category. Measured against the
  // observation the row's preview was pinned to, if any (never the mtm bookDate:
  // an adjustment is dated on the day its observation speaks for).
  const runAdjustPreview = async (categoryId) => {
    const a = preview?.account;
    if (!a) return;
    const balanceDate = preview?.balanceDate || "";
    setPreview({ account: a, balanceDate, data: null, error: null, stale: false });
    setPreviewBusy(true);
    try {
      const res = await Rest.post(`/bank-feed/reconcile/${a.account_id}`, {
        dryRun: true, action: "adjust", categoryId, ...(balanceDate ? { balanceDate } : {}),
      });
      setPreview({ account: a, balanceDate, data: res, error: null, stale: false });
    } catch (err) {
      setPreview({ account: a, balanceDate, data: null, error: err.message, stale: false });
    } finally {
      setPreviewBusy(false);
    }
  };

  // `force` books a REFUSED mtm preview (the dialog's "Book anyway"); the
  // approved figures still travel as `expect`, so a number that moved is a 409.
  const doReconcile = async (force = false, opts = {}) => {
    const a = preview?.account;
    if (!a) return;
    setPreviewBusy(true);
    setReconcilingId(a.account_id);
    setReconcileMsg(null);
    try {
      // bookDate only affects MTM (entry date + balance as-of); calibrate ignores it.
      // CR087 P0c — carry the figures the owner just approved. The server
      // recomputes and returns 409 if they moved, because the apply path
      // re-syncs upstream and a feed row landing in that window silently
      // changes the number that gets written.
      // ⚠️ mtm was EXCLUDED from this guard until 2026-09-02 — the mode with the
      // largest figures on the page approved a number and could have written a
      // different one, because the apply path re-syncs and re-ingests. The
      // engine now checks all three fields for mtm; accrue stays out, since it
      // derives its own observation and books nothing the preview did not show.
      const expect = !preview?.data
        ? null
        : a.reconcile_mode === "mtm"
          ? {
              mtm_amount: preview.data.mtm_amount,
              feed_balance: preview.data.feed_balance,
              feed_date: preview.data.feed_date,
            }
          : a.reconcile_mode === "accrue"
            ? null
            : { new_opening: preview.data.new_opening, feed_date: preview.data.feed_date };
      const d = preview?.data;
      const body = d?.mode === "adjust"
        ? {
            dryRun: false, action: "adjust", categoryId: d.category_id, remember: opts.remember === true,
            expect: { date: d.date, amount: d.amount, category_id: d.category_id },
            ...(preview.balanceDate ? { balanceDate: preview.balanceDate } : {}),
          }
        : reconcileBody(a, preview.balanceDate, {
            dryRun: false, ...(expect ? { expect } : {}), ...(force === true ? { force: true } : {}),
          });
      const res = await Rest.post(`/bank-feed/reconcile/${a.account_id}`, body);
      setReconcileMsg(
        res.mode === "adjust"
          // The apply re-syncs first, so a run previewed fine can come back refused
          // (every observation's window now dirty): 200, applied:false, a note.
          ? res.applied
            ? `${a.name}: booked ${fmtNum(res.amount)} to ${res.category_name} dated ${res.date}` +
                (res.remembered ? " (remembered for this account)" : "")
            : `${a.name}: NOT booked — ${res.note || "refused"}`
          : res.mode === "mtm"
          ? `${a.name}: booked MTM entry ${fmtNum(res.mtm_amount)} dated ${res.month_end}` +
              (res.removed_read_override ? " (read-override removed)" : "") +
              (res.note ? ` — ${res.note}` : "")
          : res.mode === "accrue"
            // A refused run returns 200 with applied:false and the reason. Reporting
            // it as "booked" would be a lie the ledger then contradicts — and the
            // refusal IS the useful outcome, because it usually means a missing
            // transaction rather than yield.
            ? res.applied
              ? `${a.name}: booked accrual ${fmtNum(res.accrual_amount)} dated ${res.book_date}` +
                  ` (${(res.implied_apy * 100).toFixed(2)}%/yr over ${res.period_days}d)` +
                  (res.note ? ` — ${res.note}` : "")
              : `${a.name}: NOT booked — ${res.note || "refused"}`
            : `${a.name}: re-anchored opening balance ${fmtNum(res.old_opening)} → ${fmtNum(res.new_opening)}`
      );
      await loadBalanceRecon();
      setPreview(null);
    } catch (err) {
      // CR087 P0c — a 409 means the figures moved between preview and apply and
      // NOTHING was written. That is a different outcome from a failure, and
      // must not be reported as one: the dialog stays open offering a re-preview
      // rather than closing on a message the owner has to interpret.
      const isStale = err.status === 409 || err.code === "PREVIEW_STALE";
      if (isStale) {
        // ⚠️ Show the server's FRESH figures, do not re-preview. The preview
        // deliberately does not sync (a preview must not write) while the apply
        // does — so on any day the sync brings a newer feed row, re-previewing
        // returns the SAME stale row and 409s again, forever. Found on dev
        // before this shipped: preview computed against feed 2026-08-23, the
        // apply synced and got 2026-08-24. The 409 already carries `current`,
        // which is the number the server would write, so the owner approves
        // THAT and applies again — one extra click, and they see what moved.
        setPreview((p) =>
          p ? { ...p, data: err.current || p.data, stale: true, error: err.message } : p
        );
      } else {
        setReconcileMsg(`${a.name}: reconcile failed — ${err.message}`);
        setPreview(null);
      }
    } finally {
      setPreviewBusy(false);
      setReconcilingId(null);
    }
  };

  if (!balRecon) return null;

  // Distinct institutions (feeds) for the filter dropdown; rows with no
  // institution (service unreachable / unmapped) bucket under "Unknown".
  const institutions = Array.from(
    new Set(balRecon.accounts.map((a) => a.institution || "Unknown"))
  ).sort((x, y) => x.localeCompare(y));
  // Reconciliation status of a row: no-feed (no bank balance) / reconciled /
  // mtm-current (marked at the latest month-end; its gap is activity since) /
  // mtm (brokerage mark-to-market gap) / drift (cash/bank mismatch).
  const rowStatus = (a) =>
    a.reconciled == null
      ? "no-feed"
      : a.reconciled
        ? "reconciled"
        : a.mtm_current_to
          ? "mtm-current"
          : a.reconcile_mode === "mtm"
            ? "mtm"
            : "drift";

  // Apply the feed filter first, then tally status counts for the status
  // dropdown (so counts reflect the selected feed), then apply the status filter.
  const byInstitution =
    institutionFilter === "all"
      ? balRecon.accounts
      : balRecon.accounts.filter((a) => (a.institution || "Unknown") === institutionFilter);
  const statusCounts = byInstitution.reduce((m, a) => {
    const s = rowStatus(a);
    m[s] = (m[s] || 0) + 1;
    return m;
  }, {});
  // "Needs review" = what the page asks the owner to act on: a gap that is not a
  // current month-end mark, or a mapping whose feed account is gone.
  const needsReview = (a) => a.feed_orphaned === true || ["drift", "mtm"].includes(rowStatus(a));
  const reviewCount = byInstitution.filter(needsReview).length;
  const visibleAccounts =
    statusFilter === "all"
      ? byInstitution
      : statusFilter === "review"
        ? byInstitution.filter(needsReview)
        : byInstitution.filter((a) => rowStatus(a) === statusFilter);
  // A row marked at the latest month-end is current, not work: its gap is next month's to book.
  const visibleUnreconciled = visibleAccounts.filter((a) => a.reconciled === false && !a.mtm_current_to).length;

  // CR060 — distinct CONNECTIONS needing attention, not rows. One dead
  // connection can carry several accounts (Revolut had three wallets), and
  // counting rows would report "3 feeds need attention" for a single broken
  // consent — inflating the number the owner is meant to act on.
  //
  // Counted over ALL accounts rather than the filtered view: a feed the current
  // filter hides is still broken, and a count that changes when you filter is a
  // count nobody can trust.
  //
  // Each entry carries the fin accounts behind it, so the attention panel can
  // name what the broken connection is costing rather than only the bank.
  const feedsNeedingAttention = [
    ...(balRecon.accounts || [])
      .filter((a) => a.feed_health && a.feed_health.attention)
      .reduce((m, a) => {
        const key = a.feed_health.connection_id || a.feed_health.institution_name;
        if (!m.has(key)) m.set(key, { health: a.feed_health, institution: a.institution, accounts: [] });
        m.get(key).accounts.push(a.name);
        return m;
      }, new Map())
      .values(),
  ];

  // CR060 — mappings pointing at a feed account the feed no longer carries.
  // Counted over ALL rows, not the filtered view, for the same reason
  // feedsNeedingAttention is: a filter hiding a dead account does not revive it.
  const orphanedRows = (balRecon.accounts || []).filter((a) => a.feed_orphaned === true);

  return (
    <section className="bfd-section recon-panel">
      <div className="recon-title-row">
        <h2>Reconcile bank-feed accounts</h2>
        <button
          type="button"
          className="recon-help-toggle"
          aria-expanded={showHelp}
          onClick={() => setShowHelp((v) => !v)}
          title="How reconciliation & the sign settings work"
        >
          {showHelp ? "Hide help ×" : "? Help"}
        </button>
      </div>
      {showHelp && (
        <div className="recon-help">
          <p className="bfd-subtitle">
            Per fed account: fin's <strong>computed</strong> balance
            (<code>opening_balance + Σ tx</code>) vs the bank's <strong>expected</strong>
            balance. <strong>Drift = computed − expected</strong>; RECONCILED only when
            they match. <strong>Brokerage</strong> (mtm) rows show drift by design — the
            un-booked market move the monthly Unrealized-G/L entry recognizes.
          </p>
          <p className="bfd-subtitle">
            Each feed is normalized to fin's convention (a liability is a{" "}
            <strong>negative</strong> balance; purchases are <strong>negative</strong>)
            by <strong>two independent</strong> sign settings:
          </p>
          <ul className="bfd-subtitle" style={{ marginTop: 0 }}>
            <li>
              <strong>Balance sign</strong> (automatic): a liability the bank reports as{" "}
              <code>+owed</code> is stored as <code>−</code> — the raw figure is shown as
              “bank reports … (owed)” when it differs.
            </li>
            <li>
              <strong>Transaction sign</strong> — the <em>flip tx</em> toggle: ON only when
              a feed delivers each <em>purchase</em> as <code>+</code> (and a payment as{" "}
              <code>−</code>), the reverse of fin.
            </li>
          </ul>
          <p className="bfd-subtitle">
            A feed can need one flip but not the other — which is why two cards both marked
            “(owed)” can differ on the checkbox. <strong>Chase</strong> cards (Amazon /
            Marriot) report the balance <em>and</em> purchases as <code>+</code>, so both
            flip. <strong>PKO</strong> reports the balance <code>+owed</code> but purchases
            already as <code>−</code>, so only the balance flips and <em>flip tx</em> stays
            off.
          </p>
        </div>
      )}
      <p className="bfd-subtitle">
        Fin&apos;s balance against the bank&apos;s. <strong>Difference</strong> is what
        Reconcile would book — red when negative.
      </p>
      <div className="bfd-feed-card-header">
        <StatusPill
          label={visibleUnreconciled === 0 ? "all match" : `${visibleUnreconciled} need review`}
          kind={visibleUnreconciled === 0 ? "ok" : "warn"}
        />
        {/* CR060 — feed health, stated rather than implied. This CR's own
            argument for the admin page applies here: blank space is an ambiguous
            signal, not a reassuring one, so "all feeds healthy" is said out loud.
            The three cases are deliberately distinct — healthy, N need attention,
            and "we could not ask", which must never be allowed to look healthy. */}
        {/* CR060 — the badge below reports the upstream CONNECTION's health, and
            an orphaned mapping is invisible to it: the connection is perfectly
            healthy, the account just is not on it any more. Without this pill
            the page says "all feeds healthy" beside an account that stopped
            feeding — which is the exact sentence the seven-week Revolut gap
            would have shown, every day, for seven weeks. */}
        {orphanedRows.length > 0 && (
          // Links to where it is FIXED. The re-mapping lives on another page, and
          // an alarm that names a problem without a route to the remedy makes the
          // reader hunt for it — which is exactly what happened when this page and
          // Bank Feed Setup turned out to be two clicks apart with nothing joining
          // them. Named as the MENU names it, not as the URL does.
          <Link to="/bank-feed-diagnostic" className="recon-orphan-link" title="Re-map it under Settings → Bank Feed Setup">
            <StatusPill
              label={`${orphanedRows.length} mapping${orphanedRows.length === 1 ? "" : "s"} point${orphanedRows.length === 1 ? "s" : ""} at a missing feed account — fix`}
              kind="danger"
            />
          </Link>
        )}
        {balRecon.orphans_checked === false && (
          <StatusPill label="mapping check unavailable" kind="warn" />
        )}
        {balRecon.upstream_ok === false ? (
          <StatusPill label="feed health unavailable" kind="warn" />
        ) : feedsNeedingAttention.length > 0 ? (
          <button
            type="button"
            className="recon-attention-toggle"
            aria-expanded={showAttention}
            aria-controls="recon-attention"
            onClick={() => setShowAttention((v) => !v)}
            title="Which feeds, why, and what to do"
          >
            <StatusPill
              label={`${feedsNeedingAttention.length} feed${feedsNeedingAttention.length === 1 ? " needs" : "s need"} attention — ${showAttention ? "hide" : "what to do"} ${showAttention ? "▴" : "▾"}`}
              kind="danger"
            />
          </button>
        ) : balRecon.upstream_ok ? (
          <StatusPill label="all feeds healthy" kind="ok" />
        ) : null}
        <label className="bfd-muted">
          Feed{" "}
          <select
            value={institutionFilter}
            onChange={(e) => setInstitutionFilter(e.target.value)}
            title="Filter rows by feed / institution"
          >
            <option value="all">All feeds ({balRecon.accounts.length})</option>
            {institutions.map((inst) => (
              <option key={inst} value={inst}>
                {inst}
              </option>
            ))}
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
            <option value="all">All ({byInstitution.length})</option>
            {[
              ["reconciled", "Matches"],
              ["drift", "Needs review · bank"],
              ["mtm", "Needs review · market"],
              ["mtm-current", "Marked to month-end"],
              ["no-feed", "No bank balance"],
            ].map(([val, lbl]) => (
              <option key={val} value={val}>
                {lbl} ({statusCounts[val] || 0})
              </option>
            ))}
          </select>
        </label>
        <span className="bfd-muted">as of {balRecon.asOf}</span>
      </div>
      {showAttention && feedsNeedingAttention.length > 0 && (
        <div id="recon-attention" className="recon-attention">
          <ul>
            {feedsNeedingAttention.map(({ health, institution, accounts }) => {
              const advice = attentionAdvice(health);
              return (
                <li key={health.connection_id || health.institution_name}>
                  <div className="recon-attention__head">
                    <strong>{health.institution_name || institution || "Unknown feed"}</strong>
                    <StatusPill
                      label={HEALTH_LABEL[health.state] || health.state}
                      kind={health.state === "needs_reconnect" ? "danger" : "warn"}
                    />
                    <span className="recon-attention__accounts">
                      {accounts.join(", ")}
                    </span>
                    {institution && institutionFilter !== institution && (
                      <button
                        type="button"
                        className="btn btn--ghost btn--xs"
                        onClick={() => { setInstitutionFilter(institution); setStatusFilter("all"); }}
                      >
                        show {accounts.length === 1 ? "row" : "rows"}
                      </button>
                    )}
                  </div>
                  <p>{advice.what}</p>
                  <p><strong>What to do:</strong> {advice.todo}</p>
                </li>
              );
            })}
          </ul>
          <div className="recon-attention__foot">
            <Link to="/bank-feed-diagnostic">Open Settings → Bank Feed Setup →</Link>
          </div>
        </div>
      )}
      {reconcileMsg && (
        <div className="recon-status" role="status">
          <span>{reconcileMsg}</span>
          <button
            type="button"
            className="recon-status-x"
            onClick={() => setReconcileMsg(null)}
            aria-label="Dismiss"
            title="Dismiss"
          >
            ×
          </button>
        </div>
      )}
      <MtmDateControl
        value={bookDate}
        onChange={setBookDate}
      />
      <div className="recon-table-wrap">
      <table className="bfd-accounts">
        <thead>
          <tr>
            <th>Account</th>
            <th>Type</th>
            <th className="num">Fin</th>
            <th className="num">Bank</th>
            <th className="num" title={DIFFERENCE_TITLE}>Difference</th>
            <th>Feed date</th>
            <th>Last reconciled</th>
            <th>Status</th>
            <th className="recon-actions-h">Actions</th>
          </tr>
        </thead>
        <tbody>
          {visibleAccounts.map((a) => {
            const isMtm = a.reconcile_mode === "mtm";
            const isAccrue = a.reconcile_mode === "accrue";
            // An accrue account's drift is EXPECTED — it is yield the feed has
            // reported and fin has not booked yet — so it reads muted like mtm,
            // not as the red that means "something is wrong".
            // CR107 P3a — the amount Reconcile would book, coloured by its sign only.
            const diff = differenceDisplay(a.drift, fmtNum);
            return (
              <tr key={a.account_id}>
                <td>
                  {a.name}
                  {/* CR087 P1 — 10 of the 20 live calibrate accounts are non-USD
                      (PLN 7 · EUR 3) and this table showed no currency at all,
                      so EUR 1,409.25 sat in the same unlabelled column as USD
                      1,166,089.24. One label per row, because COMPUTED, BANK and
                      DRIFT are all in this currency. */}
                  {a.currency && (
                    <div className="recon-ccy" title={`Figures on this row are in ${a.currency}`}>
                      {a.currency}
                      {a.currency_mismatch && (
                        <span
                          className="recon-ccy__mismatch"
                          title={`fin holds this account as ${a.account_currency} but the feed reports ${a.feed_currency}. The values agree and are simply in different units — no balance check can see that.`}
                        >
                          {" "}⚠ feed says {a.feed_currency}
                        </span>
                      )}
                    </div>
                  )}
                </td>
                <td className="bfd-muted">
                  <select
                    value={a.reconcile_mode || "calibrate"}
                    disabled={savingMode === a.account_id}
                    onChange={(e) => setMode(a.account_id, e.target.value)}
                    title="How this account reconciles: bank (re-anchor opening_balance, shows DRIFT), brokerage (post Unrealized-G/L, shows MTM GAP), or accruing (book the gap to an income category, shows ACCRUAL)"
                  >
                    <option value="calibrate">bank (calibrate)</option>
                    <option value="mtm">brokerage (mtm)</option>
                    <option value="accrue">accruing (accrue)</option>
                  </select>
                  {isAccrue || a.accrual_category_id != null ? (
                    <select
                      className="bfd-accrual-category"
                      value={a.accrual_category_id ?? ""}
                      disabled={savingMode === a.account_id}
                      onChange={(e) => setAccrualCategory(a.account_id, e.target.value)}
                      title={
                        "Which income category this account's yield is booked to. " +
                        "Required for accrue mode and deliberately has NO default — " +
                        "the whole point of the mode is that yield must not land in " +
                        "Unrealized G/L, which is an expense category."
                      }
                    >
                      <option value="">— accrual category —</option>
                      {plCategories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <label
                    className="bfd-negate-toggle"
                    title={
                      "Whether this feed delivers transaction signs reversed vs fin " +
                      "(e.g. Chase cards report a purchase as + and a payment as − — the reverse of fin). " +
                      "INDEPENDENT of the balance '(owed)' sign. ON flips every transaction on import to fin's " +
                      "convention; applies to FUTURE promotes — set before importing this account's feed."
                    }
                  >
                    <input
                      type="checkbox"
                      checked={a.feed_negate_tx === true}
                      disabled={savingMode === a.account_id}
                      onChange={(e) => setNegateTx(a.account_id, e.target.checked)}
                    />
                    flip tx
                  </label>
                  <div className="bfd-muted" style={{ fontSize: "0.7rem" }}>
                    {a.feed_negate_tx === true
                      ? "feed reverses tx signs"
                      : "feed tx signs match fin"}
                  </div>
                </td>
                <td className="num">{fmtNum(a.computed_balance)}</td>
                <td className="num">
                  {a.expected_balance != null ? fmtNum(a.expected_balance) : "—"}
                  {a.feed_balance != null && a.expected_balance != null &&
                    Number(a.feed_balance) !== 0 &&
                    Math.sign(Number(a.feed_balance)) !== Math.sign(Number(a.expected_balance)) && (
                      <div className="bfd-muted" style={{ fontSize: "0.7rem" }}>
                        bank reports {fmtNum(a.feed_balance)} (owed)
                      </div>
                    )}
                </td>
                <td className={`num ${diff.className}`} title={DIFFERENCE_TITLE}>
                  {diff.text}
                  {a.transfer_balanced === false && (
                    <div
                      className="bfd-danger"
                      style={{ fontSize: "0.7rem" }}
                      title={
                        "Neutralized securities trades come in pairs that cancel. This account has " +
                        `${a.transfer_unpaired_legs} accepted leg(s) with no counter-leg, worth ` +
                        `${fmtNum(a.transfer_imbalance, 2)} — that much of the drift is a bookkeeping ` +
                        "error, not a market move, so reconciling it away would bake it in. " +
                        "Find them in Transfer Analysis."
                      }
                    >
                      {a.transfer_unpaired_legs} unpaired leg
                      {a.transfer_unpaired_legs === 1 ? "" : "s"} {fmtNum(a.transfer_imbalance, 2)}
                    </div>
                  )}
                  {/* A card payment the feed booked on TWO accounts (Wise funding a
                      short balance from another currency) — the converted part is
                      counted twice. Shown only while the row is adrift. */}
                  {a.reconciled === false && a.split_card_payments?.length > 0 && (
                    <div
                      className="bfd-danger"
                      style={{ fontSize: "0.7rem" }}
                      title={
                        "The same card payment appears on this account AND another one — the bank paid " +
                        "part of it from a second currency balance, and the feed books the full amount " +
                        "here plus the converted part there. The difference is counted twice. Fix: add an " +
                        "adjusting entry here (same category) for the part paid from the other account.\n\n" +
                        a.split_card_payments
                          .map((p) => `${p.date} CARD-${p.card}: ${fmtNum(p.amount, 2)} ${p.currency} here · ` +
                            `${fmtNum(p.other_amount, 2)} ${p.other_currency} on ${p.other_account}`)
                          .join("\n")
                      }
                    >
                      {a.split_card_payments.length} split card payment
                      {a.split_card_payments.length === 1 ? "" : "s"}:{" "}
                      {fmtNum(a.split_card_payments.reduce((n, p) => n + p.amount, 0), 2)}{" "}
                      {a.split_card_payments[0].currency} here, also{" "}
                      {fmtNum(a.split_card_payments.reduce((n, p) => n + p.other_amount, 0), 2)}{" "}
                      {a.split_card_payments[0].other_currency} on {a.split_card_payments[0].other_account}
                      {" "}— add the part paid there back here
                    </div>
                  )}
                </td>
                <td className="bfd-muted">
                  {a.feed_date || "—"}
                  {a.feed_date && (() => {
                    const s = fmtSyncedAgo(a.feed_synced_at);
                    return (
                      <div
                        style={{ fontSize: "0.7rem", color: s.color || undefined, fontWeight: s.color ? 600 : undefined }}
                        title={a.feed_synced_at || "upstream sync time not reported"}
                      >
                        {s.text}
                      </div>
                    );
                  })()}
                  <ConnectionHealth health={a.feed_health} />
                </td>
                {/* CR087 P0a — when this account's opening_balance was last
                    re-anchored, and by how much. `calibrate()` shifts EVERY
                    historical date by one constant and left no record until
                    migration 074; this is the first surface that shows it.
                    ⚠️ The trail starts EMPTY and fills forward, so "no record"
                    is NOT "never calibrated" and must not be rendered as a
                    date, a zero, or a dash that implies either. */}
                <td className="bfd-muted">
                  {/* A brokerage row is reconciled by a month-end MTM entry, never by a
                      re-anchor, so the re-anchor trail below would read "no record yet"
                      for it however current it is. Show its last mark instead. */}
                  {isMtm ? (
                    a.last_mtm_date ? (
                      <>
                        <div>MTM {a.last_mtm_date}</div>
                        {a.last_mtm_amount != null && (
                          <div style={{ fontSize: "0.7rem" }}>
                            {fmtNum(a.last_mtm_amount, 2)}
                            {a.currency ? ` ${a.currency}` : ""}
                          </div>
                        )}
                      </>
                    ) : (
                      <span title="No month-end MTM entry on this account yet.">no mark yet</span>
                    )
                  ) : a.last_calibrated_at ? (
                    <>
                      <div>{String(a.last_calibrated_at).slice(0, 10)}</div>
                      {a.last_calibrated_delta != null && (
                        <div style={{ fontSize: "0.7rem" }}>
                          moved {fmtNum(a.last_calibrated_delta, 2)}
                          {a.currency ? ` ${a.currency}` : ""}
                        </div>
                      )}
                      {a.calibrations_90d >= 3 && (
                        <div
                          style={{ fontSize: "0.7rem", color: "var(--danger)", fontWeight: 600 }}
                          title="Repeated re-anchoring is a symptom, not a fix — each one silently shifts every historical date on this account. CR080's fabricated loss came from exactly this."
                        >
                          {a.calibrations_90d}× in 90d
                        </div>
                      )}
                    </>
                  ) : (
                    <span title="No re-anchor recorded since the audit trail began (migration 074, 2026-08-23). This is not the same as never calibrated — history before that was not recorded.">
                      no record yet
                    </span>
                  )}
                </td>
                <td>
                  {/* CR060 — an orphaned mapping OUTRANKS every other status,
                      because every other status on this row is computed from a
                      bank figure that froze when the reconnect re-keyed the
                      account. "reconciled" against a stale number is the most
                      misleading thing this table can say. */}
                  {a.feed_orphaned ? (
                    <StatusPill label="feed problem" kind="danger" />
                  ) : a.reconciled == null ? (
                    <StatusPill label="no bank balance" kind="warn" />
                  ) : a.reconciled ? (
                    <StatusPill label="matches" kind="ok" />
                  ) : a.mtm_current_to ? (
                    <span title={`Marked at month-end ${a.mtm_current_to}. The gap shown is activity since then; the next month-end's mark books it.`}>
                      <StatusPill label={`marked to ${a.mtm_current_to}`} kind="ok" />
                    </span>
                  ) : isMtm ? (
                    <span title="A market-value gap — the month-end mark books it">
                      <StatusPill label="needs review" kind="warn" />
                    </span>
                  ) : isAccrue ? (
                    <span title="An interest gap — books to the account's interest category">
                      <StatusPill label="needs review" kind="warn" />
                    </span>
                  ) : (
                    <StatusPill label="needs review" kind="danger" />
                  )}
                </td>
                <td className="recon-actions">
                  <button
                    className="generate-report-button"
                    disabled={reconcilingId === a.account_id || a.feed_balance == null || a.feed_orphaned === true}
                    onClick={() => askReconcile(a)}
                    title={
                      a.feed_orphaned
                        ? "This mapping points at a feed account the feed no longer carries — the bank figures are frozen at the last sync before it was re-keyed. Re-map it under Settings \u2192 Bank Feed Setup first."
                        : isMtm
                          ? "Post a month-end Unrealized-G/L (MTM) entry"
                          : "Re-anchor opening_balance to the bank balance"
                    }
                  >
                    {reconcilingId === a.account_id ? "…" : "Reconcile"}
                  </button>
                  {a.feed_external_id && (
                    <button
                      className="generate-report-button recon-btn--secondary"
                      onClick={() => setUploadAccount({ external_id: a.feed_external_id, name: a.name })}
                      title="Upload statement — stale-feed fallback: upload this bank's own statement CSV to import only new rows and reconcile (CR036)"
                    >
                      Upload
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>

      <p className="recon-next-step">
        Accounts without a feed are reconciled on{" "}
        <Link to="/manual-calibration">Manual Calibration →</Link>
      </p>

      {/* CR087 P0c — Reconcile now goes through a PREVIEW that shows the figures
          before the write, so `ConfirmModal` has no remaining user on this page
          and is gone from it. It is NOT retired app-wide — five other consumers
          remain and CR086 owns that migration, behind CR060's rewrite of
          RefreshFeeds.jsx. */}
      <ReconcilePreviewModal
        open={preview != null}
        preview={preview?.data || null}
        account={preview?.account || null}
        busy={previewBusy}
        error={preview?.error || null}
        stale={preview?.stale === true}
        fmtNum={fmtNum}
        balanceDate={preview?.balanceDate || ""}
        onBalanceDateChange={(d) => preview?.account && runPreview(preview.account, d)}
        onCancel={() => setPreview(null)}
        onApply={(opts) => doReconcile(false, opts)}
        onAdjustPreview={runAdjustPreview}
        onBack={() => preview?.account && runPreview(preview.account, preview.balanceDate || "")}
        onForce={() => doReconcile(true)}
      />

      {uploadAccount && (
        <ManualStatementUpload
          account={uploadAccount}
          onClose={() => setUploadAccount(null)}
          onCommitted={loadBalanceRecon}
        />
      )}
    </section>
  );
}
