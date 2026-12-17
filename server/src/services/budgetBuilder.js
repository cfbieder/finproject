'use strict';
/**
 * The budget builder — CR098.
 *
 * Next year's budget, built from the current year's latest finalised Latest Estimate (CR083):
 *
 *   1. one LINE per (category, currency) of the LE, starting from its full-year figure;
 *   2. a per-category POLICY — Recurring (× (1 + inflation)), One-off (0) or Fixed (typed) —
 *      remembered in `budget_category_policy` at publish, so next year's build starts from it;
 *   3. inflation and FX from a forecast scenario, resolved for the target year by the engine's own
 *      `rateAtYear`, so a carried-forward rate is the engine's and the grid can say where it came from;
 *   3b. a line may be ROLLED into another currency line of its category (USD, or e.g. PLN into EUR):
 *      it contributes 0 and its estimate, at the build's rates, joins the target line's base
 *      (remembered at publish, like the policy);
 *   4. an ACCOUNT and MONTH split from the last twelve actual months (the LE's `actual_through`
 *      is the window's end — the LE's own declaration of what is actual);
 *   5. PUBLISH replaces every budget row of the target year in one transaction, snapshots what it
 *      replaced (and the year's budget FX rates) for UN-PUBLISH, and stores the cells it wrote for an
 *      exact RESTORE.
 *
 * Owner decisions (2026-10-15/16) and the two review passes are in docs/cr/cr-098-budget-builder.md.
 */

const crypto = require('crypto');
const db = require('../v2/db');
const assumpRepo = require('../v2/repositories/forecastAssumptions');
const accountsRepo = require('../v2/repositories/accounts');
const { SCOPE_SQL } = require('../v2/repositories/budgetLe');
const { rateAtYear } = require('./forecast/fcbuilder-setup');

const CURRENCIES = new Set(['USD', 'PLN', 'EUR']); // the engine's FX knows PLN and EUR only
const POLICIES = new Set(['recurring', 'one_off', 'fixed']); // 'itemised' arrives only through setLineItems
const ITEM_MAX = 100;                // rows on one itemised line (CR100)
const SPLITS = new Set(['auto', 'even', 'month', 'custom']);
const LUMP_SHARE = 0.8;              // one month holding ≥ 80% of |spend| is an annual payment
const LOCK_NS = 1178489698;          // advisory-lock namespace for publish / un-publish

const err = (status, message) => Object.assign(new Error(message), { status });
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const num = (v) => (v == null ? null : Number(v));
const sign = (n) => (n > 0 ? 1 : n < 0 ? -1 : 0);

// ---------------------------------------------------------------------------
// Rates — the engine's own resolution, plus where each rate came from
// ---------------------------------------------------------------------------

/** The entry year `rateAtYear` lands on: the last entry at or before `year`, else the first. */
function sourceYear(entries, year) {
  if (!entries.length) return null;
  let src = entries[0].Year;
  for (const e of entries) {
    if (Number(e.Year) <= Number(year)) src = e.Year;
    else break;
  }
  return Number(src);
}

/**
 * A scenario renamed, deleted or emptied leaves rates null rather than throwing: a draft stays
 * openable and editable, and only a figure that needs the missing rate goes null.
 */
async function scenarioRates(scenarioName, targetYear) {
  const doc = await assumpRepo.getDoc();
  const list = (key) => {
    const raw = doc[key];
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw || [];
    return Array.isArray(arr) ? arr.filter((e) => e && e.Scenario === scenarioName) : [];
  };
  // A null Rate would read as 0%, so it is filtered before Number(), not after.
  const inflation = list('inflation').filter((e) => e.Rate != null)
    .map((e) => ({ Year: Number(e.Year), Rate: Number(e.Rate) }))
    .filter((e) => Number.isFinite(e.Rate))
    .sort((a, b) => a.Year - b.Year);
  const fx = list('FX').sort((a, b) => Number(a.Year) - Number(b.Year));
  const fxSeries = (cur) => fx.map((e) => ({
    Year: Number(e.Year), Rate: Number(e.Rates?.[cur] ?? e.Rates?.[`USD${cur}`]),
  })).filter((e) => Number.isFinite(e.Rate) && e.Rate > 0);

  const out = {
    inflation: inflation.length
      ? { rate: rateAtYear(inflation, targetYear), fromYear: sourceYear(inflation, targetYear) }
      : null,
    fx: { USD: { rate: 1, fromYear: null } },
  };
  for (const cur of ['PLN', 'EUR']) {
    const s = fxSeries(cur);
    out.fx[cur] = s.length ? { rate: rateAtYear(s, targetYear), fromYear: sourceYear(s, targetYear) } : null;
  }
  return out;
}

/**
 * An itemised line's twelve months in its own currency: every item converted at the build's rates
 * (local per USD), summed per month, rounded per month. A same-currency item needs no rate. Null when
 * an item's currency has no rate — unknown, never 0. Derived on every read, never stored (CR100 §4.2).
 */
function itemMonths(items, currency, fx) {
  const cur = String(currency).trim();
  const months = Array(12).fill(0);
  for (const it of items) {
    const from = String(it.currency).trim();
    let factor = 1;
    if (from !== cur) {
      const to = fx?.[cur]?.rate;
      const fr = fx?.[from]?.rate;
      if (!to || !fr) return null;
      factor = to / fr;
    }
    it.months.forEach((v, m) => { months[m] += Number(v) * factor; });
  }
  return months.map(round2);
}

/** The item currencies a line's rates cannot convert — what the missing-rate message names. */
function unconvertible(items, currency, fx) {
  const cur = String(currency).trim();
  return [...new Set(items.map((it) => String(it.currency).trim()))]
    .filter((c) => c !== cur && !(fx?.[c]?.rate && fx?.[cur]?.rate));
}

/**
 * Null for a Recurring line with no override and no inflation rate — unknown, never 0. An Itemised
 * line's figure is the sum of its converted months (`months`, from `itemMonths`); null if unconvertible.
 */
function annualFor(line, rates, months = null) {
  if (line.policy === 'one_off') return 0;
  if (line.policy === 'itemised') return months == null ? null : round2(months.reduce((a, b) => a + b, 0));
  if (line.policy === 'fixed') return round2(line.fixed_amount ?? 0);
  const pct = line.inflation_pct != null ? Number(line.inflation_pct) : rates.inflation?.rate;
  if (pct == null) return null;
  return round2(Number(line.le_fy) * (1 + pct / 100));
}

/**
 * The rates a build displays. A draft reads its scenario; a stored build reads what it was published
 * at, so a later rename, delete or rate change cannot move or break it. One published before
 * migration 085 has no stored rates: its FX comes from its cells, inflation and provenance unknown.
 */
async function ratesFor(client, build) {
  if (build.status === 'draft') return scenarioRates(build.scenario_name, build.target_year);
  if (build.published_rates) return build.published_rates;
  const fx = { USD: { rate: 1, fromYear: null }, PLN: null, EUR: null };
  const rows = (await client.query(
    'SELECT DISTINCT ON (currency) currency, fx_rate FROM budget_build_cells WHERE build_id = $1 ORDER BY currency, id',
    [build.id]
  )).rows;
  for (const r of rows) fx[r.currency.trim()] = { rate: Number(r.fx_rate), fromYear: null };
  return { inflation: null, fx };
}

/**
 * The LE editor stores every typed month in USD (`budgetLe.setManual`), so a category paid in PLN
 * with typed Nov/Dec figures would otherwise become two builder lines: PLN (actual months) and USD
 * (the typed months alone). Fold each category's typed USD into its MAIN currency — the one carrying
 * the most USD value among its other LE rows — at the scenario's LE-year rate (owner decisions
 * 2026-11-18). Only a category with no USD of its own folds: where a USD line exists anyway (Car -
 * Insurance: USD actuals beside PLN), the typed USD may well be a USD cost and stays on it. A category
 * with nothing but typed months is left as it is.
 *
 * `rows`: { category_id, currency, typed, amount, base }, `typed` = a manual USD row.
 * Returns the per-(category, currency) LE figure and one record per fold.
 */
function foldTypedUsd(rows, fx) {
  const byCat = new Map();
  for (const r of rows) {
    if (!byCat.has(r.category_id)) byCat.set(r.category_id, []);
    byCat.get(r.category_id).push(r);
  }
  const lines = [];
  const folds = [];
  const unfolded = [];
  for (const [categoryId, rs] of byCat) {
    const typed = rs.filter((r) => r.typed);
    const typedUsd = round2(typed.reduce((s, r) => s + Number(r.amount), 0));
    const weight = new Map();
    for (const r of rs) {
      if (r.typed) continue;
      weight.set(r.currency, (weight.get(r.currency) || 0) + Math.abs(Number(r.base)));
    }
    let main = null;
    for (const [cur, w] of weight) if (main == null || w > weight.get(main)) main = cur;
    const fold = typed.length > 0 && main != null && !weight.has('USD');
    const rate = fold ? fx?.[main]?.rate : null;
    // A typed zero moves nothing, so it is folded quietly (no notice).
    if (fold && !rate && typedUsd) unfolded.push({ category_id: categoryId, currency: main, typedUsd });
    const sums = new Map();
    for (const r of rs) {
      const moved = fold && rate && r.typed;
      const into = moved ? main : r.currency;
      sums.set(into, (sums.get(into) || 0) + Number(r.amount) * (moved ? rate : 1));
    }
    if (fold && rate && typedUsd) folds.push({ category_id: categoryId, currency: main, typedUsd, rate, amount: round2(typedUsd * rate) });
    for (const [currency, s] of sums) lines.push({ category_id: categoryId, currency, le_fy: round2(s) });
  }
  return { lines, folds, unfolded };
}

// ---------------------------------------------------------------------------
// Builds — create, read, edit
// ---------------------------------------------------------------------------

