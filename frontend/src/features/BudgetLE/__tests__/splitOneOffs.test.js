import { describe, expect, it } from "vitest";
import { splitOneOffs } from "../splitOneOffs.js";

const row = (categoryId, categoryName, depth, fy) => ({
  categoryId, categoryName, depth, ytdActual: fy, estimateTotal: 0, fyTotal: fy, budgetFy: 0, variance: fy,
});
const totals = { ytdActual: 900, estimateTotal: 0, fyTotal: 900, budgetFy: 0, variance: 900 };

describe("splitOneOffs", () => {
  it("lifts the one-off subtree, nets its ancestors and gives the net before one-offs", () => {
    const rows = [
      row(1, "Income", 0, 2000),
      row(2, "Expense", 0, -1100),
      row(3, "Food", 1, -300),
      row(4, "One-Off Items", 1, -800),
      row(5, "Car Purchase/Sale", 2, -800),
    ];
    const s = splitOneOffs(rows, totals);
    expect(s.main.map((r) => [r.categoryName, r.fyTotal])).toEqual([
      ["Income", 2000], ["Expense", -300], ["Food", -300],
    ]);
    expect(s.lifted.map((r) => [r.categoryName, r.depth])).toEqual([
      ["One-Off Items", 0], ["Car Purchase/Sale", 1],
    ]);
    expect(s.before.fyTotal).toBe(1700);
    // Net before one-offs + one-offs = the final NET.
    expect(s.before.fyTotal + s.lifted[0].fyTotal).toBe(totals.fyTotal);
  });

  it("returns null when there is no one-off category", () => {
    expect(splitOneOffs([row(1, "Income", 0, 900)], totals)).toBeNull();
  });
});
