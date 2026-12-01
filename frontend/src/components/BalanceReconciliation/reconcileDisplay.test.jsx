import { describe, it, expect } from "vitest";
import { toBook, differenceDisplay } from "./reconcileDisplay.jsx";

/**
 * CR107 P3a — the row shows the amount Reconcile would BOOK. Tradier's list drift
 * was −234 (fin 6,488 − statement 6,722) and read red, while Reconcile books +234.
 */
const fmt = (n) => (n < 0 ? `(${Math.abs(n).toFixed(2)})` : n.toFixed(2));

describe("reconcileDisplay", () => {
  it("is the opposite of drift — the booked amount", () => {
    expect(toBook(-234)).toBe(234);
    expect(toBook(4580.01)).toBe(-4580.01);
    expect(toBook(0)).toBe(0);
    expect(Object.is(toBook(0), -0)).toBe(false);
    expect(toBook(null)).toBeNull();
  });

  it("colours by sign only: negative red, everything else ink, with an explicit +", () => {
    expect(differenceDisplay(-234, fmt)).toEqual({ text: "+234.00", className: "" });
    expect(differenceDisplay(360.5, fmt)).toEqual({ text: "(360.50)", className: "bfd-danger" });
    expect(differenceDisplay(0, fmt)).toEqual({ text: "0.00", className: "" });
    expect(differenceDisplay(null, fmt)).toEqual({ text: "—", className: "" });
  });
});