async function getBuildRow(client, id, { lock = false } = {}) {
  const { rows } = await client.query(
    `SELECT b.*, le.name AS le_name, le.budget_year AS le_year, le.actual_through,
            le.excluded_category_ids
       FROM budget_builds b JOIN budget_le le ON le.id = b.source_le_id
      WHERE b.id = $1 ${lock ? 'FOR UPDATE OF b' : ''}`, [id]
  );
  if (!rows[0]) throw err(404, 'Build not found');
  return rows[0];
}

/** What the picker offers: finalised LEs (newest first), base scenarios, and every build. */
async function listSources() {
  const les = (await db.query(
    `SELECT id, name, budget_year, actual_through, finalized_at FROM budget_le
      WHERE status = 'final' ORDER BY budget_year DESC, actual_through DESC, id DESC`
  )).rows;
  const scenarios = (await db.query(
    `SELECT name FROM forecast_scenarios
      WHERE parent_scenario_id IS NULL AND NOT is_scratch ORDER BY name`
  )).rows.map((r) => r.name);
  const builds = (await db.query(
    `SELECT b.id, b.target_year, b.build_no, b.status, b.note, b.scenario_name, b.published_at,
            b.parent_build_id, b.created_at, b.source_le_id, le.name AS le_name
       FROM budget_builds b JOIN budget_le le ON le.id = b.source_le_id
      ORDER BY b.target_year DESC, b.build_no DESC`
  )).rows;
  // Start from prefills a same-year build's scenario only while that scenario can still price it.
  for (const b of builds) {
    b.has_rates = (await scenarioRates(b.scenario_name, b.target_year)).inflation != null;
  }
  return { les, scenarios, builds };
}

/**
 * Create a draft. From scratch, each line takes the category's remembered policy; "Start from"
 * (`parentBuildId`) copies an earlier build's per-line choices instead. A copied line the new LE
 * lacks is kept if Fixed and reported as dropped otherwise — never silently.
 */
async function createBuild({ targetYear, sourceLeId, scenarioName, parentBuildId = null, note = null }) {
  return db.transaction(async (client) => {
    const le = (await client.query('SELECT * FROM budget_le WHERE id = $1', [sourceLeId])).rows[0];
    if (!le) throw err(404, 'Latest Estimate not found');
    if (le.status !== 'final') {
      throw err(400, `${le.name} is ${le.status === 'superseded' ? 'superseded by a newer finalised version' : 'a draft'} — only a finalised LE can seed a budget`);
    }
    const year = Number(targetYear || le.budget_year + 1);
    if (year !== le.budget_year + 1) throw err(400, `${le.name} is for ${le.budget_year}; it seeds ${le.budget_year + 1}, not ${year}`);
    const scen = (await client.query(
      'SELECT name FROM forecast_scenarios WHERE name = $1 AND parent_scenario_id IS NULL', [scenarioName]
    )).rows[0];
    if (!scen) throw err(400, `Base scenario '${scenarioName}' not found`);

    let parentLines = new Map();
    const parentItems = new Map(); // parent line id → its items
    let parentYear = null;
    if (parentBuildId) {
      const parent = (await client.query('SELECT target_year FROM budget_builds WHERE id = $1', [parentBuildId])).rows[0];
      if (!parent) throw err(404, 'Build to start from not found');
      parentYear = Number(parent.target_year);
      for (const r of (await client.query('SELECT * FROM budget_build_lines WHERE build_id = $1', [parentBuildId])).rows) {
        parentLines.set(`${r.category_id}|${r.currency}`, r);
      }
      for (const it of (await client.query(
        `SELECT i.* FROM budget_build_line_items i JOIN budget_build_lines l ON l.id = i.line_id
          WHERE l.build_id = $1 ORDER BY i.line_id, i.position`, [parentBuildId]
      )).rows) {
        if (!parentItems.has(it.line_id)) parentItems.set(it.line_id, []);
        parentItems.get(it.line_id).push(it);
      }
    }

    const leRows = (await client.query(
      `SELECT category_id, TRIM(currency) AS currency, (source = 'manual' AND TRIM(currency) = 'USD') AS typed,
              SUM(amount) AS amount, SUM(base_amount) AS base
         FROM budget_le_lines
        WHERE le_id = $1 AND NOT (category_id = ANY($2::int[]))
        GROUP BY 1, 2, 3`, [le.id, le.excluded_category_ids || []]
    )).rows;
    const bad = leRows.filter((l) => !CURRENCIES.has(l.currency));
    if (bad.length) {
      throw err(400, `The forecast has no FX rate for ${[...new Set(bad.map((l) => l.currency))].join(', ')} — refusing to value it 1:1`);
    }
    // Typed months are a USD figure for the LE's own year, so they convert at that year's rate.
    const leYearFx = (await scenarioRates(scenarioName, le.budget_year)).fx;
    const { lines: leLines, folds, unfolded } = foldTypedUsd(leRows, leYearFx);

    const buildNo = Number((await client.query(
      'SELECT COALESCE(MAX(build_no), 0) + 1 AS n FROM budget_builds WHERE target_year = $1', [year]
    )).rows[0].n);
    const build = (await client.query(
      `INSERT INTO budget_builds (target_year, build_no, source_le_id, scenario_name, parent_build_id, note)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [year, buildNo, le.id, scenarioName, parentBuildId, note]
    )).rows[0];
    // CR104: the cash plan (opening overrides, what-if transfers) belongs to one year — copied only
    // from a parent build of the same year.
    if (parentBuildId && parentYear === year) {
      await client.query(
        `INSERT INTO budget_build_cash_plan
           (build_id, kind, currency, block, month, to_currency, to_block, amount, rate, to_amount, note)
         SELECT $1, kind, currency, block, month, to_currency, to_block, amount, rate, to_amount, note
           FROM budget_build_cash_plan WHERE build_id = $2 ORDER BY id`, [build.id, parentBuildId]
      );
      await client.query(
        `INSERT INTO budget_build_cash_moves (build_id, category_id, account_id, currency, month, to_block)
         SELECT $1, category_id, account_id, currency, month, to_block
           FROM budget_build_cash_moves WHERE build_id = $2 ORDER BY id`, [build.id, parentBuildId]
      );
    }

    const policies = new Map((await client.query('SELECT * FROM budget_category_policy')).rows
      .map((p) => [p.category_id, p]));
    // A category remembered as Itemised: its rows, and the currency line they belong to (CR100 §4.4).
    // Used for a category the parent build (if any) has no line for — with a parent, the parent decides.
    const remembered = new Map(); // category_id → { currency, items }
    for (const p of policies.values()) {
      if (p.policy !== 'itemised' || p.items_line_id == null) continue;
      const src = (await client.query('SELECT currency FROM budget_build_lines WHERE id = $1', [p.items_line_id])).rows[0];
      const items = (await client.query(
        'SELECT * FROM budget_build_line_items WHERE line_id = $1 ORDER BY position', [p.items_line_id]
      )).rows;
      if (src && items.length) remembered.set(p.category_id, { currency: src.currency.trim(), items });
    }
    const parentCats = new Set([...parentLines.values()].map((l) => l.category_id));
    const parentItemisedCats = new Set([...parentLines.values()].filter((l) => l.policy === 'itemised').map((l) => l.category_id));
    // Memory carries amounts now, so it is not replayed onto a category this LE excludes or that has
    // become a parent since (a parent cannot publish) — those are named, not silently re-created.
    const excluded = new Set((le.excluded_category_ids || []).map(Number));
    const nowParent = new Set((await client.query(
      'SELECT DISTINCT parent_id FROM accounts WHERE parent_id = ANY($1::int[])', [[...remembered.keys()]]
    )).rows.map((r) => r.parent_id));
    const notices = [];
    const catName = async (id) => (await client.query('SELECT name FROM accounts WHERE id = $1', [id])).rows[0]?.name;
    for (const f of folds) {
      notices.push(`${await catName(f.category_id)}: the estimate's typed USD months (${f.typedUsd.toFixed(2)}) ` +
        `were folded into its ${f.currency} line at ${f.rate} (${f.amount.toFixed(2)} ${f.currency})`);
    }
    for (const u of unfolded) {
      notices.push(`${await catName(u.category_id)}: its typed USD months stay a separate USD line — ` +
        `scenario '${scenarioName}' has no ${u.currency} rate for ${le.budget_year}`);
    }
    for (const cat of [...remembered.keys()]) {
      if (parentCats.has(cat) || !(excluded.has(cat) || nowParent.has(cat))) continue;
      remembered.delete(cat);
      const name = (await client.query('SELECT name FROM accounts WHERE id = $1', [cat])).rows[0]?.name;
      notices.push(`${name} was itemised, but ${excluded.has(cat) ? 'this estimate excludes it' : 'it is now a parent category'} — its items were not carried`);
    }
    const useMemory = (cat) => remembered.has(cat) && !parentCats.has(cat);
    const insertLine = async (l) => (await client.query(
      `INSERT INTO budget_build_lines
         (build_id, category_id, currency, le_fy, policy, fixed_amount, inflation_pct, split_method, split_month, split_weights, done, rolled_into)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::numeric[], $11, $12) RETURNING id`,
      [build.id, l.category_id, l.currency, l.le_fy, l.policy, l.fixed_amount, l.inflation_pct, l.split_method, l.split_month, l.split_weights, l.done ?? false,
       l.rolled_into && l.rolled_into.trim() !== String(l.currency).trim() ? l.rolled_into.trim() : null]
    )).rows[0].id;
    const copyItems = async (lineId, items) => {
      for (const [i, it] of items.entries()) {
        await client.query(
          `INSERT INTO budget_build_line_items (line_id, position, description, currency, months)
           VALUES ($1, $2, $3, $4, $5::numeric[])`, [lineId, i, it.description, it.currency, it.months]
        );
      }
    };
    // No line is ever Itemised without rows (CR100 §4.4). A category meant to be itemised (by its
    // parent line or by memory) that ends with no itemised line is named once in `notices`.
    const meant = new Set();
    const itemisedCats = new Set();
    const oneOff = { policy: 'one_off', fixed_amount: null, inflation_pct: null, split_method: 'auto', split_month: null, split_weights: null };
    const itemisedLine = async (l, items) => {
      const lineId = await insertLine({ ...l, policy: 'itemised', fixed_amount: null, inflation_pct: null,
        split_method: 'auto', split_month: null, split_weights: null });
      await copyItems(lineId, items);
      itemisedCats.add(l.category_id);
    };

    const dropped = [];
    const seen = new Set();
    for (const l of leLines) {
      const key = `${l.category_id}|${l.currency}`;
      seen.add(key);
      const from = parentLines.get(key);
      const pol = policies.get(l.category_id);
      const base = { category_id: l.category_id, currency: l.currency, le_fy: round2(l.le_fy), done: from?.done ?? false };
      if (from?.policy === 'itemised') {
        meant.add(l.category_id);
        if (parentItems.get(from.id)?.length) await itemisedLine(base, parentItems.get(from.id));
        else await insertLine({ ...base, ...oneOff });
        continue;
      }
      if (!from && parentItemisedCats.has(l.category_id)) {
        // A new currency line of a category the parent itemises: a sibling, so One-off (D2).
        await insertLine({ ...base, ...oneOff });
        continue;
      }
      if (!from && pol?.policy === 'itemised' && !parentCats.has(l.category_id)) {
        meant.add(l.category_id);
        const mem = useMemory(l.category_id) ? remembered.get(l.category_id) : null;
        if (mem && mem.currency === l.currency.trim()) {
          await itemisedLine(base, mem.items);
          mem.used = true;
        } else {
          await insertLine({ ...base, ...oneOff });
        }
        continue;
      }
      // A remembered 'itemised' on a category the parent decided otherwise is not applied: Recurring.
      const polPolicy = pol?.policy === 'itemised' ? 'recurring' : pol?.policy;
      const cur = String(l.currency).trim();
      await insertLine({
        category_id: l.category_id, currency: l.currency, le_fy: round2(l.le_fy),
        policy: from?.policy ?? polPolicy ?? 'recurring',
        // A Fixed line with nothing typed yet starts at its LE figure, so a flip to Fixed is an edit,
        // not a zero that silently drops the line.
        fixed_amount: from ? from.fixed_amount : (pol?.policy === 'fixed' ? round2(l.le_fy) : null),
        inflation_pct: from ? from.inflation_pct : (pol?.inflation_override_pct ?? null),
        split_method: from?.split_method ?? pol?.split_override ?? 'auto',
        split_month: from ? from.split_month : (pol?.split_month ?? null),
        split_weights: from ? from.split_weights : (pol?.split_weights ?? null),
        done: from?.done ?? false,
        // Rolled: the parent build decides; without one, what the category last published.
        rolled_into: from ? from.rolled_into : (pol?.roll_into?.[cur] ?? null),
      });
    }
    for (const [key, from] of parentLines) {
      if (seen.has(key)) continue;
      if (from.policy === 'fixed') {
        await insertLine({ ...from, le_fy: 0 });
      } else if (from.policy === 'itemised' && parentItems.get(from.id)?.length) {
        // Kept like a Fixed line: its siblings are One-off, so dropping it would zero the category.
        meant.add(from.category_id);
        await itemisedLine({ category_id: from.category_id, currency: from.currency, le_fy: 0, done: from.done }, parentItems.get(from.id));
      } else {
        if (from.policy === 'itemised') meant.add(from.category_id);
        dropped.push({ category_id: from.category_id, currency: from.currency, policy: from.policy });
      }
    }
    // A remembered itemised currency the new LE lacks is still created, at le_fy 0 (§4.4).
    for (const [categoryId, mem] of remembered) {
      if (mem.used || !useMemory(categoryId) || seen.has(`${categoryId}|${mem.currency}`)) continue;
      meant.add(categoryId);
      await itemisedLine({ category_id: categoryId, currency: mem.currency, le_fy: 0, done: false }, mem.items);
    }
    // A rolled line needs a line to roll into: one is created at estimate 0, Recurring.
    const { rows: noTarget } = await client.query(
      `SELECT DISTINCT ON (r.category_id, r.rolled_into) r.category_id, r.currency, r.rolled_into, r.policy, r.inflation_pct
         FROM budget_build_lines r
        WHERE r.build_id = $1 AND r.rolled_into IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM budget_build_lines u
                           WHERE u.build_id = r.build_id AND u.category_id = r.category_id AND u.currency = r.rolled_into)
        ORDER BY r.category_id, r.rolled_into, r.id`, [build.id]
    );
    for (const r of noTarget) {
      const to = r.rolled_into.trim();
      await insertLine({ category_id: r.category_id, currency: to, le_fy: 0, policy: 'recurring', fixed_amount: null,
        inflation_pct: r.policy === 'recurring' ? r.inflation_pct : null, split_method: 'auto', split_month: null, split_weights: null });
      notices.push(`${await catName(r.category_id)}: a ${to} line was added for its ${r.currency.trim()} line to roll into`);
    }
    const lost = [...meant].filter((c) => !itemisedCats.has(c));
    if (lost.length) {
      const names = (await client.query('SELECT name FROM accounts WHERE id = ANY($1::int[]) ORDER BY name', [lost])).rows;
      for (const n of names) notices.push(`${n.name} was itemised but its rows were not found — it starts as One-off`);
    }
    return { build, dropped, notices };
  });
}

