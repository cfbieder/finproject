-- 095 — CR107 P1: the remembered offset category.
--
-- WHY. A reconcile gap that is income or expense (Tradier's option income, a Wise
-- interest gap the yield guard refuses) is booked as an ordinary transaction to a
-- category the owner chooses — `source = 'reconcile_adjust'`. The answer is the
-- same every month for a given account, so the last category chosen is
-- remembered here and pre-fills the picker (owner decision, CR107 §8 Q1).
--
-- Categories are rows of `accounts` (migration 021), so the FK is to accounts(id).
-- ON DELETE SET NULL: deleting a category must not delete the account that
-- remembered it. Additive and nullable — no backfill; running code that does not
-- know the column is unaffected (deploy order: this file first, then the code).
--
-- Rollback (manual — the runner is forward-only):
--   ALTER TABLE accounts DROP COLUMN IF EXISTS reconcile_offset_category_id;

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS reconcile_offset_category_id INTEGER
    REFERENCES accounts(id) ON DELETE SET NULL;
