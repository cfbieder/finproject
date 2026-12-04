import { isOneOffName } from "../../utils/oneOff.js";

const FIELDS = ["ytdActual", "estimateTotal", "fyTotal", "budgetFy", "variance"];

/**
 * One-offs below the line, as on every other P&L (owner, 2026-11-20): each
 * one-off subtree is lifted out of its parent to the top level, its ancestors
 * read before one-offs (the same move as utils/oneOff.js liftOneOffs), and the
 * net before them is returned for its own row. Rows are pre-order with depth.
 */
export function splitOneOffs(rows, totals) {
  const inBlock = new Set();
  const lifted = [];
  const less = new Map(); // ancestor index -> the one-off amounts it carried
  rows.forEach((r, i) => {
    if (inBlock.has(i) || !isOneOffName(r.categoryName)) return;
    let end = i + 1;
    while (end < rows.length && rows[end].depth > r.depth) end += 1;
    for (let k = i; k < end; k += 1) {
      inBlock.add(k);
      lifted.push({ ...rows[k], depth: rows[k].depth - r.depth });
    }
    // Walk back to each ancestor (nearest shallower row, level by level).
    let want = r.depth - 1;
    for (let k = i - 1; k >= 0 && want >= 0; k -= 1) {
      if (rows[k].depth !== want) continue;
      const acc = less.get(k) || Object.fromEntries(FIELDS.map((f) => [f, 0]));
      FIELDS.forEach((f) => { acc[f] += Number(r[f]) || 0; });
      less.set(k, acc);
      want -= 1;
    }
  });
  if (!lifted.length) return null;
  const roots = lifted.filter((r) => r.depth === 0);
  const before = Object.fromEntries(FIELDS.map((f) => [
    f, (Number(totals[f]) || 0) - roots.reduce((t, r) => t + (Number(r[f]) || 0), 0),
  ]));
  const main = rows.flatMap((r, i) => {
    if (inBlock.has(i)) return [];
    const acc = less.get(i);
    if (!acc) return [r];
    return [{ ...r, ...Object.fromEntries(FIELDS.map((f) => [f, (Number(r[f]) || 0) - acc[f]])) }];
  });
  return { main, lifted, before };
}