async function deleteDraft(id) {
  const res = await db.query(`DELETE FROM budget_builds WHERE id = $1 AND status = 'draft' RETURNING id`, [id]);
  if (!res.rowCount) throw err(409, 'Only a draft can be deleted');
}

async function setNote(id, note) {
  await db.query('UPDATE budget_builds SET note = $2, updated_at = NOW() WHERE id = $1', [id, note || null]);
}

/**
 * Twelve month weights (the "monthly" split), read as proportions: blank is 0, none negative —
 * percentages totalling 100, or a Fixed line's month amounts (v3.84.0). Stored to two decimals, so a
 * finer one is refused: rounding it would quietly move money between months.
 */
function checkWeights(raw) {
  if (!Array.isArray(raw) || raw.length !== 12) throw err(400, 'Month weights need all twelve months');
  const weights = raw.map((v) => (v === null || v === '' ? 0 : Number(v)));
  if (weights.some((w) => !Number.isFinite(w) || w < 0)) throw err(400, 'A month weight must be a number, zero or more');
  if (weights.some((w) => Math.abs(w - round2(w)) > 1e-9)) throw err(400, 'A month weight can have at most two decimals');
  if (!weights.some((w) => w > 0)) throw err(400, 'Give at least one month a weight above zero');
  // Weights are proportions — allocate() divides by their sum — so percentages that total 100 and
  // typed month amounts (a Fixed line entered month by month) are stored the same way.
  return weights;
}

/**
 * The owner's done mark on a line — planning information only, on any build. It changes no figure,
 * so it is outside the publish token and does not touch the build's `updated_at`.
 */
async function setLineDone(buildId, lineId, done) {
  if (typeof done !== 'boolean') throw err(400, 'done must be true or false');
  const res = await db.query(
    'UPDATE budget_build_lines SET done = $3 WHERE id = $1 AND build_id = $2', [lineId, buildId, done]
  );
  if (!res.rowCount) throw err(404, 'Line not found');
}

/**
 * Edit one line of a draft. Nothing here reaches `budget_category_policy`: a draft may be an
 * experiment, so what next year's build starts from is written only at publish (`rememberPolicies`).
 */
async function updateLine(buildId, lineId, patch) {
  return db.transaction(async (client) => {
    const build = await getBuildRow(client, buildId, { lock: true });
    if (build.status !== 'draft') throw err(409, 'Only a draft can be edited — start a new build from this one');
    const line = (await client.query(
      'SELECT * FROM budget_build_lines WHERE id = $1 AND build_id = $2', [lineId, buildId]
    )).rows[0];
    if (!line) throw err(404, 'Line not found');

    const next = { ...line };
    if (patch.policy === 'itemised') throw err(400, 'A line becomes Itemised by saving its items');
    if (line.policy === 'itemised') {
      const touches = ['fixedAmount', 'inflationPct', 'splitMethod', 'splitMonth', 'splitWeights']
        .some((k) => patch[k] !== undefined);
      if (patch.policy === undefined) {
        if (touches) throw err(400, "An itemised line's figure and months come from its items — edit the items");
      } else if (touches && patch.policy !== 'fixed') {
        throw err(400, 'Change the policy on its own first');
      }
    }
    if (patch.policy !== undefined) {
      if (!POLICIES.has(patch.policy)) throw err(400, `Unknown policy '${patch.policy}'`);
      next.policy = patch.policy;
      if (line.policy === 'itemised') {
        // Leaving Itemised deletes the rows (no inert state kept); to Fixed starts at the itemised
        // annual, so the figure does not jump. Unconvertible → the estimate, as any new Fixed line.
        const items = (await client.query(
          'SELECT * FROM budget_build_line_items WHERE line_id = $1 ORDER BY position', [lineId]
        )).rows;
        if (patch.policy === 'fixed' && patch.fixedAmount === undefined) {
          const months = itemMonths(items, line.currency, (await ratesFor(client, build)).fx);
          next.fixed_amount = months ? annualFor({ policy: 'itemised' }, null, months) : null;
        }
        await client.query('DELETE FROM budget_build_line_items WHERE line_id = $1', [lineId]);
      }
      if (patch.policy === 'fixed' && next.fixed_amount == null) next.fixed_amount = line.le_fy;
    }
    if (patch.fixedAmount !== undefined) {
      const v = patch.fixedAmount === null || patch.fixedAmount === '' ? null : Number(patch.fixedAmount);
      if (v !== null && !Number.isFinite(v)) throw err(400, 'Fixed amount must be a number');
      next.fixed_amount = v;
    }
    // A Fixed line with no amount would read as 0 and publish as nothing.
    if (next.policy === 'fixed' && next.fixed_amount == null) throw err(400, 'A Fixed line needs an amount — use One-off for zero');
    if (patch.inflationPct !== undefined) {
      const v = patch.inflationPct === null || patch.inflationPct === '' ? null : Number(patch.inflationPct);
      if (v !== null && (!Number.isFinite(v) || v < -100 || v > 1000)) throw err(400, 'Inflation % must be between −100 and 1000');
      next.inflation_pct = v;
    }
    if (patch.splitMethod !== undefined) {
      if (!SPLITS.has(patch.splitMethod)) throw err(400, `Unknown split '${patch.splitMethod}'`);
      next.split_method = patch.splitMethod;
    }
    if (patch.splitMonth !== undefined) next.split_month = patch.splitMonth == null ? null : Number(patch.splitMonth);
    if (next.split_method === 'month' && !(next.split_month >= 1 && next.split_month <= 12)) {
      throw err(400, 'Pick the month the whole line goes in');
    }
    if (next.split_method !== 'month') next.split_month = null;
    if (patch.splitWeights !== undefined) next.split_weights = checkWeights(patch.splitWeights);
    if (next.split_method === 'custom' && !next.split_weights) throw err(400, 'Give at least one month a weight above zero');
    if (next.split_method !== 'custom') next.split_weights = null;
    if (patch.rolledInto !== undefined) {
      if (patch.rolledInto !== null && !ROLL_CURRENCIES.has(patch.rolledInto)) {
        throw err(400, `rolledInto must be null or one of ${[...ROLL_CURRENCIES].join(', ')}`);
      }
      next.rolled_into = patch.rolledInto;
      if (next.rolled_into && next.rolled_into !== line.rolled_into?.trim()) await rollTarget(client, buildId, line, next);
    }

    await client.query(
      `UPDATE budget_build_lines SET policy = $2, fixed_amount = $3, inflation_pct = $4,
              split_method = $5, split_month = $6, split_weights = $7::numeric[], rolled_into = $8 WHERE id = $1`,
      [lineId, next.policy, next.fixed_amount, next.inflation_pct, next.split_method, next.split_month, next.split_weights,
       next.rolled_into?.trim() || null]
    );
    await client.query('UPDATE budget_builds SET updated_at = NOW() WHERE id = $1', [buildId]);
  });
}

