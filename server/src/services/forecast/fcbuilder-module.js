const fs = require("fs");
const path = require("path");
const { PATHS } = require("./constants");
const { LabelFrame } = require("./frame");
const { getIndexValues, buildFcEntriesPayload, insertModuleEntries, moduleGrowthSeries } = require("./fcbuilder-common");
const { computeStreamSeries, applyStreamWindow, yearIndex } = require("./fcbuilder-stream");

const auditTrailDir = PATHS.AUDIT_TRAIL_DIR;
let auditTrailDirEnsured = false;

const ensureAuditTrailDir = () => {
  if (auditTrailDirEnsured) return;
  fs.mkdirSync(auditTrailDir, { recursive: true });
  auditTrailDirEnsured = true;
};

const sanitizeName = (value, fallback) => (value && String(value)) || fallback;

const writeValuesToCategoryRow = (rowIndex, dfCategories, valuesToWrite, startYear) => {
  if (rowIndex < 0) return false;
  let startColumnIndex = dfCategories.columns.indexOf(startYear);
  let valueOffset = 0;

  // If startYear is before the first column, offset into the values array
  if (startColumnIndex === -1) {
    const firstCol = dfCategories.columns[0];
    if (startYear < firstCol) {
      valueOffset = firstCol - startYear;
      startColumnIndex = 0;
    } else {
      return false;
    }
  }

  const rowValues = dfCategories.values[rowIndex];
  const columnsLength = dfCategories.columns.length;
  const valuesLength = valuesToWrite.length;

  for (let i = valueOffset; i < valuesLength; i++) {
    const columnIndex = startColumnIndex + (i - valueOffset);
    if (columnIndex >= columnsLength) break;
    rowValues[columnIndex] = valuesToWrite[i];
  }
  return true;
};

/** Add a series onto a frame row rather than overwriting it — two streams may share a line. */
const addValuesToCategoryRow = (rowIndex, dfCategories, valuesToWrite, startYear) => {
  if (rowIndex < 0) return false;
  const existing = dfCategories.values[rowIndex].slice();
  const merged = new Array(valuesToWrite.length);
  let startColumnIndex = dfCategories.columns.indexOf(startYear);
  let valueOffset = 0;
  if (startColumnIndex === -1) {
    const firstCol = dfCategories.columns[0];
    if (startYear < firstCol) {
      valueOffset = firstCol - startYear;
      startColumnIndex = 0;
    } else {
      return false;
    }
  }
  for (let i = 0; i < valuesToWrite.length; i++) merged[i] = valuesToWrite[i];
  for (let i = valueOffset; i < merged.length; i++) {
    const columnIndex = startColumnIndex + (i - valueOffset);
    if (columnIndex >= dfCategories.columns.length) break;
    merged[i] += existing[columnIndex];
  }
  return writeValuesToCategoryRow(rowIndex, dfCategories, merged, startYear);
};

const writeAuditTrail = (dfModuleLC, dfModuleUSD, dfCategories, scenario, module) => {
  ensureAuditTrailDir();
  const scenarioName = sanitizeName(scenario?.Name, "scenario").replace(/[^a-z0-9]/gi, "_");
  const moduleName = sanitizeName(module?.Name, "module").replace(/[^a-z0-9]/gi, "_");

  const writeCsvWithHeaders = (df, suffix) => {
    if (!df) return;
    const filePath = path.join(auditTrailDir, `${scenarioName}_${moduleName}_${suffix}.csv`);
    const columns = df.columns || [];
    const rows = df.values || [];
    const indexValues = getIndexValues(df);
    const lines = new Array(rows.length + 1);

    lines[0] = ["index", ...columns].join(",") + "\n";
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowParts = new Array(columns.length + 1);
      rowParts[0] = indexValues[i] ?? "";
      for (let j = 0; j < columns.length; j++) {
        rowParts[j + 1] = row?.[j] == null ? "" : row[j];
      }
      lines[i + 1] = rowParts.join(",") + "\n";
    }
    fs.writeFileSync(filePath, lines.join(""), "utf8");
  };

  writeCsvWithHeaders(dfModuleLC, "LC");
  writeCsvWithHeaders(dfCategories, "entries");
  writeCsvWithHeaders(dfModuleUSD, "USD");
};

/**
 * Compute ONE module — PURE (no db, no fs). CR069 P2: this is now the only builder.
 *
 * A module is identity + OPTIONAL valuation + zero-or-more P&L streams. `has_valuation`
 * decides whether the balance path runs at all:
 *
 *   TRUE   a balance-sheet module, exactly as before — market value, growth, invest/dispose,
 *          realized/unrealized gains, transfers, the CR041 ownership gate.
 *   FALSE  a pure flow container: every converted Expenditure item. No valuation, no
 *          transfers, and the ownership gate does not apply — a stream with nothing behind it
 *          cannot be "not yet owned". That distinction is the whole reason
 *          `forecast_income_expense` had to be a separate table: CR041's gate reads a market
 *          value of 0 across the horizon as "never owned" and zeroes every amount stream.
 *
 * Everything a stream does now lives in fcbuilder-stream.js and is proved equivalent to the
 * three implementations it replaces by `__tests__/fcbuilder-stream.test.js`.
 */
