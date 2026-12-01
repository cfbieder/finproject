/**
 * CR107 P3a — how both reconcile pages SHOW a row's gap. Display only: neither
 * engine nor list changes (owner, 2026-12-01: keep the automatic page's function).
 *
 * The lists carry `drift = fin − statement/bank`. The engines book the opposite,
 * `statement/bank − fin`. Showing drift made Tradier read red (234.00) on a row
 * whose Reconcile books +234 — the figure on screen had the opposite sign to the
 * figure written. So the row now shows the amount that WOULD be booked.
 *
 * Colour means sign (Fin rule): negative red, everything else ink. It used to
 * follow the account's MODE (calibrate red, mtm/accrue grey), which made a
 * positive bank gap red and a negative market gap grey.
 */

/** The amount Reconcile would book: statement/bank − fin, i.e. −drift. */
export function toBook(drift) {
  if (drift == null) return null;
  const v = Math.round(-Number(drift) * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
}

/**
 * The Difference cell's content and class. `fmtNum` renders negatives in
 * parentheses; a positive gets an explicit "+", so the direction never depends
 * on colour alone.
 */
export function differenceDisplay(drift, fmtNum) {
  const v = toBook(drift);
  if (v == null) return { text: "—", className: "" };
  return {
    text: `${v > 0 ? "+" : ""}${fmtNum(v, 2)}`,
    className: v < 0 ? "bfd-danger" : "",
  };
}

export const DIFFERENCE_TITLE =
  "Statement (or bank) minus fin's balance: the amount Reconcile would book. Red when negative.";