/** The currencies a line can roll into — the builder's line currencies (migration 093's CHECK). */
const ROLL_CURRENCIES = new Set(['USD', 'PLN', 'EUR']);

/**
 * Check a line can roll into another currency line of its category, creating that line (estimate 0,
 * Recurring at the rolled line's inflation override) when the category has none. One level only: a
 * line that takes rolls in cannot roll, and a rolled line cannot take them. An itemised line converts
 * its own items, and an itemised target takes no base — add the amount as an item there instead.
 */
async function rollTarget(client, buildId, line, next) {
  const own = String(line.currency).trim();
  const to = next.rolled_into;
  if (to === own) throw err(400, `A ${own} line cannot roll into itself`);
  if (next.policy === 'itemised') throw err(400, 'An itemised line converts its own items — change its policy first');
  const { rows: siblings } = await client.query(
    `SELECT id, TRIM(currency) AS currency, policy, TRIM(rolled_into) AS rolled_into
       FROM budget_build_lines WHERE build_id = $1 AND category_id = $2 AND id <> $3`,
    [buildId, line.category_id, line.id]
  );
  const into = siblings.filter((s) => s.rolled_into === own);
  if (into.length) {
    throw err(400, `The ${into.map((s) => s.currency).join(' and ')} line rolls into this one — unroll it first`);
  }
  const target = siblings.find((s) => s.currency === to);
  if (target?.policy === 'itemised') throw err(400, `The ${to} line is itemised — add this as an item there instead`);
  if (target?.rolled_into) throw err(400, `The ${to} line is itself rolled into ${target.rolled_into} — roll into that instead`);
  if (!target) {
    await client.query(
      `INSERT INTO budget_build_lines (build_id, category_id, currency, le_fy, policy, inflation_pct, split_method)
       VALUES ($1, $2, $3, 0, 'recurring', $4, 'auto')`,
      [buildId, line.category_id, to, next.policy === 'recurring' ? next.inflation_pct : null]
    );
  }
}

/** Parse one month amount: blank is 0; a number or a plain numeric string, at most two decimals. */
function itemAmount(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'string' && !/^\s*-?\d+(\.\d+)?\s*$/.test(v)) throw err(400, `'${v}' is not an amount`);
  if (typeof v !== 'string' && typeof v !== 'number') throw err(400, 'An item amount must be a number');
  const n = Number(v);
  if (!Number.isFinite(n)) throw err(400, 'An item amount must be a number');
  if (Math.abs(n - round2(n)) > 1e-9) throw err(400, 'An item amount can have at most two decimals');
  if (Math.abs(n) >= 1e13) throw err(400, 'An item amount is too large');
  return n;
}

/**
 * Save an Itemised line's rows (CR100 §4.3) — replaces them all. The sign is decided here, once:
 * positives take the line's sign (its estimate's, else expense − / income +), negatives stay
 * negative, and every amount must end up with one sign. The rows are stored signed, so no copy or
 * read re-signs them. The category's other currency lines go One-off (D2), clearing their done mark;
 * a second Itemised line in the category is refused (D6). Returns the lines set to One-off.
 */
async function setLineItems(buildId, lineId, body) {
  const raw = body?.items;
  if (!Array.isArray(raw) || !raw.length) throw err(400, 'Add at least one item — use One-off for nothing');
  if (raw.length > ITEM_MAX) throw err(400, `At most ${ITEM_MAX} items on one line`);
  const items = raw.map((it, i) => {
    const row = `Item ${i + 1}`;
    const description = typeof it?.description === 'string' ? it.description.trim() : '';
    if (!description) throw err(400, `${row} needs a description`);
    if (description.length > 200) throw err(400, `${row}: a description can be at most 200 characters`);
    const currency = typeof it?.currency === 'string' ? it.currency.trim().toUpperCase() : '';
    if (!CURRENCIES.has(currency)) throw err(400, `${row}: currency must be one of ${[...CURRENCIES].join(', ')}`);
    if (!Array.isArray(it?.months) || it.months.length !== 12) throw err(400, `${row} needs all twelve months`);
    let months;
    try {
      months = it.months.map(itemAmount);
    } catch (e) {
      throw err(400, `${row}: ${e.message}`);
    }
    return { description, currency, months };
  });
  if (!items.some((it) => it.months.some((v) => v !== 0))) {
    throw err(400, 'Give at least one item an amount — use One-off for nothing');
  }

  return db.transaction(async (client) => {
    const build = await getBuildRow(client, buildId, { lock: true });
    if (build.status !== 'draft') throw err(409, 'Only a draft can be edited — start a new build from this one');
    const line = (await client.query(
      `SELECT l.*, c.account_type, EXISTS (SELECT 1 FROM accounts ch WHERE ch.parent_id = c.id) AS is_parent
         FROM budget_build_lines l JOIN accounts c ON c.id = l.category_id
        WHERE l.id = $1 AND l.build_id = $2`, [lineId, buildId]
    )).rows[0];
    if (!line) throw err(404, 'Line not found');
    if (line.is_parent) throw err(400, 'This is a parent category — the forecast cannot see it. Put the items on a sub-category.');
    const other = (await client.query(
      `SELECT currency FROM budget_build_lines
        WHERE build_id = $1 AND category_id = $2 AND id <> $3 AND policy = 'itemised'`, [buildId, line.category_id, lineId]
    )).rows[0];
    if (other) throw err(400, `Already itemised on the ${other.currency.trim()} line — switch that line to another policy first`);

    // Positives take the line's sign, negatives stay negative; what must agree is the RESULT
    // (CR100 §4.2). So a re-opened expense line (rows shown negative) takes a new positive row.
    const lineSign = sign(Number(line.le_fy)) || (line.account_type === 'income' ? 1 : -1);
    const signed = items.map((it) => it.months.map((v) => (v > 0 ? round2(v * lineSign) : v)));
    const all = signed.flat();
    if (all.some((v) => v > 0) && all.some((v) => v < 0)) {
      throw err(400, 'Items of both signs — on this line a negative cannot sit beside a positive');
    }
    await client.query('DELETE FROM budget_build_line_items WHERE line_id = $1', [lineId]);
    for (const [i, it] of items.entries()) {
      await client.query(
        `INSERT INTO budget_build_line_items (line_id, position, description, currency, months)
         VALUES ($1, $2, $3, $4, $5::numeric[])`,
        [lineId, i, it.description, it.currency, signed[i]]
      );
    }
    await client.query(
      `UPDATE budget_build_lines SET policy = 'itemised', fixed_amount = NULL, inflation_pct = NULL,
              split_method = 'auto', split_month = NULL, split_weights = NULL, rolled_into = NULL WHERE id = $1`, [lineId]
    );
    const setOneOff = (await client.query(
      `UPDATE budget_build_lines SET policy = 'one_off', done = FALSE, rolled_into = NULL
        WHERE build_id = $1 AND category_id = $2 AND id <> $3 AND (policy <> 'one_off' OR rolled_into IS NOT NULL)
        RETURNING id, currency`, [buildId, line.category_id, lineId]
    )).rows.map((r) => ({ lineId: r.id, currency: r.currency.trim() }));
    await client.query('UPDATE budget_builds SET updated_at = NOW() WHERE id = $1', [buildId]);
    return { setOneOff };
  });
}

/**
 * The grid's rows, in Chart of Accounts order with the hierarchy intact, as every report reads
 * (`getNestedTree`: siblings by `display_order`). A group's subtotal is USD, because its lines mix
 * currencies, and is null if any line under it has no USD figure, so a partial sum never reads as
 * complete. A parent that holds lines of its own (`Car Expense`) lists them under its header. A
 * line on a category the tree lacks (deactivated since the LE) is listed at the end, never dropped.
 */
