import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Rest from "../js/rest.js";
import Modal from "../components/Modal/Modal.jsx";
import BuildCompare from "../features/Budgets/BuildCompare.jsx";
import ItemsModal from "../features/Budgets/ItemsModal.jsx";
import CompareForecastModal from "../features/Budgets/CompareForecastModal.jsx";
import CashFlowModal from "../features/Budgets/CashFlowModal.jsx";
import ConfirmModal from "../components/ConfirmModal/ConfirmModal.jsx";
import "./PageLayout.css";
import "./BudgetBuilder.css";

/**
 * CR098 — the budget builder.
 *
 * Next year's budget from this year's latest finalised Latest Estimate. Each line is a
 * (category, currency) of the LE; a remembered policy — Recurring (× inflation), One-off (0) or
 * Fixed (typed) — sets its annual figure, and the last twelve actual months split it across
 * accounts and months. Nothing touches the real budget until Publish, which previews what it
 * deletes and writes, replaces the year in one go, and can be undone. Every build is numbered
 * (2027 v1, v2 …) and can carry a name: a year can hold several drafts side by side, a new draft can
 * start from any build, and any published-before build can be restored.
 */

const POLICIES = [
  { value: "recurring", label: "Recurring" },
  { value: "one_off", label: "One-off" },
  { value: "fixed", label: "Fixed" },
  { value: "itemised", label: "Itemised" }, // CR100 — set by saving items, never by a bare PATCH
];
const SPLIT_LABEL = { auto: "from actuals", even: "even", month: "one month", custom: "monthly" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const fmt = (v, digits = 0) =>
  v == null || !Number.isFinite(Number(v))
    ? "—"
    : Number(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
const commitOnEnter = (e) => { if (e.key === "Enter") e.currentTarget.blur(); };
// A focused number field changes under the mouse wheel — drop focus instead of the amount.
const blurOnWheel = (e) => e.currentTarget.blur();
const neg = (v) => (Number(v) < 0 ? "bb-neg" : undefined);
// The Fixed field shows its amount grouped ("500,000") like the figures beside it and the raw
// number while it is being typed in. en-US on both sides, so the commas it adds are the ones
// it strips — a locale that groups with "." would otherwise read 500.000 back as 500.
const groupAmount = (v) => (v == null || v === "" ? "" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const parseAmount = (text) => {
  const t = String(text).replace(/,/g, "").trim();
  return t === "" ? null : Number(t);
};
const STATUS = { draft: "draft", published: "live", superseded: "superseded", unpublished: "un-published" };
const buildLabel = (b) =>
  `${b.target_year ?? b.targetYear} v${b.build_no ?? b.buildNo} · ${STATUS[b.status] || b.status}` +
  `${b.note ? ` — ${b.note}` : ""}`;
// Where the page opens: the newest year's live build, else that year's newest (builds arrive newest first).
const defaultBuild = (builds) =>
  builds.find((b) => b.target_year === builds[0].target_year && b.status === "published") || builds[0];

function RateLine({ label, rate, targetYear, digits = 2, suffix = "" }) {
  if (!rate) return <span className="bb-rate">{label}: <strong>no rate</strong></span>;
  const carried = rate.fromYear != null && rate.fromYear < targetYear;
  return (
    <span className="bb-rate">
      {label} <strong>{fmt(rate.rate, digits)}{suffix}</strong>
      {rate.fromYear != null && (
        <span className="bb-muted"> · {carried ? `carried forward from ${rate.fromYear}` : `set for ${rate.fromYear}`}</span>
      )}
    </span>
  );
}

/**
 * A line's month split, typed per month. Weights are stored as proportions (the server divides by
 * their sum), so the same twelve numbers can be entered two ways:
 *  - "pct": percentages of the annual figure; nothing saves until they total 100%.
 *  - "amount" (Fixed lines only): money per month, shown signed like the Budget row. Typed
 *    negatives stay negative and positives take the line's sign; saving sets the Fixed amount to
 *    their signed sum and stores their magnitudes as the weights. Months of both signs are refused.
 * Blank is nothing that month. Saves when focus leaves the row; the parent keys this on the saved
 * weights, so a save or refusal resets it.
 */
const round2 = (v) => Math.round(v * 100) / 100;
function MonthWeights({ line, mode, busy, onSave }) {
  const weights = (line.splitWeights || []).map(Number);
  const wSum = weights.reduce((a, b) => a + b, 0);
  // The line's sign: its own Fixed amount's, else its estimate's, else income-positive.
  const lineSign = Math.sign(Number(line.fixedAmount) || 0) || Math.sign(Number(line.leFy) || 0) || 1;
  const annual = Number(line.fixedAmount) || 0;
  const show = (w) => (mode === "amount" ? round2((annual * w) / wSum) : round2((100 * w) / wSum));
  const saved = MONTHS.map((_, i) => (wSum && weights[i] ? String(show(weights[i])) : ""));
  const [values, setValues] = useState(saved);
  const nums = values.map((v) => Number(v) || 0);
  const anyNeg = nums.some((v) => v < 0);
  const mixed = anyNeg && nums.some((v) => v > 0);
  const total = round2(nums.reduce((s, v) => s + Math.abs(v), 0)); // magnitude in amount mode
  const left = round2(100 - round2(nums.reduce((s, v) => s + v, 0)));
  const dirty = values.some((v, i) => v.trim() !== saved[i]);
  const sign = anyNeg ? -1 : lineSign;
  // Why the row will not save, said on the page rather than left to a silent no-op.
  const problem = mode === "amount"
    ? (mixed ? "months of both signs — enter them all with one sign" : total === 0 ? "enter at least one month" : null)
    : (anyNeg ? "a percentage cannot be negative" : left !== 0 ? "not saved until the months total 100%" : null);
  return (
    <>
      <p className="bb-weights-status" role="status">
        {mode === "amount" ? (
          <>
            <strong>{fmt(mixed ? null : sign * total, 2)}</strong> {line.currency} total
            {dirty && !problem && <span className="bb-muted"> · becomes the Fixed amount when you leave the row</span>}
          </>
        ) : (
          <>
            <strong>{fmt(100 - left, 2)}%</strong> allocated ·{" "}
            {left === 0 ? "complete" : left > 0 ? `${fmt(left, 2)}% left to allocate` : `${fmt(-left, 2)}% over`}
            {dirty && left !== 0 && !anyNeg && <span className="bb-muted"> · not saved until the months total 100%</span>}
          </>
        )}
        {dirty && problem && (mode === "amount" || anyNeg) && <span className="bb-flag"> ⚠ Not saved: {problem}</span>}
      </p>
      <table className="bb-months bb-weights">
        <thead><tr><th className="bb-months__lbl" />{MONTHS.map((m) => <th key={m} className="num">{m}</th>)}</tr></thead>
        <tbody>
          <tr onBlur={(e) => {
            if (e.currentTarget.contains(e.relatedTarget)) return;
            if (!dirty || problem) return;
            const trimmed = values.map((v) => v.trim());
            onSave(mode === "amount"
              ? { fixedAmount: round2(sign * total), splitWeights: trimmed.map((v) => (v === "" ? "" : String(Math.abs(Number(v))))) }
              : { splitWeights: trimmed });
          }}>
            <th scope="row" className="bb-months__lbl">{mode === "amount" ? `Amount ${line.currency}` : "Weight %"}</th>
            {MONTHS.map((m, i) => (
              <td key={m} className="num">
                <input type="number" min={mode === "amount" ? undefined : "0"} step={mode === "amount" ? "1" : "0.01"} className="bb-num-input" placeholder="0"
                  aria-label={`${line.category} ${mode === "amount" ? "amount" : "percent"} for ${m}`} value={values[i]} disabled={busy}
                  onChange={(e) => setValues(values.map((v, j) => (j === i ? e.target.value : v)))}
                  onKeyDown={commitOnEnter} onWheel={blurOnWheel} />
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </>
  );
}

function BudgetBuilder() {
  const [sources, setSources] = useState({ les: [], scenarios: [], builds: [] });
  const [selectedId, setSelectedId] = useState(null);
  const [view, setView] = useState(null);
  const [split, setSplit] = useState(null);       // preview data, for the month rows
  const [openLine, setOpenLine] = useState(null);
  const [pendingCustom, setPendingCustom] = useState(null); // a line switching to monthly, not yet saved
  const [pctEntry, setPctEntry] = useState(() => new Set()); // Fixed lines whose months are typed as % rather than amounts
  const [form, setForm] = useState({ leId: "", scenario: "", parentId: "", note: "" });
  const [dialog, setDialog] = useState(null);     // { kind: 'publish' | 'unpublish' | 'delete', preview? }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rev, setRev] = useState(0);              // remounts the number inputs after every save, kept or refused
  const [comparing, setComparing] = useState(false);
  const [comparingForecast, setComparingForecast] = useState(false); // CR102
  const [cashFlowOpen, setCashFlowOpen] = useState(false); // CR104
  const [itemsFor, setItemsFor] = useState(null);        // CR100: the line whose items modal is open
  const [itemsError, setItemsError] = useState("");
  const [confirmLeave, setConfirmLeave] = useState(null); // { line, policy } — leaving Itemised deletes the rows
  const [showInactive, setShowInactive] = useState(false); // CR101: lines on accounts inactive from the target year
  const [filter, setFilter] = useState({ currency: "", policy: "", parent: "" }); // "" = all

  const loadSources = useCallback(async () => {
    const data = Rest.unwrap(await Rest.get("/budget-builder"));
    setSources(data);
    return data;
  }, []);

  const loadBuild = useCallback(async (id) => {
    if (!id) return;
    const data = Rest.unwrap(await Rest.get(`/budget-builder/${id}`));
    setView(data);
    setSplit(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadSources()
      .then((data) => {
        if (cancelled) return;
        setForm((f) => ({ ...f, leId: f.leId || data.les[0]?.id || "", scenario: f.scenario || data.scenarios[0] || "" }));
        if (data.builds.length) setSelectedId(defaultBuild(data.builds).id);
      })
      .catch((e) => !cancelled && setError(e.message || "Could not load the builder"));
    return () => { cancelled = true; };
  }, [loadSources]);

  useEffect(() => {
    if (!selectedId) return undefined;
    let cancelled = false;
    Rest.get(`/budget-builder/${selectedId}`)
      .then((r) => { if (!cancelled) { setView(Rest.unwrap(r)); setSplit(null); } })
      .catch((e) => !cancelled && setError(e.message || "Could not load that build"));
    return () => { cancelled = true; };
  }, [selectedId]);

  const shown = view && view.build.id === selectedId ? view : null;
  const isDraft = shown?.build.status === "draft";
  const targetYear = shown?.build.targetYear;

  const run = async (fn, okMessage) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
      if (okMessage) setNotice(okMessage);
    } catch (e) {
      setError(e?.message || "That did not work");
    } finally {
      setBusy(false);
    }
  };

  const createDraft = () => run(async () => {
    const res = Rest.unwrap(await Rest.post("/budget-builder", {
      sourceLeId: Number(form.leId), scenarioName: form.scenario,
      parentBuildId: form.parentId ? Number(form.parentId) : null, note: form.note || null,
    }));
    await loadSources();
    setSelectedId(res.build.id);
    setForm((f) => ({ ...f, note: "", parentId: "" }));
    const notes = [];
    if (res.dropped?.length) {
      notes.push(`${res.dropped.length} line(s) of the build you started from are not in this LE and were not carried (they were not Fixed or Itemised).`);
    }
    if (res.notices?.length) notes.push(...res.notices);
    if (notes.length) setNotice(notes.join(" "));
  });

  // A copy of a build of the same year is a copy: it takes that build's estimate and scenario, so a
  // newer estimate in the form cannot silently change every line. A scenario that can no longer
  // price it stays as chosen; a build of another year seeds settings only.
  const chooseStartFrom = (value) => {
    const parent = sources.builds.find((b) => b.id === Number(value));
    const le = sources.les.find((l) => l.id === Number(form.leId));
    const sameYear = parent && le && parent.target_year === le.budget_year + 1;
    setForm({
      ...form,
      parentId: value,
      leId: sameYear && sources.les.some((l) => l.id === parent.source_le_id) ? parent.source_le_id : form.leId,
      scenario: sameYear && parent.has_rates && sources.scenarios.includes(parent.scenario_name)
        ? parent.scenario_name : form.scenario,
    });
  };

  // Only a draft is editable (the server refuses the rest), so a published, superseded or
  // un-published build is changed through a copy: a new draft started from it, on its own
  // estimate and rates. Un-publishing does not unlock a build — this is the way in.
  const editAsDraft = () => run(async () => {
    const b = sources.builds.find((x) => x.id === selectedId);
    if (!b) return;
    // The build's own estimate may since have been superseded by a re-finalised one of the same
    // year (only a final LE can seed a build) — then start from the newest final LE for that year,
    // which is the same choice the New draft row would make, and say so.
    const own = sources.les.find((l) => l.id === b.source_le_id);
    const le = own || sources.les.find((l) => l.budget_year === b.target_year - 1);
    if (!le) throw new Error(`No finalised ${b.target_year - 1} estimate to start a ${b.target_year} draft from — finalise one on Latest Estimate first.`);
    const res = Rest.unwrap(await Rest.post("/budget-builder", {
      sourceLeId: le.id, scenarioName: b.scenario_name, parentBuildId: b.id, note: null,
    }));
    await loadSources();
    setSelectedId(res.build.id);
    setNotice([`Draft v${res.build.build_no} started from v${b.build_no} — edit it, then publish it to replace the ${b.target_year} budget.`,
      ...(own ? [] : [`v${b.build_no}'s estimate has since been re-finalised, so the draft uses the current ${le.name}; Recurring lines are recomputed from it.`]),
      ...(res.dropped?.length ? [`${res.dropped.length} line(s) of v${b.build_no} are not in its estimate and were not carried.`] : []),
      ...(res.notices || [])].join(" "));
  });

  const saveName = (note) => run(async () => {
    try {
      setView(Rest.unwrap(await Rest.patch(`/budget-builder/${selectedId}`, { note })));
      await loadSources();
    } finally {
      setRev((r) => r + 1);
    }
  });

  // The owner's own planning mark: saved straight away, changes no figure, and never closes a row.
  const toggleDone = (line) => run(async () => {
    setView(Rest.unwrap(await Rest.patch(`/budget-builder/${selectedId}/lines/${line.id}/done`, { done: !line.done })));
  });

  const openItems = (lineId) => {
    setItemsError("");
    setItemsFor(lineId);
    setOpenLine(lineId); // loads the preview, which carries the reference rows
  };
  // Errors stay in the modal, with the rows the owner typed (CR100 §4.5).
  const saveItems = async (lineId, items) => {
    setBusy(true);
    setItemsError("");
    setNotice("");
    try {
      const data = Rest.unwrap(await Rest.put(`/budget-builder/${selectedId}/lines/${lineId}/items`, { items }));
      const { setOneOff, ...next } = data;
      setView(next);
      setSplit(null);
      setItemsFor(null);
      setRev((r) => r + 1);
      if (setOneOff?.length) {
        setNotice(`Items saved. Set to One-off so the items are not counted twice: the ${setOneOff.map((x) => x.currency).join(", ")} line(s) of this category.`);
      }
    } catch (e) {
      setItemsError(e?.message || "The items were not saved");
    } finally {
      setBusy(false);
    }
  };

  const patchLine = (lineId, patch) => run(async () => {
    try {
      const data = Rest.unwrap(await Rest.patch(`/budget-builder/${selectedId}/lines/${lineId}`, patch));
      setView(data);
      setSplit(null);
    } finally {
      setRev((r) => r + 1);
    }
  });

  // An open line shows its month split. Every edit clears `split`, so this refetches it by itself;
  // it runs outside `run` so a refused edit's error stays on screen.
  useEffect(() => {
    if (openLine == null || split || !selectedId) return undefined;
    let cancelled = false;
    Rest.get(`/budget-builder/${selectedId}/preview`)
      .then((r) => { if (!cancelled) setSplit(Rest.unwrap(r)); })
      .catch((e) => !cancelled && setError(e.message || "Could not load the month split"));
    return () => { cancelled = true; };
  }, [openLine, split, selectedId]);

  const openDialog = (kind) => run(async () => {
    const preview = kind === "publish" ? Rest.unwrap(await Rest.get(`/budget-builder/${selectedId}/preview`)) : null;
    setDialog({ kind, preview });
  });

  const confirmDialog = () => run(async () => {
    const { kind, preview } = dialog;
    if (kind === "publish") {
      const r = Rest.unwrap(await Rest.post(`/budget-builder/${selectedId}/publish`, { checksum: preview.checksum }));
      setNotice(`Published ${r.year} v${r.buildNo}: ${fmt(r.written)} budget rows written.`);
    } else if (kind === "unpublish") {
      const r = Rest.unwrap(await Rest.post(`/budget-builder/${selectedId}/unpublish`, {}));
      setNotice(`Un-published: the ${r.year} budget is back as it was (${fmt(r.restored)} rows)` +
        (r.live ? ` — ${r.year} v${r.live} is live again.` : " — before any build."));
    } else if (kind === "delete") {
      await Rest.del(`/budget-builder/${selectedId}`);
      setForm((f) => (Number(f.parentId) === selectedId ? { ...f, parentId: "" } : f));
      setSelectedId(null);
      setView(null);
    }
    setDialog(null);
    const data = await loadSources();
    if (kind !== "delete") await loadBuild(selectedId);
    else if (data.builds.length) setSelectedId(defaultBuild(data.builds).id);
  });

  const splitById = useMemo(() => new Map((split?.split || []).map((s) => [s.id, s])), [split]);
  const linesById = useMemo(() => new Map((view?.lines || []).map((l) => [l.id, l])), [view]);
  // CR100: which currency line of each category is itemised, for the notes on its siblings.
  // CR101: a line whose account is inactive from the target year is hidden (it reads 0 and publishes
  // nothing), and a group header with nothing visible under it goes too. "show" brings them back.
  // The filters narrow the lines; "parent" is the second-level group (Financial Income, Travel…).
  // While a filter is on, a group's subtotal is the sum of the lines it still shows.
  const parentGroups = useMemo(() => (view?.rows || []).filter((r) => r.kind === "group" && r.depth === 1)
    .map((r) => r.name), [view]);
  const filtering = Boolean(filter.currency || filter.policy || filter.parent);
  const visibleRows = useMemo(() => {
    const rows = view?.rows || [];
    let parent = null;
    const parentOf = rows.map((row) => {
      if (row.kind === "group" && row.depth <= 1) parent = row.depth === 1 ? row.name : null;
      return parent;
    });
    const lineVisible = (row, i) => {
      const l = linesById.get(row.lineId);
      return (showInactive || !l?.inactive)
        && (!filter.currency || l?.currency === filter.currency)
        && (!filter.policy || l?.policy === filter.policy)
        && (!filter.parent || parentOf[i] === filter.parent);
    };
    // A line a filter drops still shows, as context, when a line nested under it is shown.
    const shownChild = new Set(rows.filter((r, i) => r.under && lineVisible(r, i)).map((r) => r.under));
    const out = [];
    rows.forEach((row, i) => {
      if (row.kind !== "group") {
        if (lineVisible(row, i)) out.push(row);
        else if (shownChild.has(row.lineId)) out.push({ ...row, context: true });
        return;
      }
      const kept = [];
      for (let j = i + 1; j < rows.length && rows[j].depth > row.depth; j++) {
        if (rows[j].kind !== "group" && lineVisible(rows[j], j)) kept.push(linesById.get(rows[j].lineId));
      }
      if (!kept.length) return;
      if (!filtering) { out.push(row); return; }
      const usds = kept.map((l) => l?.annualUsd);
      const usd = usds.some((u) => u == null) ? null : Math.round(usds.reduce((a, b) => a + b, 0) * 100) / 100;
      out.push({ ...row, usd });
    });
    return out;
  }, [view, linesById, showInactive, filter, filtering]);
  const shownLineCount = visibleRows.filter((r) => r.kind !== "group" && !r.context).length;
  const itemisedOn = useMemo(() => new Map((view?.lines || [])
    .filter((l) => l.policy === "itemised").map((l) => [l.categoryId, l.currency])), [view]);
  // What a line can roll into: USD (created if missing) or another currency line of its category that
  // neither rolls itself nor is itemised — the server refuses the rest.
  const rollTargets = useMemo(() => {
    const byCat = new Map();
    for (const l of view?.lines || []) {
      if (!byCat.has(l.categoryId)) byCat.set(l.categoryId, []);
      byCat.get(l.categoryId).push(l);
    }
    return (l) => {
      const sib = (byCat.get(l.categoryId) || []).filter((s) => s.id !== l.id);
      const blocked = new Set(sib.filter((s) => s.rolledInto || s.policy === "itemised").map((s) => s.currency));
      return [...new Set(["USD", ...sib.map((s) => s.currency)])]
        .filter((c) => c !== l.currency && !blocked.has(c));
    };
  }, [view]);
  const hasPublished = (b) => b.status === "superseded" || b.status === "unpublished";
  const canPublish = shown && (isDraft || hasPublished(shown.build));
  const readersNote = (readers) =>
    readers?.length
      ? `${readers.join(", ")} use${readers.length === 1 ? "s" : ""} this year as its base year — regenerate after this.`
      : null;

  let stripe = 0; // the grid's row stripes, counted as it renders
  return (
    <main className="page-container">
      <div className="report-toolbar-header">
        <div className="report-toolbar-header__text">
          <h1 className="report-toolbar-header__title">Budget Builder</h1>
          <p className="report-toolbar-header__description">
            Next year&apos;s budget from this year&apos;s latest finalised estimate. Set each category to
            Recurring, One-off or Fixed; nothing changes the real budget until you publish.
          </p>
        </div>
      </div>

      <section className="bb-toolbar" aria-label="Builds">
        <label className="bb-field">
          <span className="bb-label">Build</span>
          <select value={selectedId ?? ""} onChange={(e) => setSelectedId(Number(e.target.value) || null)}
            disabled={!sources.builds.length || busy}>
            {!sources.builds.length && <option value="">none yet</option>}
            {sources.builds.map((b) => (
              <option key={b.id} value={b.id}>{buildLabel(b)} · {b.le_name}</option>
            ))}
          </select>
        </label>
        {shown && (
          <label className="bb-field">
            <span className="bb-label">Name</span>
            <input key={`n${shown.build.id}-${shown.build.note ?? ""}-${rev}`} type="text"
              defaultValue={shown.build.note ?? ""} placeholder="none" disabled={busy} onKeyDown={commitOnEnter}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== (shown.build.note ?? "")) saveName(v);
              }} />
          </label>
        )}
        <div className="bb-actions">
          {canPublish && (
            <button type="button" className={isDraft ? "btn btn--primary" : "btn btn--outline"}
              onClick={() => openDialog("publish")} disabled={busy}>
              {isDraft ? "Publish…" : "Publish again…"}
            </button>
          )}
          {shown?.build.status === "published" && (
            <button type="button" className="btn btn--outline" onClick={() => openDialog("unpublish")} disabled={busy}>
              Un-publish…
            </button>
          )}
          {shown && !isDraft && (
            <button type="button" className="btn btn--outline" onClick={editAsDraft} disabled={busy}>
              Edit as a new draft
            </button>
          )}
          {isDraft && (
            <button type="button" className="btn btn--outline" onClick={() => openDialog("delete")} disabled={busy}>
              Delete draft
            </button>
          )}
          {shown && (
            <button type="button" className="btn btn--outline" aria-pressed={comparing}
              onClick={() => setComparing((c) => !c)}>
              {comparing ? "Hide comparison" : "Compare builds"}
            </button>
          )}
          {shown && (
            <button type="button" className="btn btn--outline" onClick={() => setComparingForecast(true)}>
              Compare forecast
            </button>
          )}
          {shown && (
            <button type="button" className="btn btn--outline" onClick={() => setCashFlowOpen(true)}>
              Cash flow
            </button>
          )}
        </div>
      </section>

      <section className="bb-toolbar" aria-label="New draft">
        <label className="bb-field">
          <span className="bb-label">Estimate</span>
          <select value={form.leId} onChange={(e) => setForm({ ...form, leId: e.target.value })} disabled={busy}>
            {!sources.les.length && <option value="">no finalised estimate</option>}
            {sources.les.map((l) => (
              <option key={l.id} value={l.id}>{l.name} → {l.budget_year + 1} budget</option>
            ))}
          </select>
        </label>
        <label className="bb-field">
          <span className="bb-label">Rates from</span>
          <select value={form.scenario} onChange={(e) => setForm({ ...form, scenario: e.target.value })} disabled={busy}>
            {sources.scenarios.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label className="bb-field">
          <span className="bb-label">Start from</span>
          <select value={form.parentId} onChange={(e) => chooseStartFrom(e.target.value)} disabled={busy}>
            <option value="">remembered settings</option>
            {sources.builds.map((b) => <option key={b.id} value={b.id}>{buildLabel(b)}</option>)}
          </select>
        </label>
        <label className="bb-field">
          <span className="bb-label">Name</span>
          <input type="text" value={form.note} placeholder="optional"
            onChange={(e) => setForm({ ...form, note: e.target.value })} disabled={busy} />
        </label>
        <div className="bb-actions">
          <button type="button" className="btn btn--outline" onClick={createDraft}
            disabled={busy || !form.leId || !form.scenario}>
            New draft
          </button>
        </div>
      </section>

      {error && !dialog && <p className="bb-error" role="alert">{error}</p>}
      {notice && <p className="bb-notice" role="status">{notice}</p>}

      {!sources.builds.length && !error && (
        <p className="bb-muted">
          No build yet. Pick a finalised estimate and the scenario whose inflation and exchange rates to
          use, then <strong>New draft</strong>.
        </p>
      )}

      {shown && comparing && (
        <BuildCompare year={targetYear} current={shown} refreshKey={sources.builds} />
      )}

      {shown && (
        <>
          <section className="bb-rates" aria-label="Rates">
            <span>
              <strong>{targetYear} v{shown.build.buildNo}</strong>
              <span className="bb-muted"> · {STATUS[shown.build.status]} · from {shown.build.le.name} · rates from {shown.build.scenario}</span>
            </span>
            <RateLine label="Inflation" rate={shown.rates.inflation} targetYear={targetYear} digits={1} suffix="%" />
            <RateLine label="PLN per USD" rate={shown.rates.fx.PLN} targetYear={targetYear} />
            <RateLine label="EUR per USD" rate={shown.rates.fx.EUR} targetYear={targetYear} />
            <span className="bb-rate">
              <strong>{shown.lines.filter((l) => l.done && !l.inactive).length}</strong> of{" "}
              {shown.lines.filter((l) => !l.inactive).length} lines done
            </span>
            {shown.lines.some((l) => l.inactive) && (
              <span className="bb-muted">
                {shown.lines.filter((l) => l.inactive).length} line(s) {showInactive ? "shown" : "hidden"}: their accounts are
                inactive from {targetYear} and publish nothing ·{" "}
                <button type="button" className="bb-linkish" onClick={() => setShowInactive((v) => !v)}>
                  {showInactive ? "hide them" : "show them"}
                </button>
              </span>
            )}
            {!isDraft && (
              <span className="bb-muted">
                Read-only — only a draft can be edited{shown.build.status === "unpublished" ? "; un-publishing does not unlock a build" : ""}.
                Use <strong>Edit as a new draft</strong> to change it.
              </span>
            )}
            {isDraft && [shown.rates.inflation, shown.rates.fx.PLN, shown.rates.fx.EUR].some((r) => r && r.fromYear < targetYear) && (
              <span className="bb-muted">
                Rates for {targetYear} are not set in {shown.build.scenario}; set them on Forecast Scenarios
                first if these are not what you expect.
              </span>
            )}
            {isDraft && !shown.rates.inflation && (
              <span className="bb-flag">
                {shown.build.scenario} has no inflation rate, so Recurring lines have no figure and this draft
                cannot be published. Start a new draft from it with another scenario, or restore the rates.
              </span>
            )}
          </section>

          <section className="bb-filters" aria-label="Filter lines">
            <label>Currency{" "}
              <select value={filter.currency} onChange={(e) => setFilter((f) => ({ ...f, currency: e.target.value }))}>
                <option value="">All</option>
                {["USD", "PLN", "EUR"].filter((c) => shown.lines.some((l) => l.currency === c))
                  .map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label>Policy{" "}
              <select value={filter.policy} onChange={(e) => setFilter((f) => ({ ...f, policy: e.target.value }))}>
                <option value="">All</option>
                {POLICIES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
            </label>
            <label>Parent category{" "}
              <select value={filter.parent} onChange={(e) => setFilter((f) => ({ ...f, parent: e.target.value }))}>
                <option value="">All</option>
                {parentGroups.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            {filtering && (
              <span className="bb-muted">
                {shownLineCount} line(s) shown; group totals are of these lines, the totals at the bottom are the whole build ·{" "}
                <button type="button" className="bb-linkish" onClick={() => setFilter({ currency: "", policy: "", parent: "" })}>
                  clear filters
                </button>
              </span>
            )}
          </section>

          <div className="bb-table-wrap bb-table-wrap--grid">
            <table className="bb-table bb-table--grid">
              <thead>
                <tr>
                  <th>Category</th>
                  <th className="bb-col-cur">Cur</th>
                  <th className="num">{shown.build.le.name}</th>
                  <th className="bb-col-policy">Policy</th>
                  <th className="num">Inflation %</th>
                  <th className="num">Fixed (local, signed)</th>
                  <th className="num">Budget {targetYear}</th>
                  <th className="num">In USD</th>
                  <th className="num">vs estimate</th>
                  <th className="num">Budget {shown.build.le.year}</th>
                  <th className="bb-col-months">Months</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => {
                  // A nested line takes the stripe of the line above it, so the two read as one block.
                  if (!row.under) stripe += 1;
                  if (row.kind === "group") {
                    return (
                      <tr key={`group-${row.categoryId ?? "other"}`} className={`bb-row--group bb-row--group-d${Math.min(row.depth, 2)}`}>
                        <td colSpan={7} style={{ paddingLeft: `${0.5 + row.depth * 1.1}rem` }}>{row.name}</td>
                        <td className={`num ${neg(row.usd) || ""}`}>{fmt(row.usd)}</td>
                        <td colSpan={3} />
                      </tr>
                    );
                  }
                  const l = linesById.get(row.lineId);
                  const s = splitById.get(l.id);
                  const signFlipped = l.policy === "fixed" && l.fixedAmount && Number(l.leFy) &&
                    Math.sign(l.fixedAmount) !== Math.sign(Number(l.leFy));
                  // CR098: a line whose budget lives on a sibling nests under it — "rolled" into another
                  // currency line, or a One-off beside the itemised line ("items").
                  const rolled = row.nest === "rolled";
                  const rowClass = [stripe % 2 ? "" : "bb-row--alt", l.isParent && l.annual ? "bb-row--blocked" : "",
                    row.under ? "bb-row--child" : "", row.context ? "bb-row--context" : ""]
                    .filter(Boolean).join(" ") || undefined;
                  return (
                    <Fragment key={l.id}>
                      <tr className={rowClass}>
                        <td style={{ paddingLeft: `${0.5 + row.depth * 1.1}rem` }}>
                          <span className="bb-cat">
                          <button type="button" className="bb-done" aria-pressed={l.done} disabled={busy}
                            aria-label={`${l.category} (${l.currency}) ${l.done ? "done — mark not done" : "mark done"}`}
                            title={l.done ? "Done — click to unmark" : "Mark this line done"}
                            onClick={() => toggleDone(l)}>
                            {l.done ? "✓" : ""}
                          </button>
                          {row.under ? (
                            <span className="bb-nest" title={l.category}>↳ {rolled ? "rolled in" : "on items"}</span>
                          ) : (
                            <button type="button" className="bb-linkish" onClick={() => setOpenLine(openLine === l.id ? null : l.id)}
                              aria-expanded={openLine === l.id}>
                              {l.category}
                            </button>
                          )}
                          </span>
                          {l.isParent && <span className="bb-flag"> ⚠ parent — not in the forecast&apos;s base year</span>}
                          {!l.isParent && !l.onForecastLine && <span className="bb-muted"> · on no forecast line</span>}
                          {l.inactive && <span className="bb-muted"> · inactive from {String(l.inactiveFrom).slice(0, 7)} — publishes nothing</span>}
                          {!row.under && l.policy !== "itemised" && itemisedOn.has(l.categoryId) && (l.policy === "one_off"
                            ? <span className="bb-muted"> · itemised on the {itemisedOn.get(l.categoryId)} line</span>
                            : <span className="bb-flag"> ⚠ the itemised {itemisedOn.get(l.categoryId)} line also budgets this category — both count</span>)}
                          {!row.under && l.rolledInto && <span className="bb-muted"> · rolled into the {l.rolledInto} line</span>}
                        </td>
                        <td className="bb-cur">
                          {l.currency}
                          {/* Roll a line into another currency line of its category: budgeted once, in that currency.
                              A line that takes rolls in cannot itself roll. */}
                          {isDraft && l.policy !== "itemised" && !l.inactive && l.rolledIn == null
                            && (l.rolledInto || rollTargets(l).length > 0) && (
                            <select className={`bb-roll${l.rolledInto ? " bb-rolled" : ""}`} value={l.rolledInto || ""} disabled={busy}
                              aria-label={`${l.category} (${l.currency}) roll into`}
                              title="Roll into another currency line of this category: its estimate joins that line's, at the build's rates"
                              onChange={(e) => patchLine(l.id, { rolledInto: e.target.value || null })}>
                              <option value="">{l.rolledInto ? "↩ unroll" : "↪"}</option>
                              {[...new Set([...(l.rolledInto ? [l.rolledInto] : []), ...rollTargets(l)])]
                                .map((c) => <option key={c} value={c}>→ {c}</option>)}
                            </select>
                          )}
                        </td>
                        {/* A line with lines rolled in shows the combined estimate its figure grows from. */}
                        <td className={`num ${neg(l.rolledIn != null ? l.baseLe : l.leFy) || ""} ${l.rolledInto ? "bb-muted" : ""}`}
                          title={l.rolledIn != null ? `Own ${fmt(l.leFy)} + rolled in ${fmt(l.rolledIn)}` : undefined}>
                          {fmt(l.rolledIn != null ? l.baseLe : l.leFy)}
                        </td>
                        <td>
                          {/* A rolled line's policy cell carries what it adds to its target, in the target's currency. */}
                          {rolled ? <span className="bb-muted" title={`Joins the ${l.rolledInto} line's estimate at the build's rates`}>
                            ≈ {l.rolledLe == null ? "? (no rate)" : fmt(l.rolledLe)} {l.rolledInto}</span> : l.rolledInto ? <span className="bb-muted">Rolled → {l.rolledInto}</span> : isDraft ? (
                            <select value={l.policy} aria-label={`${l.category} policy`} disabled={busy}
                              onChange={(e) => {
                                const policy = e.target.value;
                                // Itemised arrives by saving items; nothing changes until Save.
                                if (policy === "itemised") return openItems(l.id);
                                if (l.policy === "itemised") return setConfirmLeave({ line: l, policy });
                                patchLine(l.id, { policy });
                              }}>
                              {/* Itemised: not on a parent, nor on a second line of an itemised category (D6). */}
                              {POLICIES.filter((p) => p.value !== "itemised" || l.policy === "itemised"
                                || (!l.isParent && !itemisedOn.has(l.categoryId)))
                                .map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                            </select>
                          ) : POLICIES.find((p) => p.value === l.policy)?.label}
                        </td>
                        <td className="num">
                          {l.rolledInto ? "" : l.policy === "recurring" && isDraft ? (
                            <input key={`i${l.id}-${l.inflationPct}-${rev}`} type="number" step="0.1" className="bb-num-input"
                              aria-label={`${l.category} inflation override`} defaultValue={l.inflationPct ?? ""}
                              placeholder={fmt(shown.rates.inflation?.rate, 1)} disabled={busy}
                              onKeyDown={commitOnEnter} onWheel={blurOnWheel}
                              onBlur={(e) => {
                                const v = e.target.value === "" ? null : Number(e.target.value);
                                if (v !== l.inflationPct) patchLine(l.id, { inflationPct: v });
                              }} />
                          ) : l.policy === "recurring" ? fmt(l.effectiveInflationPct, 1) : ""}
                        </td>
                        <td className="num">
                          {l.rolledInto ? "" : l.policy === "fixed" && isDraft ? (
                            <input key={`f${l.id}-${l.fixedAmount}-${rev}`} type="text" inputMode="decimal" className="bb-num-input"
                              aria-label={`${l.category} fixed amount, ${l.currency}, signed`} defaultValue={groupAmount(l.fixedAmount)}
                              disabled={busy} onKeyDown={commitOnEnter}
                              onFocus={(e) => { e.target.value = l.fixedAmount ?? ""; e.target.select(); }}
                              onBlur={(e) => {
                                const v = parseAmount(e.target.value);
                                if (v !== null && !Number.isFinite(v)) { e.target.value = groupAmount(l.fixedAmount); return; }
                                if (v !== (l.fixedAmount == null ? null : Number(l.fixedAmount))) patchLine(l.id, { fixedAmount: v });
                                else e.target.value = groupAmount(l.fixedAmount);
                              }} />
                          ) : l.policy === "fixed" ? fmt(l.fixedAmount) : l.policy === "itemised" ? (
                            <span className="bb-muted bb-sum" title="Sum of the line's items">Σ {fmt(l.annual)}</span>
                          ) : ""}
                          {signFlipped && <div className="bb-flag">⚠ opposite sign to the estimate</div>}
                        </td>
                        {/* A rolled line has no budget of its own: a dash, not a 0 that reads as a choice. */}
                        {rolled ? <><td className="num bb-muted">—</td><td className="num bb-muted">—</td><td className="num bb-muted">—</td></> : <>
                        <td className={`num bb-strong ${neg(l.annual) || ""}`}>{fmt(l.annual)}</td>
                        <td className={`num ${neg(l.annualUsd) || ""}`}>{fmt(l.annualUsd)}</td>
                        <td className={`num ${neg(l.vsLe) || ""}`}>{fmt(l.vsLe)}</td></>}
                        <td className={`num ${neg(l.thisYearBudget) || ""}`}>{fmt(l.thisYearBudget)}</td>
                        <td>
                          {l.policy === "itemised" ? (
                            <button type="button" className="btn btn--secondary btn--sm" disabled={busy}
                              aria-label={`${l.category} (${l.currency}) items`} onClick={() => openItems(l.id)}>
                              Items ({l.items?.length ?? 0})
                            </button>
                          ) : row.under ? null : isDraft ? (
                            <span className="bb-split">
                              <select value={pendingCustom === l.id ? "custom" : l.splitMethod}
                                aria-label={`${l.category} month split`} disabled={busy}
                                onChange={(e) => {
                                  const method = e.target.value;
                                  // An open line stays open, so its month split refreshes in place.
                                  if (method === "custom") setOpenLine(l.id);
                                  // Month weights start blank and save only once they total 100%; until then
                                  // the line keeps the split it had.
                                  setPendingCustom(method === "custom" && l.splitMethod !== "custom" ? l.id : null);
                                  if (method === l.splitMethod) return;
                                  if (method === "custom") return;
                                  patchLine(l.id, method === "month" ? { splitMethod: "month", splitMonth: l.splitMonth || 1 }
                                    : { splitMethod: method });
                                }}>
                                <option value="auto">from actuals</option>
                                <option value="even">even</option>
                                <option value="month">one month</option>
                                <option value="custom">monthly</option>
                              </select>
                              {l.splitMethod === "month" && pendingCustom !== l.id && (
                                <select value={l.splitMonth || 1} aria-label={`${l.category} month`} disabled={busy}
                                  onChange={(e) => patchLine(l.id, { splitMethod: "month", splitMonth: Number(e.target.value) })}>
                                  {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
                                </select>
                              )}
                            </span>
                          ) : SPLIT_LABEL[l.splitMethod] || l.splitMethod}
                        </td>
                      </tr>
                      {openLine === l.id && (
                        <tr className="bb-months-row">
                          <td colSpan={11}>
                            {isDraft && (l.splitMethod === "custom" || pendingCustom === l.id) && (
                              <>
                                {(() => {
                                  const mode = l.policy === "fixed" && !pctEntry.has(l.id) ? "amount" : "pct";
                                  return (
                                    <>
                                      <span className="bb-muted">
                                        {mode === "amount"
                                          ? "Monthly, as amounts: what goes in each month; their total becomes the Fixed amount. Blank is nothing that month."
                                          : "Monthly, as percentages of the annual figure; blank is nothing that month."}
                                      </span>
                                      {l.policy === "fixed" && (
                                        <label className="bb-muted bb-entry-mode">
                                          {" "}· enter as{" "}
                                          <select value={mode} disabled={busy} aria-label={`${l.category} enter months as`}
                                            onChange={(e) => setPctEntry((prev) => {
                                              const next = new Set(prev);
                                              if (e.target.value === "pct") next.add(l.id); else next.delete(l.id);
                                              return next;
                                            })}>
                                            <option value="amount">amounts</option>
                                            <option value="pct">percent</option>
                                          </select>
                                        </label>
                                      )}
                                      <MonthWeights key={`w${l.id}-${mode}-${l.fixedAmount}-${(l.splitWeights || []).join()}-${rev}`}
                                        line={l} mode={mode} busy={busy}
                                        onSave={(patch) => {
                                          setPendingCustom(null);
                                          patchLine(l.id, { splitMethod: "custom", ...patch });
                                        }} />
                                    </>
                                  );
                                })()}
                              </>
                            )}
                            {s ? (
                              <>
                                <table className="bb-months">
                                  <thead><tr><th className="bb-months__lbl" />{MONTHS.map((m) => <th key={m} className="num">{m}</th>)}</tr></thead>
                                  <tbody>
                                    <tr>
                                      <th scope="row" className="bb-months__lbl">Budget {targetYear}</th>
                                      {s.months.map((v, i) => <td key={i} className={`num ${neg(v) || ""}`}>{fmt(v)}</td>)}
                                    </tr>
                                    {s.priorActual && (
                                      <tr className="bb-months__ref">
                                        <th scope="row" className="bb-months__lbl">{s.estimate ? "Actual + estimate" : "Actual"} {split.priorYear.year}</th>
                                        {/* After the cut, the LE's own figures — what its full-year figure holds beyond the actuals. */}
                                        {s.priorActual.map((v, i) => {
                                          const est = v == null ? s.estimate?.months[i] : null;
                                          return est != null
                                            ? <td key={i} className={`num bb-months__est ${neg(est) || ""}`} title="From the estimate">{fmt(est)}</td>
                                            : <td key={i} className={`num ${neg(v) || ""}`}>{fmt(v)}</td>;
                                        })}
                                      </tr>
                                    )}
                                  </tbody>
                                </table>
                                <span className="bb-muted">
                                  {l.policy === "itemised" ? "By its items"
                                    : s.splitApplied.startsWith("lump")
                                    ? `An annual payment, all in ${MONTHS[Number(s.splitApplied.split(":")[1]) - 1]}`
                                    : { auto: "Spread like last year's months", even: "Spread evenly", month: "All in one month", custom: "By your monthly split", stored: "As published" }[s.splitApplied] || s.splitApplied}
                                  {s.splitSource !== "stored" && (
                                    <> · {s.splitApplied === "custom" ? "accounts" : "pattern"} from {s.splitSource === "actuals" ? `actuals ${split.window?.from} – ${split.window?.to}` : s.splitSource === "budget" ? `the ${shown.build.le.year} budget` : s.splitApplied === "custom" ? "nothing (no account)" : "nothing (even months)"}</>
                                  )}
                                  {" "}· {s.accounts.length} account(s)
                                  {s.priorActual && <> · actual {split.priorYear.year} through {split.priorYear.through}</>}
                                  {s.estimate && s.priorActual && <>, then the estimate (in italics)</>}
                                  {s.estimate?.folded && <> · includes the estimate&apos;s typed USD months ({fmt(s.estimate.folded.typedUsd)} USD = {fmt(s.estimate.folded.amount)} {l.currency})</>}
                                </span>
                              </>
                            ) : split ? (
                              <span className="bb-muted">No month split yet: {split.blockers.join(" ")}</span>
                            ) : (
                              <span className="bb-muted">Loading the month split…</span>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
              <tfoot>
                {Object.entries(shown.totals).map(([cur, total]) => (
                  <tr key={cur}>
                    <td colSpan={6}>Total {cur}</td>
                    <td className={`num bb-strong ${neg(total) || ""}`}>{fmt(total)}</td>
                    <td colSpan={4} />
                  </tr>
                ))}
                <tr>
                  <td colSpan={7}>Total in USD, at the rates above</td>
                  <td className={`num bb-strong ${neg(shown.usdTotal) || ""}`}>{fmt(shown.usdTotal)}</td>
                  <td colSpan={3} />
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}

      <Modal
        open={dialog != null}
        onClose={busy ? undefined : () => setDialog(null)}
        dismissable={!busy}
        size="wide"
        title={
          dialog?.kind === "publish" ? (isDraft ? `Publish ${targetYear} v${shown?.build.buildNo}?` : `Publish ${targetYear} v${shown?.build.buildNo} again?`)
            : dialog?.kind === "unpublish" ? `Un-publish ${targetYear} v${shown?.build.buildNo}?`
            : `Delete ${targetYear} v${shown?.build.buildNo}?`
        }
        footer={dialog && (
          <>
            <button type="button" className="btn btn--outline" onClick={() => setDialog(null)} disabled={busy}>Cancel</button>
            <button type="button" className="btn btn--primary" onClick={confirmDialog}
              disabled={busy || (dialog.kind === "publish" && dialog.preview?.blockers.length > 0)}>
              {busy ? "Working…" : dialog.kind === "publish" ? (isDraft ? "Publish" : "Publish again") : dialog.kind === "unpublish" ? "Un-publish" : "Delete"}
            </button>
          </>
        )}
      >
        {dialog && error && <p className="bb-error" role="alert">{error}</p>}
        {dialog?.kind === "publish" && dialog.preview && (
          <div className="bb-dialog">
            {dialog.preview.blockers.length > 0 && (
              <ul className="bb-blockers">
                {dialog.preview.blockers.map((b) => <li key={b}>⚠ {b}</li>)}
              </ul>
            )}
            <p>
              This <strong>replaces the whole {targetYear} budget</strong>: {fmt(dialog.preview.current.count)} row(s) now
              (USD {fmt(dialog.preview.current.usd)}) are removed and {fmt(dialog.preview.willWrite.count)} written
              (USD {fmt(dialog.preview.willWrite.usd)}). The {targetYear} budget exchange rates are set to the rates
              above. Un-publish puts everything back while nobody has edited the year.
            </p>
            {dialog.preview.offForecast?.count > 0 && (
              <p className="bb-flag">
                ⚠ USD {fmt(dialog.preview.offForecast.usd)} on {dialog.preview.offForecast.count} line(s) is published
                but on no forecast line, so the forecast will not see it: {dialog.preview.offForecast.categories.join(", ")}.
              </p>
            )}
            {dialog.preview.current.rows.length > 0 && (
              <table className="bb-table bb-table--compact">
                <thead><tr><th>Removed</th><th>Cur</th><th className="num">Rows</th><th className="num">Amount</th></tr></thead>
                <tbody>
                  {dialog.preview.current.rows.map((r) => (
                    <tr key={`${r.category}|${r.currency}`}>
                      <td>{r.category}</td><td>{r.currency}</td><td className="num">{r.count}</td>
                      <td className={`num ${neg(r.amount) || ""}`}>{fmt(r.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {readersNote(dialog.preview.readers) && <p className="bb-flag">⚠ {readersNote(dialog.preview.readers)}</p>}
          </div>
        )}
        {dialog?.kind === "unpublish" && (
          <p className="bb-dialog">
            The {targetYear} budget goes back to exactly what was there before this build was published, and
            the build that was live before it (if any) is live again. If the year was edited since, this is
            refused rather than losing those edits.
          </p>
        )}
        {dialog?.kind === "delete" && (
          <p className="bb-dialog">
            {targetYear} v{shown?.build.buildNo}{shown?.build.note ? ` (${shown.build.note})` : ""} and its lines are
            permanently deleted; this cannot be undone. A draft started from it keeps its own settings, and the
            live budget is not affected.
          </p>
        )}
      </Modal>
      {comparingForecast && shown && (
        <CompareForecastModal buildId={shown.build.id} buildLabel={buildLabel({ target_year: shown.build.targetYear,
          build_no: shown.build.buildNo, status: shown.build.status, note: shown.build.note })}
          onClose={() => setComparingForecast(false)} />
      )}
      {cashFlowOpen && shown && (
        <CashFlowModal buildId={shown.build.id} buildLabel={buildLabel({ target_year: shown.build.targetYear,
          build_no: shown.build.buildNo, status: shown.build.status, note: shown.build.note })}
          onClose={() => setCashFlowOpen(false)} />
      )}
      {itemsFor != null && shown && linesById.get(itemsFor) && (
        <ItemsModal key={`${itemsFor}-${rev}`} line={linesById.get(itemsFor)}
          categoryLines={shown.lines.filter((x) => x.categoryId === linesById.get(itemsFor).categoryId)}
          rates={shown.rates} reference={split?.reference} leYear={shown.build.le.year} targetYear={targetYear}
          readOnly={!isDraft} busy={busy} error={itemsError}
          onSave={(items) => saveItems(itemsFor, items)} onClose={() => setItemsFor(null)} />
      )}
      <ConfirmModal
        state={confirmLeave && {
          title: `Stop itemising ${confirmLeave.line.category} (${confirmLeave.line.currency})?`,
          message: `Its ${confirmLeave.line.items?.length ?? 0} item(s) are deleted.` +
            (confirmLeave.policy === "fixed" ? " The Fixed amount starts at the itemised total." : ""),
          confirmLabel: "Delete the items", danger: true,
        }}
        busy={busy}
        onCancel={() => setConfirmLeave(null)}
        onConfirm={() => { const { line, policy } = confirmLeave; setConfirmLeave(null); patchLine(line.id, { policy }); }} />
    </main>
  );
}

export default BudgetBuilder;