function computeModule(module, scenario, df_assumptions, df_categories, categories, years, scenarioId) {
  console.log(`Processing module: ${module.Name}`);
  console.log(`Processing account: ${module.Account}`);

  const hasValuation = module.HasValuation !== false;

  // A flow module anchors at PeriodStart — which is precisely what fcbuilder-incexp did
  // (`const startyear = scenario.PeriodStart`), and why `forecast_income_expense.base_date`
  // was a column its own engine never read. A valuation module keeps its own base date,
  // because its VALUE series starts there. CR069 Decision 6 states the split as a rule:
  // valuation anchors at base_date, every stream anchors at the base year.
  const startyear = hasValuation
    ? new Date(module.BaseDate).getFullYear()
    : scenario.PeriodStart;
  const endyear = scenario.PeriodEnd;
  const yearsCount = endyear - startyear + 1;
  const yearsArr = new Array(yearsCount);

  for (let i = 0, year = startyear; year <= endyear; i++, year++) {
    yearsArr[i] = year;
  }

  const baseValues = new Array(yearsCount).fill(hasValuation ? (module.BaseValue ?? 0) : 0);
  const marketValues = new Array(yearsCount).fill(hasValuation ? (module.MarketValue ?? 0) : 0);
  const fxrates = new Array(yearsCount).fill(1);
  const investValues = new Array(yearsCount).fill(0);
  const disposeValues = new Array(yearsCount).fill(0);

  const inflationSeries = df_assumptions.column(categories[1]).values;
  const periodStart = years[0];
  const inflationLen = inflationSeries.length;

  // CR064 P13 — a module labelled USD whose local and USD value columns DISAGREE is
  // lying about one of them, and nothing downstream can tell which.
  //
  // The asymmetry is what makes this worth failing on. A wrong non-USD label is
  // self-announcing: the FX branch below fires, the value is divided by ~3.9, and the
  // balance sheet shows a number off by a factor the owner spots immediately. A wrong
  // USD label is SILENT — the branch never runs, `fxrates` keeps its `fill(1)`, and
  // `marketValues[i] / 1` posts the LOCAL amount to a USD balance sheet forever.
  //
  // Found in production: `PLN Credit Cards` carried market_value −24,542.66 (PLN) against
  // market_value_usd −6,832.01, with currency 'USD' inherited from the parent rollup
  // account — 18,250 of liability that does not exist, invisible for as long as nobody
  // divided one column by the other. Trivially satisfied by a flow module, whose value
  // columns are all zero.
  if ((module.Currency || "USD") === "USD") {
    const mvGap = Math.abs((module.MarketValue ?? 0) - (module.MarketValueUSD ?? 0));
    const bvGap = Math.abs((module.BaseValue ?? 0) - (module.BaseValueUSD ?? 0));
    if (mvGap > 0.01 || bvGap > 0.01) {
      throw new Error(
        `Module "${module.Name}" is marked USD but its local and USD values disagree ` +
        `(market ${module.MarketValue} vs ${module.MarketValueUSD}, ` +
        `base ${module.BaseValue} vs ${module.BaseValueUSD}). ` +
        `Set the module's currency to the one the values are actually in, or make the ` +
        `two columns match — the engine cannot convert a currency it is told is USD.`
      );
    }
  }

  // FX. The two halves behave differently and BOTH behaviours are preserved deliberately:
  //
  //   flow      FAILS LOUD on a missing or unusable rate. This is CR051 F1 — before it, a
  //             PLN expense line with no `FX - PLN` assumption silently booked the native
  //             amount as USD, ~4× too large, and a zero rate produced Infinity.
  //   valuation leaves the rate at 1 when the assumption column is absent, and carries the
  //             first rate backwards for pre-period years.
  //
  // Collapsing them onto the stricter rule would be an improvement and a BEHAVIOUR CHANGE,
  // which this CR's gate forbids; it is a candidate for a follow-up, not for a refactor whose
  // contract is "no number moves".
  //
  // ─── The follow-up, taken NARROWLY (roadmap Known Issue #19, 2026-08-10) ───
  //
  // One half of that asymmetry is closed here and the other is deliberately left alone.
  //
  // `fxColumn` maps **only PLN and EUR**. Every other currency resolves to null, and the
  // valuation branch below is an `else if` with NO else — so a module denominated in
  // anything else silently keeps `fxrates`' `fill(1)` and posts its LOCAL amount onto a
  // USD balance sheet, for every year, exactly as the mislabelled PLN cards did. The flow
  // branch already throws on this; the valuation branch is the gap.
  //
  // This is reachable: `WISE - GBP` (account 24) is a live account, and CR064 P13's guard
  // cannot see the case at all — it fires on a USD label whose two value columns disagree,
  // and a GBP module is honestly labelled GBP.
  //
  // Scoped to the UNMAPPABLE currency only. The other half — a mappable currency whose
  // assumption column is absent from the scenario — keeps its rate-of-1 behaviour, because
  // tightening it WOULD move numbers if any scenario were ever missing a PLN or EUR column,
  // and "no number moves" is the contract this change is held to. Dormant on arrival:
  // prod's modules are EUR 25 / PLN 30 / USD 115, so nothing trips it today.
  if (module.Currency && module.Currency !== "USD") {
    const fxColumn =
      module.Currency === "PLN" ? categories[2] :
      module.Currency === "EUR" ? categories[3] : null;

    if (!fxColumn) {
      throw new Error(
        `Module "${module.Name}" is denominated in ${module.Currency}, which the forecast ` +
        `engine cannot convert — it carries FX assumptions for PLN and EUR only. ` +
        `Add an FX series for ${module.Currency}, or hold this module in a currency that has one. ` +
        `(Left unchecked the engine would treat ${module.Currency} as USD at a rate of 1.)`
      );
    }

    if (!hasValuation) {
      if (!fxColumn || !df_assumptions.columns.includes(fxColumn)) {
        throw new Error(
          `Income/expense "${module.Name}" is in ${module.Currency}, but scenario has no ` +
          `"${fxColumn || `FX - ${module.Currency}`}" assumption to convert it to USD.`
        );
      }
      const fxSeries = df_assumptions.column(fxColumn).values;
      for (let i = 0, year = startyear; year <= endyear; i++, year++) {
        const idx = year - periodStart;
        const rate = idx >= 0 && idx < fxSeries.length ? Number(fxSeries[idx]) : NaN;
        if (!Number.isFinite(rate) || rate <= 0) {
          throw new Error(
            `Income/expense "${module.Name}" (${module.Currency}) has no valid FX rate for ${year} ` +
            `(got ${rate}); set the "${fxColumn}" assumption for this scenario.`
          );
        }
        fxrates[i] = rate;
      }
    } else if (fxColumn && df_assumptions.columns.includes(fxColumn)) {
      const fxSeries = df_assumptions.column(fxColumn).values;
      // CR076 D8 — a pre-period year uses the rate the owner DECLARED for it, not PeriodStart's.
      // `buildRates` starts its series at PeriodStart, so a row dated PeriodStart−1 was
      // unreachable from `fxSeries` and the base year borrowed index 0. `2026 Downside` declares
      // FX 2026: PLN 3.9 and 2027: 4.5, and the 2026 column was struck at 4.5 — the owner's 2026
      // declaration was inert. Falls back to the old value when nothing is declared for the base
      // year, so the four scenarios with a single FX row are untouched.
      const declaredBaseRate = Number(scenario?.BaseYearRates?.[module.Currency]);
      const preFxRate = Number.isFinite(declaredBaseRate) && declaredBaseRate > 0
        ? declaredBaseRate
        : (fxSeries[0] || 1);
      for (let i = 0, year = startyear; year <= endyear; i++, year++) {
        const idx = year - periodStart;
        if (idx >= 0 && idx < fxSeries.length) {
          fxrates[i] = fxSeries[idx];
        } else if (idx < 0) {
          fxrates[i] = preFxRate;
        }
      }
    }
  }

  // CR072 §8 — THE BUDGET YEAR GROWS TOO.
  //
  // This read `idx >= 0 ? … : 0`, so every year between a module's base_date and PeriodStart got
  // ZERO growth. On prod that is a whole dead year: 90 of 110 valuation modules are based at
  // 2025-12-31 against a PeriodStart of 2027, so `Barkeria` sat at 3,918,992 in both 2025 and 2026
  // and 2027 came out at exactly 3,918,992 × 1.02 — the asset grew ONCE across a two-year gap.
  //
  // There is no budget for a balance-sheet item to fill that gap with, which is the owner's point:
  // the only honest way to value 2026 is to project it, the same way the forecast years are
  // projected. And the strongest evidence this was an off-by-one rather than a policy is that the
  // inflation assumption is already declared for `Year: 2026` (2.5%) while the engine first
  // applied it in 2027.
  //
  // The BASE year itself still never grows — it is the observed value, and index 0 is the anchor
  // the whole series compounds from. Years before PeriodStart use `inflationSeries[0]`: the series
  // begins at PeriodStart and carries no historical rate, so the first forecast rate is the
  // nearest honest one rather than an invented one.
  //
  // ⚠️ THIS MOVES FORECAST NUMBERS, deliberately — every matched valuation module gains one
  // compounding year, carried through all 36. Gated by a measured prod-copy delta, not by the
  // usual "must not move" rule (CR072 §9).
  // CR076 D1 / CR099 — ONE implementation, shared with index.js's convergence loop, which rebuilds
  // this series. They drifted once and cost −39,715; the return path lives inside it for the same
  // reason. Index 0, the base year, is observed and never grows.
  const growthValues = moduleGrowthSeries(
    module, startyear, yearsCount, periodStart, inflationSeries, scenario?.BaseYearRates?.inflation
  );

  const unrealizedGainValues = new Array(yearsCount).fill(0);
  const realizedGainValues = new Array(yearsCount).fill(0);

  // CR076 D3 — the USD cost basis is carried, not re-translated (owner decision 2026-08-09:
  // gains are USD-functional, taxed as a US person on worldwide gains).
  //
  // `baseValuesUSD` used to be `baseValues.map(v => v / fxrates[i])`, so a foreign asset's cost
  // basis was restated at EVERY year's rate. On `2026 Downside`, `United Beverages` acquired at
  // PLN 3.5923 (the module's own stored implied rate: 4,000,000 / 1,113,492) had its USD basis
  // fall to 4,000,000 / 4.5 = 888,889 the moment the scenario's FX assumption bit — **224,603 USD
  // of basis vanishing with no transaction behind it**, and the FX movement then taxed as a gain
  // while never appearing as one (there is no FX gain/loss line anywhere).
  //
  // A USD-functional gain is `proceeds at the SALE rate − basis at the ACQUISITION rate`. So the
  // basis is walked through the same recurrence as its local-currency twin — initial basis at the
  // acquisition rate, each contribution at ITS OWN year's rate, and releases pro-rata on the same
  // fraction — rather than being recomputed from an LC total.
  //
  // This is what the engine's own tax comment already assumed: UB's dividend is described as
  // "paid net of Polish tax… while a future sale of the business is still a normal capital gain
  // at the full rate" — a US capital gain, which is measured in USD.
  const baseValuesUSDSeries = new Array(yearsCount).fill(hasValuation ? (module.BaseValueUSD ?? 0) : 0);
  const realizedGainUSD = new Array(yearsCount).fill(0);
  // The module's OWN acquisition rate, not the scenario assumption. Falls back to the assumption
  // only when no USD twin is stored (a USD module, where both are 1).
  const acquisitionRate = (module.BaseValueUSD ?? 0) !== 0
    ? (module.BaseValue ?? 0) / (module.BaseValueUSD ?? 1)
    : (fxrates[0] || 1);

  // ── THE BALANCE PATH — valuation modules only ──────────────────────────────────────
  if (hasValuation) {
    // Investment transactions. Periodic entries expand from Date to DateEnd (or the horizon).
    if (Array.isArray(module.Invest)) {
      for (const entry of module.Invest) {
        if (!entry || !entry.Date || entry.Amount == null) continue;
        const startIdx = new Date(entry.Date).getFullYear() - startyear;
        if (entry.Flag === "Periodic") {
          const endYear = entry.DateEnd ? new Date(entry.DateEnd).getFullYear() : endyear;
          const endIdx = Math.min(endYear - startyear, yearsCount - 1);
          for (let j = Math.max(0, startIdx); j <= endIdx; j++) {
            investValues[j] += entry.Amount;
          }
        } else {
          if (startIdx >= 0 && startIdx < yearsCount) investValues[startIdx] = entry.Amount;
        }
      }
    }

    // Disposals, same expansion rules.
    if (Array.isArray(module.Dispose)) {
      for (const entry of module.Dispose) {
        if (!entry || !entry.Date || entry.Amount == null) continue;
        const startIdx = new Date(entry.Date).getFullYear() - startyear;
        if (entry.Flag === "Periodic") {
          const endYear = entry.DateEnd ? new Date(entry.DateEnd).getFullYear() : endyear;
          const endIdx = Math.min(endYear - startyear, yearsCount - 1);
          for (let j = Math.max(0, startIdx); j <= endIdx; j++) {
            disposeValues[j] += -entry.Amount;
          }
        } else if (entry.Flag !== "Full") {
          if (startIdx >= 0 && startIdx < yearsCount) disposeValues[startIdx] = -entry.Amount;
        }
      }
    }

    // Apply base year (idx 0) invest/dispose to starting values
    if (investValues[0] !== 0 || disposeValues[0] !== 0) {
      const origMarket = marketValues[0];
      const origBase = baseValues[0];
      // Cap dispose so market value cannot go negative
      const availableMarket = origMarket + investValues[0];
      if (disposeValues[0] < -availableMarket && availableMarket > 0) {
        disposeValues[0] = -availableMarket;
      } else if (availableMarket <= 0) {
        disposeValues[0] = 0;
      }
      const safeDisposeAdj = origMarket === 0 ? 0 : (disposeValues[0] * origBase) / origMarket;
      baseValues[0] = origBase + investValues[0] + safeDisposeAdj;
      marketValues[0] = origMarket + investValues[0] + disposeValues[0];
      realizedGainValues[0] = -disposeValues[0] + (origMarket === 0 ? 0 : (disposeValues[0] * origBase) / origMarket);

      // CR076 D3 — the USD twin. The released FRACTION is currency-independent (both terms are
      // LC), so it applies unchanged to the USD basis. Index 0 is the module's base-date year, so
      // it converts at the acquisition rate, not at a scenario assumption.
      const origBaseUSD = module.BaseValueUSD ?? 0;
      const releasedFrac0 = origMarket === 0 ? 0 : disposeValues[0] / origMarket;
      baseValuesUSDSeries[0] = origBaseUSD + investValues[0] / acquisitionRate + releasedFrac0 * origBaseUSD;
      realizedGainUSD[0] = -disposeValues[0] / acquisitionRate + releasedFrac0 * origBaseUSD;
    }

    for (let i = 1; i < yearsCount; i++) {
      unrealizedGainValues[i] = marketValues[i - 1] * (growthValues[i] / 100);

      const prevMarket = marketValues[i - 1];
      const prevBase = baseValues[i - 1];

      // Cap dispose so market value cannot go negative
      const availableMarket = prevMarket + unrealizedGainValues[i] + investValues[i];
      if (disposeValues[i] < -availableMarket && availableMarket > 0) {
        disposeValues[i] = -availableMarket;
      } else if (availableMarket <= 0) {
        disposeValues[i] = 0;
      }

      const safeDisposeAdjustment = prevMarket === 0 ? 0 : (disposeValues[i] * prevBase) / prevMarket;

      baseValues[i] = prevBase + investValues[i] + safeDisposeAdjustment;
      marketValues[i] = prevMarket + unrealizedGainValues[i] + investValues[i] + disposeValues[i];
      realizedGainValues[i] = -disposeValues[i] + (prevMarket === 0 ? 0 : (disposeValues[i] * prevBase) / prevMarket);

      // CR076 D3 — the USD twin, same recurrence. A contribution enters the basis at the rate of
      // the year it is MADE (that is its acquisition cost); proceeds leave at the sale year's
      // rate. The difference between the two is the FX gain, and it now lands in the gain rather
      // than silently rewriting history.
      const prevBaseUSD = baseValuesUSDSeries[i - 1];
      const rateHere = fxrates[i] || 1;
      const releasedFrac = prevMarket === 0 ? 0 : disposeValues[i] / prevMarket;
      baseValuesUSDSeries[i] = prevBaseUSD + investValues[i] / rateHere + releasedFrac * prevBaseUSD;
      realizedGainUSD[i] = -disposeValues[i] / rateHere + releasedFrac * prevBaseUSD;
    }
  }

  // CR041: ownership start — a module acquired mid-plan (base MV 0, value arriving via a
  // later Invest transfer) must not generate amount-based expense/income before acquisition.
  // Computed before Full disposals zero the series, so a same-year buy+dispose still
  // registers its acquisition year. 0 = owned from module start; -1 = never owned.
  //
  // CR069: a FLOW module is pinned to 0 (always "owned"). It has no acquisition to gate on,
  // and `findIndex` over an all-zero market value would return -1 — "never owned" — which
  // would zero every stream on it. Pinned by SKIPPING the gate, never by faking an
  // acquisition index, because index 0 is also the condition the base-year income tax below
  // keys on and a flow module must not acquire that tax.
  const baseOwned = (module.MarketValue ?? 0) !== 0;
  const acquisitionIdx = hasValuation ? (baseOwned ? 0 : marketValues.findIndex((v) => v !== 0)) : 0;

  // Handle "Full" disposals (valuation only — a flow module has nothing to dispose of)
  if (hasValuation && Array.isArray(module.Dispose)) {
    for (const entry of module.Dispose) {
      if (entry.Flag != "Full") continue;
      const idx = new Date(entry.Date).getFullYear() - startyear;
      if (idx >= 0 && idx < yearsCount) {
        // For base year (idx 0), use original module values as "previous"
        const prevMV = idx === 0 ? (module.MarketValue ?? 0) : marketValues[idx - 1];
        // A positive Amount is the owner's SALE PRICE and overrides the modelled value; blank
        // or 0 (every Full row before this) sells at prior MV + half the sale year's growth.
        // The gap between price and prior MV is booked as the sale year's revaluation, so the
        // MV roll still closes to zero and the gain below follows the price.
        const price = Number(entry.Amount);
        if (Number.isFinite(price) && price > 0) {
          unrealizedGainValues[idx] = price - prevMV;
        } else {
          unrealizedGainValues[idx] = idx === 0 ? 0 : (marketValues[idx] - prevMV) / 2;
        }
        disposeValues[idx] = -prevMV - unrealizedGainValues[idx];
        realizedGainValues[idx] = -disposeValues[idx] - baseValues[idx];
        // CR076 D3 — the USD twin: everything left is sold, so the whole remaining USD basis is
        // released. Proceeds convert at the SALE year's rate; the basis keeps its acquisition
        // rate. Computed before `baseValuesUSDSeries[idx]` is zeroed, exactly as the LC line
        // above uses `baseValues[idx]` before zeroing it.
        realizedGainUSD[idx] = -disposeValues[idx] / (fxrates[idx] || 1) - baseValuesUSDSeries[idx];
        baseValuesUSDSeries[idx] = 0;
        baseValues[idx] = 0;
        marketValues[idx] = 0;
        for (let j = idx + 1; j < yearsCount; j++) {
          baseValues[j] = 0;
          baseValuesUSDSeries[j] = 0;   // CR076 D3 — nothing left to hold a basis in either currency
          marketValues[j] = 0;
          unrealizedGainValues[j] = 0;
          growthValues[j] = 0;
        }
      }
    }
  }

  // ── CR078 — the selling cost on a disposal ─────────────────────────────────────────
  //
  // A selling cost (agent commission, transfer tax, legal, broker) REDUCES THE AMOUNT REALIZED.
  // It is not an operating expense, so it does not belong on the P&L beside `Property Costs` —
  // it comes off the cash received AND off the taxable gain. Netting only the first would have
  // the plan pay tax on money it never received, which is the likely implementation error here
  // and the reason it is stated before the code.
  //
  // Computed AFTER the recurrence and the Full-disposal branch, because only then are
  // `disposeValues` final: the partial branch caps them against available market value, and the
  // Full branch replaces them outright with `−prevMV − halfYearGrowth`. Reading a percentage off
  // `entry.Amount` instead would miss both.
  //
  // Per ROW, so `CVC Fund VIII`/`IX`'s capital returns can stay at zero while a property sale
  // carries 3–6%. NULL means "no cost modelled" and contributes nothing — the migration keeps
  // that distinct from a typed 0%.
  const disposalCostValues = new Array(yearsCount).fill(0);
  if (hasValuation && Array.isArray(module.Dispose)) {
    const pctByIdx = new Map();
    for (const entry of module.Dispose) {
      if (!entry || entry.CostPct == null) continue;
      const pct = Number(entry.CostPct);
      if (!Number.isFinite(pct) || pct <= 0) continue;
      const idx = new Date(entry.Date).getFullYear() - startyear;
      if (entry.Flag === 'Periodic') {
        const endYr = entry.DateEnd ? new Date(entry.DateEnd).getFullYear() : endyear;
        const endIdx = Math.min(endYr - startyear, yearsCount - 1);
        for (let j = Math.max(0, idx); j <= endIdx; j++) pctByIdx.set(j, pct);
      } else if (idx >= 0 && idx < yearsCount) {
        pctByIdx.set(idx, pct);
      }
    }
    for (const [idx, pct] of pctByIdx) {
      // `disposeValues` is NEGATIVE when selling, so gross proceeds is its negation. A year with
      // no disposal (or a net purchase) yields nothing, which is what `> 0` guards.
      const gross = -disposeValues[idx];
      if (gross > 0) disposalCostValues[idx] = gross * (pct / 100);
    }
    // The gain falls with the proceeds. In local currency here; the USD-functional twin below.
    for (let i = 0; i < yearsCount; i++) {
      if (disposalCostValues[i] !== 0) {
        realizedGainValues[i] -= disposalCostValues[i];
        realizedGainUSD[i] -= disposalCostValues[i] / (fxrates[i] || 1);
      }
    }
  }

  // ── THE STREAMS ────────────────────────────────────────────────────────────────────
  //
  // One evaluator, one loop. What used to be ~180 lines of two near-parallel blocks (plus a
  // third file for inc/exp items) is a call per stream, because a stream is now a row rather
  // than a naming convention over column pairs.
  const loanRate = module.LoanRate != null ? Number(module.LoanRate) : null;
  const isLoan = loanRate != null && Number.isFinite(loanRate);
  const streams = Array.isArray(module.Streams) ? module.Streams : [];

  const streamCtx = {
    startyear, endyear, yearsCount, periodStart, inflationSeries, inflationLen,
    marketValues, baseMarketValue: module.MarketValue ?? 0, loanRate,
  };

  /** Per-stream computed series, in LC and signed, ready to post to its own line. */
  const computed = [];

  for (const stream of streams) {
    const series = computeStreamSeries(stream, streamCtx);
    const isDerived = (stream.mode || 'amount') === 'derived';
    const isAmountMode = (stream.mode || 'amount') === 'amount';

    // CR046 window. CR062: a loan's window is its own start/end dates expressed through the
    // balance path, so a window on top can only corrupt it — measured on the real builder, an
    // expense window on a loan turns 25,625…32,002 into a plausible-looking series that is
    // simply wrong. The backfill nulls those columns on a derived stream; this defends the
    // engine against a row that acquires them by any other path.
    const halvedByWindow = isDerived
      ? new Set()
      : applyStreamWindow(series, stream, startyear, yearsCount);

    // CR041 ownership gate — AMOUNT-DRIVEN streams on a VALUATION module only.
    //
    // Genuinely MV-driven streams (yield, a loan's interest, and pct_of_value WITH a base
    // market value) already scale with market value: pre-purchase the average MV is 0 and the
    // acquisition year averages to half, so gating them would halve a year twice.
    //
    // `pct_of_value` is the subtle one, and the old builder said so in a comment this rewrite
    // dropped: `acquisitionIdx !== 0` implies the base MV WAS 0, which puts the stream on the
    // inflation-compounding fallback — not MV-driven at all — so it must gate exactly like an
    // amount stream. Without this a mid-plan acquisition charges its full cost in the years
    // before it owned anything. No live row (0 pct_of_value streams), which is why only the
    // reading caught it.
    const gateable = isAmountMode
      || ((stream.mode === 'pct_of_value') && !(module.MarketValue ?? 0));
    if (hasValuation && acquisitionIdx !== 0 && gateable) {
      for (let i = 0; i < yearsCount; i++) {
        if (acquisitionIdx === -1 || i < acquisitionIdx) {
          series[i] = 0;
        } else if (i === acquisitionIdx && !halvedByWindow.has(i)) {
          // Don't halve a year the CR046 window already halved — that would leave 25%.
          series[i] /= 2;
        }
      }
    }

    // A Full disposal takes the streams with it: half in the sale year, nothing after.
    if (hasValuation && Array.isArray(module.Dispose)) {
      for (const entry of module.Dispose) {
        if (entry.Flag !== "Full") continue;
        const dispIdx = new Date(entry.Date).getFullYear() - startyear;
        if (dispIdx >= 0 && dispIdx < yearsCount) {
          if (dispIdx === 0) {
            // Base year disposal: base year stays as budget, zero all forecast years
            for (let j = 1; j < yearsCount; j++) series[j] = 0;
          } else {
            // CR076 D5 — halve the sale year ONCE, and only for streams that are not already
            // half by construction. Two ways this was over-halving:
            //
            //  (a) the CR046 WINDOW may have halved this same index already. The acquisition
            //      gate 20 lines up guards against exactly that (`!halvedByWindow.has(i)`, with
            //      a comment saying "that would leave 25%"); this path did not. `Sarasota House`
            //      carries a 45,000 expense windowed to 2048-07-01 AND a Full disposal on the
            //      same date, and its 2048 Property Costs came out at 19,368 against an honest
            //      half-year of 38,736.
            //
            //  (b) an MV-DRIVEN stream (yield, a loan's derived interest, `pct_of_value` with a
            //      base market value) is already halved: the Full-disposal block above sets
            //      `marketValues[dispIdx] = 0`, and a yield is `avg(mv[i], mv[i-1]) × rate`, so
            //      the average IS the half-year figure. Halving again leaves a QUARTER year —
            //      `CVC Fund VIII` paid 2,977.77 EUR in its 2033 sale year against ~6,011.
            //      This is the same reasoning the ownership gate states for the acquisition side;
            //      `gateable` is reused so the two sides cannot drift apart.
            if (gateable && !halvedByWindow.has(dispIdx)) {
              series[dispIdx] = series[dispIdx] / 2;
            }
            for (let j = dispIdx + 1; j < yearsCount; j++) series[j] = 0;
          }
        }
      }
    }

    computed.push({ stream, series });
  }

  // ── TAX ────────────────────────────────────────────────────────────────────────────
  //
  // Two rates, because they are two different taxes (CR047):
  //  - gains  = tax_rate_override ?? scenario rate. A capital gain on disposal.
  //  - income = stream.tax_rate_override ?? tax_rate_override ?? scenario rate.
  //
  // The income override exists for income that arrives ALREADY TAXED elsewhere: United
  // Beverages' dividend is paid net of Polish tax, so the only incremental US tax on it is
  // ~3% — while a future sale of the business is still a normal capital gain at the full
  // rate. NULL falls back, so every existing module is byte-identical. 0 is a real rate
  // (income taxed at nothing), not "unset" — hence the `!= null` checks.
  const taxValues = new Array(yearsCount).fill(0);
  // Taxes that are natively USD, kept apart from `taxValues` (local currency) and combined at
  // the frame boundary below:
  //   CR076 D3 — capital-gains tax, because a US person's gain is measured in USD against a
  //              basis fixed at acquisition.
  //   CR076 D4 — the base year's income tax, because the base year's income is the BUDGET and
  //              `base_amount` is already USD.
  // Forecast-year income tax stays in `taxValues`: it is earned and taxed in its own currency
  // year by year, which is what the stream-level override exists for.
  const usdTaxValues = new Array(yearsCount).fill(0);
  const scenarioRate = Number(scenario?.TaxRate ?? 0);
  const gainsRate = module.tax_rate_override != null ? Number(module.tax_rate_override) : scenarioRate;
  const gainsFactor = Number.isFinite(gainsRate) ? -gainsRate / 100 : 0;

  const streamIncomeFactor = (stream) => {
    const rate = stream.tax_rate_override != null
      ? Number(stream.tax_rate_override)
      : gainsRate;
    return Number.isFinite(rate) ? -rate / 100 : 0;
  };

  // Tax on the BASE YEAR's typed income, deferred to Period 1.
  //
  // This is the one place the two old builders genuinely diverged, and it is keyed on
  // `has_valuation` for exactly that reason: fcbuilder-module booked it whenever
  // `absIncomeAmount > 0 && acquisitionIdx === 0`, with NO yield-mode guard — so it fires on
  // an amount-mode module AND on the dead typed amounts of the three yield-mode ones
  // (CVC Fund VIII, Fidelity Stocks, Fidelity Fixed Income). fcbuilder-incexp had no such
  // block at all, taxing forecast years only. A converted flow item with positive income
  // (`Total Salary`, 3,786) must therefore NOT acquire it, or the gate fails.
  //
  // It is also why the backfill keeps a yield stream's typed amount instead of dropping it:
  // the amount is dead to the projection and live to this block.
  if (hasValuation && acquisitionIdx === 0) {
    for (const { stream } of computed) {
      if (stream.direction !== 'income') continue;
      const amount = Math.abs(parseFloat(stream.amount) || 0);
      if (!(amount > 0)) continue;
      const incomeFactor = streamIncomeFactor(stream);
      if (incomeFactor === 0) continue;

      // CR046: skipped when the income window has not opened by the base year — rent that
      // starts in 2030 earns nothing in the base year, so there is nothing to tax.
      const from = yearIndex(stream.start_date, startyear);
      const to = yearIndex(stream.end_date, startyear);
      const baseYearInWindow = (from == null || from <= 0) && (to == null || to >= 0);
      if (!baseYearInWindow) continue;

      const period1Idx = periodStart - startyear;
      if (period1Idx >= 0 && period1Idx < yearsCount) {
        // Tax what the base year actually EARNED: the full amount, halved when the window
        // opens or closes in the base year itself (the July-1 half year).
        const halvesBaseYear = from === 0 || to === 0;
        const halve = halvesBaseYear ? 0.5 : 1;

        // CR076 D4 — the base year's income is the BUDGET (CR075), so tax the budget.
        //
        // This taxed `stream.amount`, the TYPED figure, which CR075 stopped using as the base
        // year's income. `UB Income` carries 500,000 PLN typed — 128,205 USD at 3.9 — against a
        // 2026 budget of 192,266 USD, so the income and the tax on it came from different
        // sources: exactly the divergence CR075 §1 named and only half closed. 14,734 of tax
        // at 23%. (`Barkeria Income` agrees either way, at 66,799 — but only because its budget
        // was derived from the typed amount in the first place.)
        //
        // The budget is USD (`base_amount`, at the budget's own recorded rates), so this tax is
        // accumulated in USD alongside the gains tax rather than converted out of LC.
        // Apportioned by claimant count because the budget is per LINE and this is per STREAM.
        const line = stream.lineName;
        const budgetMap = scenario?.BaseYearBudgetByLine;
        const budgetUSD = line && budgetMap && budgetMap[line] != null
          ? Math.abs(Number(budgetMap[line]) || 0)
          : null;

        if (budgetUSD != null && budgetUSD > 0) {
          const claimants = Math.max(1, Number(scenario?.BaseYearIncomeClaimants?.[line]) || 1);
          usdTaxValues[period1Idx] += incomeFactor * (budgetUSD / claimants) * halve;
        } else {
          // No budget on this line: fall back to the typed amount, as before. R9 already
          // reports a module implying base-year money the budget does not carry, so the gap
          // is visible rather than silently untaxed.
          taxValues[period1Idx] += incomeFactor * amount * halve;
        }
      }
    }
  }

  // Tax deferred by one year — US tax is paid the year after the income or the gain.
  //
  // CR076 D3 — the CAPITAL-GAINS tax is now computed on the USD-functional gain, while INCOME tax
  // stays in local currency and converts with the rest of the stream.
  //
  // They are genuinely different: income is earned and taxed in its own currency year by year
  // (and the stream override exists precisely because it arrives already taxed there), whereas a
  // US person's capital gain is measured in USD against a basis fixed at acquisition. Taxing the
  // LC gain and converting it — as this did — charges tax on an FX movement that is never booked
  // as a gain anywhere, because there is no FX gain/loss line in the model.
  //
  // The USD taxes are folded back into the LC `taxValues` at the paying year's rate, so the
  // local-currency audit column stays complete and the two rows describe the same payment.
  for (let i = 0; i < yearsCount; i++) {
    const targetIdx = i + 1 < yearsCount ? i + 1 : i;

    let incomeTaxLC = 0;
    for (const { stream, series } of computed) {
      if (stream.direction !== 'income') continue;
      if (series[i] > 0) incomeTaxLC += streamIncomeFactor(stream) * series[i];
    }
    if (incomeTaxLC !== 0) taxValues[targetIdx] += incomeTaxLC;

    if (gainsFactor !== 0 && realizedGainUSD[i] > 0) {
      usdTaxValues[targetIdx] += gainsFactor * realizedGainUSD[i];
    }
  }

  // ── FRAME ──────────────────────────────────────────────────────────────────────────

  // Convert LC to USD
  const toUSD = (series) => series.map((v, i) => v / (fxrates[i] || 1));
  // CR076 D3 — the basis and the realized gain are ALREADY in USD, carried at the acquisition
  // rate through the recurrence above. They must NOT be re-derived from their LC twins here:
  // that is precisely the restatement that lost 224,603 of `United Beverages`' basis.
  const baseValuesUSD = baseValuesUSDSeries;
  const realizedGainValuesUSD = realizedGainUSD;
  const marketValuesUSD = marketValues.map((v, i) => v / (fxrates[i] || 1));
  const investValuesUSD = toUSD(investValues);
  const disposeValuesUSD = toUSD(disposeValues);
  const unrealizedGainValuesUSD = toUSD(unrealizedGainValues);
  // Income tax converts with the income it is charged on; the gains tax is already USD.
  const taxValuesUSD = toUSD(taxValues).map((v, i) => v + usdTaxValues[i]);
  // Keep the local-currency audit column complete: the gains tax expressed at the paying year's
  // rate, so the LC and USD tax rows describe the same payment.
  for (let i = 0; i < yearsCount; i++) taxValues[i] += usdTaxValues[i] * (fxrates[i] || 1);

  // Every stream is converted BEFORE the base-year FX override below, because that override
  // REPLACES `fxrates[0]` with the module's own stored implied rate. The old builder converted
  // income/expense/tax first for exactly this reason; doing it after would convert index 0 at a
  // different rate than the engine has always used. Invisible while every module's `base_date`
  // precedes `PeriodStart` (index 0 is then dropped on write), and wrong the day one does not.
  const streamsUSD = computed.map(({ stream, series }) => ({ stream, usd: toUSD(series) }));

  if (hasValuation) {
    // CR076 D3 — `baseValuesUSD[0]` is NO LONGER overridden here. It used to be pinned to the
    // stored `BaseValueUSD` because the map above had just restated it at the assumption rate;
    // now the recurrence carries it at the acquisition rate from the start, so the pin is
    // redundant when nothing happens in the base year (the two are identical) and WRONG when
    // something does — it would discard a base-year contribution or disposal.
    marketValuesUSD[0] = module.MarketValueUSD ?? 0;
    fxrates[0] = baseValuesUSD[0] !== 0 ? baseValues[0] / baseValuesUSD[0] : 1;
  }

  // Clear and populate df_categories
  const dfCategoryValues = df_categories.values;
  for (let i = 0; i < dfCategoryValues.length; i++) {
    dfCategoryValues[i].fill(0);
  }

  // CR078 — the selling cost leaves with the sale. `-dispose` is the GROSS proceeds, so netting
  // the cost here is what actually reduces the cash the sweep receives; the matching reduction in
  // the taxable gain happened above. Both halves, or the plan is taxed on money it never got.
  const disposalCostValuesUSD = toUSD(disposalCostValues);
  const transferValues = disposeValuesUSD.map(
    (dispose, idx) => -dispose - investValuesUSD[idx] - disposalCostValuesUSD[idx]
  );

  if (hasValuation) {
    writeValuesToCategoryRow(
      df_categories.index.indexOf(module.Account), df_categories, marketValuesUSD, startyear
    );
    writeValuesToCategoryRow(
      df_categories.index.indexOf("Transfer - Bank"), df_categories, transferValues, startyear
    );
  }

  // Each stream posts to its OWN line — and ADDS rather than overwrites, because two streams
  // may legitimately share one (CR069 Decision 3: one category frame per module, so exactly
  // one entries row per module/account/year is ever written; the convergence loop's
  // `UPDATE … SET amount = amount + $1` would otherwise apply one delta to two rows).
  for (const { stream, usd } of streamsUSD) {
    const line = stream.lineName;
    if (!line) continue;   // no line = posts nowhere; see roadmap known issue (Sarasota)
    addValuesToCategoryRow(df_categories.index.indexOf(line), df_categories, usd, startyear);
  }

  // A flow item mapped to the Taxes line folds INTO the tax row rather than beside it — the
  // `module.Account === "Taxes"` special case fcbuilder-incexp carried. Keyed on the posting
  // line, which is what that comparison actually resolved to.
  const taxRowValues = taxValuesUSD.slice();
  if (!hasValuation) {
    for (const { stream, usd } of streamsUSD) {
      if (stream.lineName !== "Taxes") continue;
      for (let i = 0; i < taxRowValues.length; i++) taxRowValues[i] += usd[i];
    }
  }
  writeValuesToCategoryRow(df_categories.index.indexOf("Taxes"), df_categories, taxRowValues, startyear);

  // Cash: every stream, plus tax, plus the balance path's transfers.
  //
  // Summed income-first, then expense, then tax, then transfers — the order the old builder
  // used — so a future module with several streams is deterministic rather than dependent on
  // the loader's `ORDER BY direction, id`.
  //
  // An earlier version of this comment claimed the ORDER changed the result via floating-point
  // error, citing a $25K move on `2026 Downside`. That was wrong and is corrected here rather
  // than quietly deleted: IEEE-754 addition is COMMUTATIVE (only associativity fails), and
  // every live module carries exactly one stream, so the loop runs once. The $25K move came
  // from the base-year override defect fixed separately, not from this expression. Determinism
  // is a good enough reason on its own; a false one in a load-bearing comment is not.
  const cashChange = new Array(yearsCount).fill(0);
  for (let i = 0; i < yearsCount; i++) {
    let sum = 0;
    for (const { stream, usd } of streamsUSD) if (stream.direction === 'income') sum += usd[i];
    for (const { stream, usd } of streamsUSD) if (stream.direction !== 'income') sum += usd[i];
    sum += taxValuesUSD[i];
    if (hasValuation) sum += transferValues[i];
    cashChange[i] = sum;
  }
  writeValuesToCategoryRow(df_categories.index.indexOf("Bank Accounts"), df_categories, cashChange, startyear);

  // ── AUDIT FRAMES ───────────────────────────────────────────────────────────────────
  const auditCols = {
    FX: fxrates, GrowthPct: growthValues,
    BaseValue: baseValues, MarketValue: marketValues,
    UnrealizedGain: unrealizedGainValues, RealizedGain: realizedGainValues,
    Invest: investValues, Dispose: disposeValues,
  };
  const auditColsUSD = {
    FX: fxrates, GrowthPct: growthValues,
    BaseValueUSD: baseValuesUSD, marketValuesUSD: marketValuesUSD,
    UnrealizedGain: unrealizedGainValuesUSD, RealizedGain: realizedGainValuesUSD,
    Invest: investValuesUSD, Dispose: disposeValuesUSD,
    // CR078 — the gross → net bridge the owner asked to SEE. Netted in the numbers, visible here.
    DisposalCost: disposalCostValuesUSD,
  };
  // One column per stream, labelled by its line — so the audit trail names what it posts to.
  // De-duplicated, since two streams may share a line and a frame cannot carry a repeated key.
  const usedLabels = new Set();
  for (const { stream, usd } of streamsUSD) {
    let label = stream.lineName || (stream.direction === 'income' ? 'Income' : 'Expense');
    while (usedLabels.has(label)) label += '_';
    usedLabels.add(label);
    const lc = computed.find((c) => c.stream === stream).series;
    auditCols[label] = lc;
    auditColsUSD[label] = usd;
  }
  auditCols.Tax = taxValues;
  auditColsUSD.Tax = taxValuesUSD;

  const df_module_LC = LabelFrame.fromColumns(auditCols, { index: yearsArr });
  const df_module_USD = LabelFrame.fromColumns(auditColsUSD, { index: yearsArr });

  return {
    moduleName: module?.Name,
    account: module?.Account,
    entries: buildFcEntriesPayload(df_categories, scenarioId, module?.Name, module?.Comment),
    audit: { dfModuleLC: df_module_LC, dfModuleUSD: df_module_USD, dfCategories: df_categories },
    // CR076 D6 — what this module realized, exposed so the SCENARIO can net gains against
    // losses within a year. It cannot be done here: `computeModule` is per-module and pure, and
    // an offset is by definition a fact about two modules at once. Reported in USD at the
    // module's own gains rate, so the caller can bucket by rate without re-deriving either.
    gains: hasValuation
      ? { startyear, realizedGainUSD: realizedGainUSD.slice(), gainsRatePct: gainsRate }
      : null,
  };
}

/**
 * Compatibility wrapper preserving the historical compute + audit-CSV + insert
 * flow in one call (tests and any external caller); index.js now stages these
 * itself via computeModule.
 */
async function processModule(module, scenario, df_assumptions, df_categories, categories, years, db, scenarioId) {
  const computed = computeModule(module, scenario, df_assumptions, df_categories, categories, years, scenarioId);
  writeAuditTrail(computed.audit.dfModuleLC, computed.audit.dfModuleUSD, computed.audit.dfCategories, scenario, module);
  const inserted = await insertModuleEntries(db, computed.entries);
  return {
    moduleName: computed.moduleName,
    account: computed.account,
    entriesCount: inserted.length,
  };
}

module.exports = { processModule, computeModule, writeAuditTrail };