function groupLines(tree, lines) {
  const byCategory = new Map();
  for (const l of lines) {
    if (!byCategory.has(l.categoryId)) byCategory.set(l.categoryId, []);
    byCategory.get(l.categoryId).push(l);
  }
  const rows = [];
  const sumUsd = (group) => {
    const usds = lines.filter((l) => group.has(l.id)).map((l) => l.annualUsd);
    return usds.some((u) => u == null) ? null : round2(usds.reduce((a, b) => a + b, 0));
  };
  // A line whose budget lives on a sibling line nests one step under it: a rolled line under the
  // currency line it rolls into, and a One-off line under its category's itemised line.
  const pushLines = (categoryId, depth, under) => {
    const cat = byCategory.get(categoryId) || [];
    const itemised = cat.find((l) => l.policy === 'itemised');
    const ownerOf = (l) => (l.rolledInto ? cat.find((s) => s.currency === l.rolledInto && !s.rolledInto)
      : itemised && l.policy === 'one_off' && l !== itemised ? itemised : null);
    const nested = new Map(cat.map((l) => [l.id, ownerOf(l)]).filter(([, o]) => o));
    for (const l of cat.filter((x) => !nested.has(x.id))) {
      rows.push({ kind: 'line', lineId: l.id, depth });
      under.add(l.id);
      for (const c of cat.filter((x) => nested.get(x.id) === l)) {
        rows.push({ kind: 'line', lineId: c.id, depth: depth + 1, under: l.id, nest: c.rolledInto ? 'rolled' : 'items' });
        under.add(c.id);
      }
    }
    byCategory.delete(categoryId);
  };
  const walk = (node, depth) => {
    const under = new Set();
    if (!node.children?.length) {
      pushLines(node.id, depth, under);
      return under;
    }
    const slot = rows.length;
    rows.push(null); // the header prints above its lines, once they are known
    pushLines(node.id, depth + 1, under);
    for (const child of node.children) {
      for (const id of walk(child, depth + 1)) under.add(id);
    }
    if (under.size) rows[slot] = { kind: 'group', categoryId: node.id, name: node.name, depth, usd: sumUsd(under) };
    else rows.splice(slot, 1);
    return under;
  };
  for (const root of tree) walk(root, 0);

  if (byCategory.size) {
    const under = new Set();
    const slot = rows.length;
    rows.push(null);
    for (const categoryId of [...byCategory.keys()]) pushLines(categoryId, 1, under);
    rows[slot] = { kind: 'group', categoryId: null, name: 'Not in the Chart of Accounts', depth: 0, usd: sumUsd(under) };
  }
  return rows;
}

/** The draft or build with every line's annual figure, its deltas and its flags. */
async function getBuild(id, client = db) {
  const build = await getBuildRow(client, id);
  const stored = build.status !== 'draft';
  const rates = await ratesFor(client, build);
  const storedUsd = new Map();
  if (stored) {
    for (const r of (await client.query(
      `SELECT category_id, currency, SUM(base_amount) AS usd FROM budget_build_cells
        WHERE build_id = $1 GROUP BY 1, 2`, [id]
    )).rows) storedUsd.set(`${r.category_id}|${r.currency}`, round2(r.usd));
  }
  const lines = (await client.query(
    `SELECT l.*, c.name AS category_name, c.section, c.account_type,
            p.name AS parent_name,
            EXISTS (SELECT 1 FROM accounts ch WHERE ch.parent_id = c.id) AS is_parent,
            EXISTS (SELECT 1 FROM fc_line_categories flc WHERE flc.category_id IN (
                      WITH RECURSIVE up AS (SELECT c.id AS id, c.parent_id
                                            UNION ALL
                                            SELECT a.id, a.parent_id FROM accounts a JOIN up ON a.id = up.parent_id)
                      SELECT id FROM up)) AS on_forecast_line,
            COALESCE((SELECT SUM(be.amount) FROM budget_entries be
                       WHERE be.budget_year = $2 AND be.category_id = l.category_id
                         AND be.currency = l.currency), 0) AS this_year_budget,
            (e.inactive_from_eff IS NOT NULL AND e.inactive_from_eff <= make_date($3, 1, 1)) AS inactive,
            e.inactive_from_eff AS inactive_from
       FROM budget_build_lines l
       JOIN accounts c ON c.id = l.category_id
       LEFT JOIN account_inactive_effective e ON e.id = l.category_id
       LEFT JOIN accounts p ON p.id = c.parent_id
      WHERE l.build_id = $1
      ORDER BY p.name NULLS FIRST, c.name, l.currency`, [id, build.le_year, build.target_year]
  )).rows;

  // An itemised line's rows, all in one query; its months and annual are derived here, never stored.
  const itemsByLine = new Map();
  for (const it of (await client.query(
    `SELECT i.line_id, i.description, i.currency, i.months FROM budget_build_line_items i
       JOIN budget_build_lines l ON l.id = i.line_id WHERE l.build_id = $1 ORDER BY i.line_id, i.position`, [id]
  )).rows) {
    if (!itemsByLine.has(it.line_id)) itemsByLine.set(it.line_id, []);
    itemsByLine.get(it.line_id).push({ description: it.description, currency: it.currency.trim(), months: it.months.map(Number) });
  }

  // A rolled line's estimate, at the build's rates, joins its target line's base — the same rates its
  // own figure would have been valued at, so rolling a line with the target's policy moves no USD
  // total. Null when a rate is missing: unknown, never 0.
  const rolledIn = new Map(); // `category_id|target currency` → amount in the target currency
  const rolledLe = new Map(); // a rolled line's id → its own estimate in the target currency
  for (const l of lines) {
    if (!l.rolled_into || l.inactive) continue;
    const key = `${l.category_id}|${l.rolled_into.trim()}`;
    const from = rates.fx[l.currency.trim()]?.rate;
    const to = rates.fx[l.rolled_into.trim()]?.rate;
    const prev = rolledIn.has(key) ? rolledIn.get(key) : 0;
    const amount = !from || !to ? null : round2((Number(l.le_fy) / from) * to);
    rolledLe.set(l.id, amount);
    rolledIn.set(key, prev == null || amount == null ? null : round2(prev + amount));
  }

  const tree = await accountsRepo.getNestedTree({ section: 'profit_loss' });
  const totals = {};
  let usdTotal = 0;
  const out = lines.map((l) => {
    const items = l.policy === 'itemised' ? itemsByLine.get(l.id) || [] : null;
    const months = items ? itemMonths(items, l.currency, rates.fx) : null;
    // CR101: a line whose account is inactive from the target year (or earlier) is hidden on the page
    // and, on a draft, reads 0 — so it writes no cells, adds nothing to a total and blocks nothing.
    // A stored build shows what it stored.
    // A rolled line reads 0: its estimate is budgeted on its target line.
    const key = `${l.category_id}|${l.currency.trim()}`;
    const receives = rolledIn.has(key);
    const into = receives ? rolledIn.get(key) : 0; // null: a rolled line's rate is missing
    const base = l.rolled_into ? 0 : into == null ? null : round2(Number(l.le_fy) + into);
    const annual = stored ? round2(l.annual_amount) : l.inactive || l.rolled_into ? 0
      : base == null && l.policy === 'recurring' ? null : annualFor({ ...l, le_fy: base }, rates, months);
    const fx = rates.fx[l.currency];
    let usd = null;
    if (stored) usd = storedUsd.get(`${l.category_id}|${l.currency}`) ?? 0;
    else if (annual === 0) usd = 0;
    else if (annual != null && fx?.rate) usd = round2(annual / fx.rate);
    // A total missing one line is not a smaller total: once null, it stays null.
    if (!(l.currency in totals)) totals[l.currency] = 0;
    totals[l.currency] = annual == null || totals[l.currency] == null ? null : round2(totals[l.currency] + annual);
    usdTotal = usd == null || usdTotal == null ? null : usdTotal + usd;
    return {
      id: l.id, categoryId: l.category_id, category: l.category_name, parent: l.parent_name,
      currency: l.currency, leFy: num(l.le_fy), policy: l.policy, fixedAmount: num(l.fixed_amount),
      inflationPct: num(l.inflation_pct), effectiveInflationPct: l.policy === 'recurring'
        ? (l.inflation_pct != null ? Number(l.inflation_pct) : rates.inflation?.rate ?? null) : null,
      splitMethod: l.split_method, splitMonth: l.split_month, splitWeights: l.split_weights?.map(Number) ?? null,
      rolledInto: l.rolled_into?.trim() ?? null, rolledIn: receives ? into : null, baseLe: base,
      rolledLe: rolledLe.has(l.id) ? rolledLe.get(l.id) : null,
      annual, annualUsd: usd, vsLe: annual == null || base == null ? null : round2(annual - base),
      thisYearBudget: round2(l.this_year_budget),
      vsThisYear: annual == null ? null : round2(annual - Number(l.this_year_budget)),
      isParent: l.is_parent, onForecastLine: l.on_forecast_line, done: l.done,
      accountType: l.account_type, inactive: l.inactive, inactiveFrom: l.inactive_from,
      items, itemMonths: months,
      itemsUnconvertible: items ? unconvertible(items, l.currency, rates.fx) : null,
    };
  });
  return {
    build: {
      id: build.id, targetYear: build.target_year, buildNo: build.build_no, status: build.status,
      note: build.note, scenario: build.scenario_name, le: { id: build.source_le_id, name: build.le_name,
        year: build.le_year, actualThrough: build.actual_through }, parentBuildId: build.parent_build_id,
      publishedAt: build.published_at,
    },
    rates, lines: out, rows: groupLines(tree, out), totals, usdTotal: usdTotal == null ? null : round2(usdTotal),
  };
}

// ---------------------------------------------------------------------------
// The split — accounts, then months, from the last twelve actual months
// ---------------------------------------------------------------------------

/** Spread `total` over `weights` (same sign as total), to cents, summing exactly to `total`. */
function allocate(total, weights) {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!sum) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const cents = raw.map(round2);
  const diff = round2(total - cents.reduce((s, c) => s + c, 0));
  if (diff !== 0) {
    let k = 0;
    for (let i = 1; i < cents.length; i++) if (Math.abs(raw[i]) > Math.abs(raw[k])) k = i;
    cents[k] = round2(cents[k] + diff);
  }
  return cents;
}

/**
 * Cells for one line: [{ account_id, month, amount }]. `grid` maps account → [12 monthly sums]
 * (calendar months 1..12) from actuals, or from this year's budget as the fallback.
 */
function splitLine(annual, line, actualGrid, budgetGrid) {
  if (!annual) return { cells: [], source: 'none', method: 'zero' };
  const s = sign(annual);
  const valid = (grid) => {
    if (!grid || !grid.size) return false;
    let total = 0;
    for (const months of grid.values()) {
      const t = months.reduce((a, b) => a + b, 0);
      if (sign(t) === -s) return false;    // an account against the line's sign
      total += t;
    }
    return sign(total) === s;
  };
  let grid = null;
  let source = 'none';
  if (valid(actualGrid)) { grid = actualGrid; source = 'actuals'; }
  else if (valid(budgetGrid)) { grid = budgetGrid; source = 'budget'; }

  const accounts = grid ? [...grid.keys()] : [null];
  const accTotals = grid ? accounts.map((a) => grid.get(a).reduce((x, y) => x + y, 0)) : [1];
  const accAmounts = allocate(annual, grid ? accTotals.map(Math.abs) : [1]);

  // Month weights per account.
  let method = line.split_method;
  let lumpMonth = null;
  if (method === 'auto' && grid) {
    const lineMonths = Array.from({ length: 12 }, (_, m) => accounts.reduce((t, a) => t + Math.abs(grid.get(a)[m]), 0));
    const absTotal = lineMonths.reduce((a, b) => a + b, 0);
    const maxM = lineMonths.indexOf(Math.max(...lineMonths));
    if (absTotal > 0 && lineMonths[maxM] / absTotal >= LUMP_SHARE) lumpMonth = maxM + 1;
  }
  if (method === 'auto' && !grid) method = 'even';

  const cells = [];
  // The monthly split goes month first: the year into its months, then each month across the
  // accounts, so typed month totals land to the cent. Account first, each account's share rounds
  // its months on its own and a month across accounts drifts by a cent or two (CR100 §2).
  if (method === 'custom') {
    const accWeights = grid ? accTotals.map(Math.abs) : [1];
    allocate(annual, line.split_weights.map(Number)).forEach((total, m) => {
      if (!total) return;
      allocate(total, accWeights).forEach((amount, i) => {
        if (amount) cells.push({ account_id: accounts[i], month: m + 1, amount });
      });
    });
    return { cells, source, method };
  }
  accounts.forEach((acct, i) => {
    let weights;
    if (method === 'month') weights = Array.from({ length: 12 }, (_, m) => (m + 1 === line.split_month ? 1 : 0));
    else if (lumpMonth) weights = Array.from({ length: 12 }, (_, m) => (m + 1 === lumpMonth ? 1 : 0));
    else if (method === 'even') weights = Array(12).fill(1);
    else {
      const months = grid.get(acct);
      const accSign = sign(months.reduce((a, b) => a + b, 0));
      // A month against the account's own sign would be amplified by re-scaling — split evenly.
      weights = months.some((v) => sign(v) === -accSign) ? Array(12).fill(1) : months.map(Math.abs);
      if (!weights.some((w) => w > 0)) weights = Array(12).fill(1);
    }
    allocate(accAmounts[i], weights).forEach((amount, m) => {
      if (amount) cells.push({ account_id: acct, month: m + 1, amount });
    });
  });
  return { cells, source, method: lumpMonth ? `lump:${lumpMonth}` : method };
}

/** Actual and this-year-budget grids for every line of a build, keyed `category|currency`. */
async function loadGrids(client, build) {
  const end = new Date(`${String(build.actual_through).slice(0, 10)}T00:00:00Z`);
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 11, 1));
  const toGrid = (rows) => {
    const out = new Map();
    for (const r of rows) {
      const key = `${r.category_id}|${r.currency}`;
      if (!out.has(key)) out.set(key, new Map());
      const g = out.get(key);
      const acct = r.account_id == null ? null : Number(r.account_id);
      if (!g.has(acct)) g.set(acct, Array(12).fill(0));
      g.get(acct)[Number(r.m) - 1] += Number(r.amount);
    }
    return out;
  };
  const actual = toGrid((await client.query(
    `WITH scope AS (${SCOPE_SQL})
     SELECT t.category_id, t.currency, t.account_id, EXTRACT(MONTH FROM t.transaction_date)::int AS m,
            SUM(t.amount) AS amount
       FROM transactions t JOIN scope s ON s.id = t.category_id
      WHERE t.transaction_date >= $1::date AND t.transaction_date <= $2::date
      GROUP BY 1, 2, 3, 4`,
    [start.toISOString().slice(0, 10), String(build.actual_through).slice(0, 10)]
  )).rows);
  const budget = toGrid((await client.query(
    `SELECT category_id, currency, account_id, EXTRACT(MONTH FROM entry_date)::int AS m, SUM(amount) AS amount
       FROM budget_entries WHERE budget_year = $1 GROUP BY 1, 2, 3, 4`, [build.le_year]
  )).rows);
  return { actual, budget, window: { from: start.toISOString().slice(0, 10), to: String(build.actual_through).slice(0, 10) } };
}

/** Every cell a publish of this draft would write, with each line's split source and method. */
async function computeCells(client, build, view) {
  const { actual, budget, window } = await loadGrids(client, build);
  const cells = [];
  const lines = view.lines.map((l) => {
    const key = `${l.categoryId}|${l.currency}`;
    // An itemised line splits as the monthly split over its converted month totals (CR100 §4.2).
    const rawLine = l.policy === 'itemised'
      ? { split_method: 'custom', split_month: null, split_weights: (l.itemMonths || Array(12).fill(0)).map(Math.abs) }
      : { split_method: l.splitMethod, split_month: l.splitMonth, split_weights: l.splitWeights };
    const { cells: lc, source, method } = splitLine(l.annual, rawLine, actual.get(key), budget.get(key));
    const fx = view.rates.fx[l.currency];
    // CR101: an inactive line has no cells (annual 0), so its currency's rate is not needed.
    if (!fx?.rate && !l.inactive) throw err(400, `No ${l.currency} rate in scenario '${view.build.scenario}'`);
    for (const c of lc) {
      cells.push({
        category_id: l.categoryId, account_id: c.account_id, currency: l.currency, month: c.month,
        amount: c.amount, fx_rate: fx.rate, base_amount: round2(c.amount / fx.rate),
      });
    }
    const months = Array(12).fill(0);
    for (const c of lc) months[c.month - 1] = round2(months[c.month - 1] + c.amount);
    return { id: l.id, splitSource: source, splitApplied: method, months, accounts: [...new Set(lc.map((c) => c.account_id))] };
  });
  return { cells, lines, window };
}

// ---------------------------------------------------------------------------
// Publish / un-publish / restore
// ---------------------------------------------------------------------------

/** md5 over every column of the year's budget rows — `updated_at` included, so a Recalculate counts. */
async function yearChecksum(client, year) {
  return (await client.query(
    `SELECT md5(COALESCE(string_agg(row_to_json(be)::text, '|' ORDER BY be.id), '')) AS c
       FROM budget_entries be WHERE be.budget_year = $1`, [year]
  )).rows[0].c;
}

/** md5 over what a publish would write — so an edit or rate change after the preview is caught. */
function cellsHash(cells) {
  const key = cells.map((c) => [c.category_id, c.account_id, c.currency, Number(c.month),
    Number(c.amount), Number(c.base_amount), Number(c.fx_rate)]);
  return crypto.createHash('md5').update(JSON.stringify(key)).digest('hex');
}

/** The cells a publish of this build writes: computed for a draft, stored for a restore. */
async function cellsFor(client, build, view) {
  if (build.status === 'draft') return computeCells(client, build, view);
  const cells = (await client.query('SELECT * FROM budget_build_cells WHERE build_id = $1 ORDER BY id', [build.id])).rows;
  // Grouped back onto the view's lines, so a stored build can show its month split.
  const lines = view.lines.map((l) => {
    const own = cells.filter((c) => c.category_id === l.categoryId && c.currency === l.currency);
    const months = Array(12).fill(0);
    for (const c of own) months[c.month - 1] = round2(months[c.month - 1] + Number(c.amount));
    return { id: l.id, splitSource: 'stored', splitApplied: 'stored', months, accounts: [...new Set(own.map((c) => c.account_id))] };
  });
  return { cells, lines, window: null };
}

/**
 * Which line of each category sets what is remembered, when a category has several currency lines:
 * the largest |LE full year| in USD, ties by currency. The estimate, not the result: a One-off's
 * annual is always 0, so ranking by annual would almost never remember One-off and next year's draft
 * would seed the large line as Recurring at full value. `fx` is the build's FX; a line with no rate
 * cannot outrank one that has it.
 */
function policyLines(lines, fx) {
  const usdLe = (l) => {
    const rate = fx[l.currency]?.rate;
    return rate ? Math.abs(Number(l.le_fy)) / rate : -1;
  };
  const best = new Map();
  for (const l of lines) {
    const held = best.get(l.category_id);
    const isItem = (x) => x.policy === 'itemised';
    // An Itemised line speaks for its category whatever the siblings' estimates (CR100 §4.4):
    // its siblings are One-off, and remembering one of them would lose the itemisation.
    const beats = !held || (Boolean(l.rolled_into) !== Boolean(held.rolled_into) ? !l.rolled_into
      : isItem(l) !== isItem(held) ? isItem(l)
      : usdLe(l) > usdLe(held) || (usdLe(l) === usdLe(held) && l.currency < held.currency));
    if (beats) best.set(l.category_id, l);
  }
  return [...best.values()];
}

/** What next year's build starts from: the build that was actually published, draft or restore. */
async function rememberPolicies(client, buildId, fx) {
  const lines = (await client.query('SELECT * FROM budget_build_lines WHERE build_id = $1', [buildId])).rows;
  const rolls = new Map(); // category_id → { rolled currency: target currency }
  for (const l of lines) {
    if (!rolls.has(l.category_id)) rolls.set(l.category_id, {});
    if (l.rolled_into) rolls.get(l.category_id)[l.currency.trim()] = l.rolled_into.trim();
  }
  for (const l of policyLines(lines, fx)) {
    await client.query(
      `INSERT INTO budget_category_policy (category_id, policy, inflation_override_pct, split_override, split_month, split_weights, items_line_id, roll_into, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::numeric[], $7, $8::jsonb, NOW())
       ON CONFLICT (category_id) DO UPDATE SET policy = EXCLUDED.policy,
         inflation_override_pct = EXCLUDED.inflation_override_pct, split_override = EXCLUDED.split_override,
         split_month = EXCLUDED.split_month, split_weights = EXCLUDED.split_weights,
         items_line_id = EXCLUDED.items_line_id, roll_into = EXCLUDED.roll_into, updated_at = NOW()`,
      [l.category_id, l.policy, l.inflation_pct, l.split_method, l.split_month, l.split_weights,
       l.policy === 'itemised' ? l.id : null, JSON.stringify(rolls.get(l.category_id))]
    );
  }
}

/** The newest publish of the year that has not been undone — the one Un-publish reverses. */
async function liveEvent(client, year) {
  return (await client.query(
    `SELECT * FROM budget_build_publishes WHERE target_year = $1 AND undone_at IS NULL
      ORDER BY id DESC LIMIT 1 FOR UPDATE`, [year]
  )).rows[0] || null;
}

/** The builder against itself (advisory lock), and against the Budget page writing the year meanwhile. */
async function lockYear(client) {
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_NS, 0]);
  await client.query('LOCK TABLE budget_entries, budget_fx_rates IN SHARE ROW EXCLUSIVE MODE');
}

async function yearSummary(client, year) {
  const rows = (await client.query(
    `SELECT COALESCE(c.name, '(no category)') AS category, be.currency, COUNT(*)::int AS n,
            SUM(be.amount) AS amount, SUM(be.base_amount) AS base_amount
       FROM budget_entries be LEFT JOIN accounts c ON c.id = be.category_id
      WHERE be.budget_year = $1 GROUP BY 1, 2 ORDER BY 1, 2`, [year]
  )).rows;
  return {
    rows: rows.map((r) => ({ category: r.category, currency: r.currency, count: r.n,
      amount: round2(r.amount), usd: round2(r.base_amount || 0) })),
    count: rows.reduce((s, r) => s + r.n, 0),
    usd: round2(rows.reduce((s, r) => s + Number(r.base_amount || 0), 0)),
  };
}

/** Base scenarios whose base year (PeriodStart − 1) is `year` — they read this year's budget. */
async function scenariosReading(year) {
  const doc = await assumpRepo.getDoc();
  const raw = doc.scenarios;
  const list = typeof raw === 'string' ? JSON.parse(raw) : raw || [];
  return list.filter((e) => e && Number(e.PeriodStart) - 1 === Number(year)).map((e) => e.Name);
}

const noItemRateMessage = (line, scenario) =>
  `${line.category} (${line.currency}) has an item in ${line.itemsUnconvertible.join(', ')} and scenario '${scenario}' ` +
  'has no rate to convert it. Restore the rate on Forecast Scenarios, or change the item\'s currency.';
const nullAnnualMessage = (line, scenario, year) =>
  (line.policy === 'itemised' ? noItemRateMessage(line, scenario) : noInflationMessage(scenario, year));

const noInflationMessage = (scenario, year) =>
  `Scenario '${scenario}' has no inflation rate for ${year}, so a Recurring line has no figure. ` +
  'Start a new draft from this one with another scenario, or restore the rates on Forecast Scenarios.';

/**
 * The LE year's actual months per line, January through the LE's own `actual_through` — a reference
 * row under the budget months, never an input. A month after that is null (not yet actual), not 0.
 * Same scope and keys as the split's actuals, so the two rows describe the same postings.
 */
async function priorYearActuals(client, build) {
  const through = String(build.actual_through).slice(0, 10);
  const lastMonth = Number(through.slice(5, 7));
  const rows = (await client.query(
    `WITH scope AS (${SCOPE_SQL})
     SELECT t.category_id, t.currency, EXTRACT(MONTH FROM t.transaction_date)::int AS m, SUM(t.amount) AS amount
       FROM transactions t JOIN scope s ON s.id = t.category_id
      WHERE t.transaction_date >= make_date($1, 1, 1) AND t.transaction_date <= $2::date
      GROUP BY 1, 2, 3`, [build.le_year, through]
  )).rows;
  const byKey = new Map();
  for (const r of rows) {
    const key = `${r.category_id}|${r.currency}`;
    if (!byKey.has(key)) byKey.set(key, Array(12).fill(0));
    byKey.get(key)[r.m - 1] = round2(r.amount);
  }
  const months = (key) => (byKey.get(key) || Array(12).fill(0)).map((v, i) => (i < lastMonth ? v : null));
  return { year: build.le_year, through, months };
}

/**
 * The LE's own figures for the months after its cut, per line — what the line's LE figure holds
 * beyond the actual months, so the panel can show it (null through the cut). Typed USD months land
 * on the line `foldTypedUsd` put them on: whether a build folded is read from its stored `le_fy`
 * (a build made before the fold keeps its separate USD line), so no rate is re-applied here.
 */
async function leEstimateMonths(client, build, lines) {
  const lastMonth = Number(String(build.actual_through).slice(5, 7));
  const rows = (await client.query(
    `SELECT category_id, TRIM(currency) AS currency, (source = 'manual' AND TRIM(currency) = 'USD') AS typed,
            EXTRACT(MONTH FROM period_month)::int AS m, SUM(amount) AS amount
       FROM budget_le_lines WHERE le_id = $1 GROUP BY 1, 2, 3, 4`, [build.source_le_id]
  )).rows;
  const all = (cat, cur, typed) => rows.filter((r) => r.category_id === cat && r.currency === cur
    && (typed == null || r.typed === typed));
  const sum = (rs) => rs.reduce((s, r) => s + Number(r.amount), 0);
  const near = (a, b) => Math.abs(a - b) < 0.01;
  const out = new Map();
  for (const l of lines) {
    const cur = String(l.currency).trim();
    const leFy = Number(l.leFy);
    const months = Array(12).fill(0);
    const add = (rs, k = 1) => rs.forEach((r) => { months[r.m - 1] += Number(r.amount) * k; });
    const own = all(l.categoryId, cur);
    const typed = all(l.categoryId, 'USD', true);
    let folded = null;
    if (cur === 'USD') {
      // Folded away: the stored figure is the line without its typed months.
      add(near(leFy, sum(own)) ? own : near(leFy, sum(own) - sum(typed)) ? all(l.categoryId, cur, false) : own);
    } else {
      add(own);
      const rest = leFy - sum(own);
      if (!near(rest, 0) && sum(typed) && !near(sum(typed), 0)) {
        add(typed, rest / sum(typed));
        folded = { typedUsd: round2(sum(typed)), amount: round2(rest) };
      }
    }
    out.set(l.id, { months: months.map((v, i) => (i < lastMonth ? null : round2(v))), folded });
  }
  return out;
}

/** The publish preview: what goes, what comes, and anything that blocks it. */
async function previewPublish(id) {
  const view = await getBuild(id);
  const build = await getBuildRow(db, id);
  const isDraft = build.status === 'draft';
  const blockers = new Set();
  const offForecast = { count: 0, usd: 0, categories: [] };
  let missingRate = false;
  for (const l of view.lines) {
    // Published but invisible to the forecast — not a blocker, but the dialog says how much.
    if (!l.isParent && !l.onForecastLine && l.annual) {
      offForecast.count += 1;
      offForecast.usd += l.annualUsd ?? 0;
      offForecast.categories.push(`${l.category} (${l.currency})`);
    }
    // A restore re-writes stored cells, which were checked when they were first published.
    if (!isDraft) continue;
    // CR101: an inactive line reads 0 and writes nothing, so nothing about it can block.
    if (l.inactive) continue;
    if (l.isParent && l.annual) {
      blockers.add(`${l.category} (${l.currency}) is a parent category — the forecast's base year cannot see it. ` +
        'Set it to One-off and put its amount on a sub-category.');
    }
    if (!view.rates.fx[l.currency]) {
      missingRate = true;
      blockers.add(`No ${l.currency} rate in scenario '${view.build.scenario}'`);
    }
    if (l.annual == null) {
      missingRate = true;
      blockers.add(nullAnnualMessage(l, view.build.scenario, view.build.targetYear));
    }
  }
  offForecast.usd = round2(offForecast.usd);
  // A missing rate is listed as a blocker above; computing cells would throw on it.
  const computed = missingRate ? { cells: [], lines: [], window: null } : await cellsFor(db, build, view);
  const willWrite = {
    count: computed.cells.length,
    usd: round2(computed.cells.reduce((s, c) => s + Number(c.base_amount), 0)),
  };
  const prior = await priorYearActuals(db, build);
  const lineKey = new Map(view.lines.map((l) => [l.id, `${l.categoryId}|${l.currency}`]));
  const estimate = await leEstimateMonths(db, build, view.lines);
  const split = computed.lines.map((s) => ({ ...s, priorActual: prior.months(lineKey.get(s.id)), estimate: estimate.get(s.id) }));
  // Reference rows for every line, outside the rate check, so they survive a missing rate (CR100 §4.3).
  const thisYear = new Map();
  for (const r of (await db.query(
    `SELECT category_id, currency, EXTRACT(MONTH FROM entry_date)::int AS m, SUM(amount) AS amount
       FROM budget_entries WHERE budget_year = $1 GROUP BY 1, 2, 3`, [build.le_year]
  )).rows) {
    const key = `${r.category_id}|${r.currency}`;
    if (!thisYear.has(key)) thisYear.set(key, Array(12).fill(0));
    thisYear.get(key)[r.m - 1] = round2(r.amount);
  }
  const reference = Object.fromEntries(view.lines.map((l) => [l.id, {
    priorActual: prior.months(lineKey.get(l.id)),
    thisYearMonths: thisYear.get(lineKey.get(l.id)) || Array(12).fill(0),
  }]));
  return {
    ...view, split, reference, window: computed.window, priorYear: { year: prior.year, through: prior.through },
    blockers: [...blockers], offForecast,
    current: await yearSummary(db, view.build.targetYear),
    checksum: `${await yearChecksum(db, view.build.targetYear)}.${cellsHash(computed.cells)}`,
    willWrite,
    readers: await scenariosReading(view.build.targetYear),
  };
}

/** Publish a draft (computed cells) or restore a published-before build (its stored cells). */
async function publish(id, { checksum }) {
  return db.transaction(async (client) => {
    await lockYear(client);
    const build = await getBuildRow(client, id, { lock: true });
    const year = build.target_year;
    const isDraft = build.status === 'draft';
    if (build.status === 'published') throw err(409, `${year} v${build.build_no} is already the live budget`);

    const view = await getBuild(id, client);
    if (isDraft && view.lines.some((l) => l.isParent && l.annual)) {
      throw err(400, 'A parent-category line has an amount — the forecast cannot see it (see the preview)');
    }
    // A null annual writes no cells, so the line would vanish from the budget rather than fail.
    const nullLine = isDraft ? view.lines.find((l) => l.annual == null) : null;
    if (nullLine) throw err(400, nullAnnualMessage(nullLine, view.build.scenario, year));
    const { cells } = await cellsFor(client, build, view);
    if (!isDraft && !cells.length) throw err(409, 'This build was never published, so it has nothing to restore');
    // The token covers the year as previewed AND what was previewed for writing — a line edit or
    // a scenario-rate change between preview and confirm is refused, not silently published.
    if (!checksum || checksum !== `${await yearChecksum(client, year)}.${cellsHash(cells)}`) {
      throw err(409, `The ${year} budget or this build changed since the preview — open the preview again`);
    }

    // 1. One version for the year: the active one, else a new "Built" this publish owns.
    let version = (await client.query(
      `SELECT id FROM budget_versions WHERE budget_year = $1 AND is_active ORDER BY id LIMIT 1`, [year]
    )).rows[0];
    let createdVersionId = null;
    if (!version) {
      version = (await client.query(
        `INSERT INTO budget_versions (budget_year, version_name, description, is_active)
         VALUES ($1, 'Built', 'Created by the budget builder (CR098)', TRUE) RETURNING id`, [year]
      )).rows[0];
      createdVersionId = version.id;
    }

    // 2. The publish event, and its snapshot of every row of the year and the year's FX rates, verbatim.
    const event = (await client.query(
      `INSERT INTO budget_build_publishes (build_id, target_year, created_version_id)
       VALUES ($1, $2, $3) RETURNING id`, [id, year, createdVersionId]
    )).rows[0];
    await client.query(
      `INSERT INTO budget_build_snapshot (publish_id, kind, row_data)
       SELECT $1, 'entry', to_jsonb(be) FROM budget_entries be WHERE be.budget_year = $2`, [event.id, year]
    );
    await client.query(
      `INSERT INTO budget_build_snapshot (publish_id, kind, row_data)
       SELECT $1, 'fx_rate', to_jsonb(r) FROM budget_fx_rates r WHERE r.year = $2`, [event.id, year]
    );

    // 3. Replace the year — every version, NULL versions included.
    await client.query('DELETE FROM budget_entries WHERE budget_year = $1', [year]);
    for (const c of cells) {
      await client.query(
        `INSERT INTO budget_entries (version_id, entry_date, description, amount, currency, base_amount,
                                     base_currency, account_id, category_id, note, budget_year)
         VALUES ($1, make_date($2, $3, 1), $4, $5, $6, $7, 'USD', $8, $9, $10, $2)`,
        [version.id, year, c.month, `Budget builder ${year} v${build.build_no}`, c.amount, c.currency,
         c.base_amount, c.account_id, c.category_id, `CR098 build ${build.id}`]
      );
    }

    // 4. The year's budget FX rates at the same rates, so a later edit or Recalculate prices alike.
    const fxByCur = new Map();
    for (const c of cells) if (c.currency !== 'USD') fxByCur.set(c.currency, Number(c.fx_rate));
    await client.query('DELETE FROM budget_fx_rates WHERE year = $1', [year]);
    for (const [cur, rate] of fxByCur) {
      for (let m = 1; m <= 12; m++) {
        await client.query(
          `INSERT INTO budget_fx_rates (currency, year, month, rate, updated_at) VALUES ($1, $2, $3, $4, NOW())`,
          [cur, year, m, rate]
        );
      }
    }

    // 5. Store what was written (a draft's first publish), and the state.
    if (isDraft) {
      for (const c of cells) {
        await client.query(
          `INSERT INTO budget_build_cells (build_id, category_id, account_id, currency, month, amount, base_amount, fx_rate)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [id, c.category_id, c.account_id, c.currency, c.month, c.amount, c.base_amount, c.fx_rate]
        );
      }
      for (const l of view.lines) {
        await client.query('UPDATE budget_build_lines SET annual_amount = $2 WHERE id = $1', [l.id, l.annual]);
      }
      // Frozen with the cells: a restore never rewrites them, or today's rates would sit beside old cells.
      await client.query('UPDATE budget_builds SET published_rates = $2 WHERE id = $1', [id, JSON.stringify(view.rates)]);
    }
    await rememberPolicies(client, id, view.rates.fx);
    await client.query(
      'UPDATE budget_build_publishes SET checksum_after = $2 WHERE id = $1', [event.id, await yearChecksum(client, year)]
    );
    await client.query(
      `UPDATE budget_builds SET status = 'superseded', updated_at = NOW()
        WHERE target_year = $1 AND status = 'published' AND id <> $2`, [year, id]
    );
    await client.query(
      `UPDATE budget_builds SET status = 'published', published_at = NOW(), updated_at = NOW() WHERE id = $1`, [id]
    );
    return { written: cells.length, year, buildNo: build.build_no };
  });
}

/**
 * Undo the year's newest publish — exactly, or not at all — and hand "live" back to the build
 * the publish before it put there (none, if this undoes the year's first publish). Publishes stack,
 * so repeated un-publishes walk back to the pre-builder budget.
 */
async function unpublish(id) {
  return db.transaction(async (client) => {
    await lockYear(client);
    const build = await getBuildRow(client, id, { lock: true });
    const year = build.target_year;
    const event = await liveEvent(client, year);
    if (build.status !== 'published' || !event || event.build_id !== id) {
      throw err(409, 'Only the live build can be un-published');
    }
    if (event.checksum_after !== await yearChecksum(client, year)) {
      throw err(409, `The ${year} budget was edited after this publish — un-publishing would lose those edits`);
    }
    await client.query('DELETE FROM budget_entries WHERE budget_year = $1', [year]);
    const restored = (await client.query(
      `INSERT INTO budget_entries
       SELECT (jsonb_populate_record(NULL::budget_entries, s.row_data)).*
         FROM budget_build_snapshot s WHERE s.publish_id = $1 AND s.kind = 'entry'`, [event.id]
    )).rowCount;
    await client.query('DELETE FROM budget_fx_rates WHERE year = $1', [year]);
    await client.query(
      `INSERT INTO budget_fx_rates
       SELECT (jsonb_populate_record(NULL::budget_fx_rates, s.row_data)).*
         FROM budget_build_snapshot s WHERE s.publish_id = $1 AND s.kind = 'fx_rate'`, [event.id]
    );
    // Release the event's reference first — the version row is still pointed at until then.
    await client.query(
      'UPDATE budget_build_publishes SET undone_at = NOW(), created_version_id = NULL WHERE id = $1', [event.id]
    );
    if (event.created_version_id) {
      await client.query('DELETE FROM budget_versions WHERE id = $1', [event.created_version_id]);
    }
    await client.query(`UPDATE budget_builds SET status = 'unpublished', updated_at = NOW() WHERE id = $1`, [id]);
    const before = await liveEvent(client, year);
    let live = null;
    if (before) {
      live = (await client.query(
        `UPDATE budget_builds SET status = 'published', updated_at = NOW() WHERE id = $1 RETURNING build_no`,
        [before.build_id]
      )).rows[0].build_no;
      // What next year starts from follows the live budget, not the withdrawn one (CR100 §4.4).
      const liveRow = await getBuildRow(client, before.build_id);
      await rememberPolicies(client, before.build_id, (await ratesFor(client, liveRow)).fx);
    }
    return { restored, year, live };
  });
}

// ---------------------------------------------------------------------------
// Comparison — every build of a year, side by side (rev 3, V5)
// ---------------------------------------------------------------------------

/**
 * Every build of `year` with its totals and the rates behind them. Each build is read on its own,
 * so one refused for a known reason (a 4xx) is listed with that reason rather than failing the list.
 * Anything else — a database error — fails the request, so its text never reaches the page and an
 * outage is not a 200 full of unreadable builds. The line-by-line view merges two `getBuild` results
 * on the page; nothing here joins on `annual_amount`, which is 0 for every draft.
 */
async function compareYear(year) {
  const y = Number(year);
  if (!Number.isInteger(y)) throw err(400, 'Invalid year');
  const ids = (await db.query(
    'SELECT id FROM budget_builds WHERE target_year = $1 ORDER BY build_no DESC', [y]
  )).rows.map((r) => r.id);
  const builds = [];
  for (const id of ids) {
    try {
      const v = await getBuild(id);
      builds.push({ ...v.build, rates: v.rates, totals: v.totals, usdTotal: v.usdTotal, lineCount: v.lines.length });
    } catch (e) {
      if (!(e.status && e.status < 500)) throw e;
      builds.push({ id, error: e.message });
    }
  }
  return { year: y, builds };
}

module.exports = {
  listSources, createBuild, deleteDraft, setNote, updateLine, setLineItems, setLineDone, getBuild, previewPublish,
  publish, unpublish, scenariosReading, compareYear, scenarioRates, // scenarioRates: CR102 (read-only)
  getBuildRow, cellsFor, loadGrids, CURRENCIES, // CR104 (read-only): the Cash Flow modal
  // exported for tests
  splitLine, allocate, groupLines, sourceYear, policyLines, itemMonths, LUMP_SHARE, foldTypedUsd,
};
