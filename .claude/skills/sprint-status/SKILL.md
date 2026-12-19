---
name: sprint-status
description: Report where each sprint stands — its name, a 2–3 line objective, its deliverable, a 2–3 line status re-derived from the CR docs and code this run, and what comes next. Sprints are named groups of work kept in docs/current/sprints.md (written by /sprint-setup), so work is tracked by a name the owner remembers rather than by CR numbers. Read-only. Use when the user types /sprint-status, /sprint-status <name>, or asks "where is <sprint name>", "how are the sprints going", "sprint status".
---

# /sprint-status — where each sprint stands

The owner tracks work by **sprint name** (e.g. "Strike Study"), not by CR number. This skill
answers, per sprint: **what it is for · what it delivers · where it stands · what comes next.**

**Read-only.** It never edits docs, code or the registry, never commits, migrates or deploys. When
the registry is out of date it says so and points to `/sprint-setup`.

- `/sprint-status`: every sprint, in the short form below.
- `/sprint-status <name>`: one sprint in full (case-insensitive, prefix match is fine).

## Phase 0 — read, then derive; never recall

1. **The registry:** `docs/current/sprints.md`. If it does not exist, say so in one line and stop,
   recommending `/sprint-setup`.
2. **For each sprint, re-derive its state** from the sources its *Covers* line names. The
   registry's *State* is a snapshot from setup, not the truth:

   | to know | read |
   |---|---|
   | what shipped | the CR index (`docs/cr/README.md`) status column, and the CR doc's own increment list |
   | what is in flight | the CR doc's status line · `git log --oneline -15` · `git status --short` |
   | what it waits on | the CR doc's trigger or blocker; the open `follow-ups.md` items its *Covers* names (waiting on the owner); for a dated wait, today's date in the project's timezone |
   | a study or analysis | its design doc's step list, and the job or data it names, checked read-only if the project can be queried |
   | a brief with no CR yet | the brief under `docs/sprints/` |

3. Every claim traces to something read **this run**. If a source can't be read, say the status
   is partial. Never fill the gap from memory or an earlier session.

## Phase 1 — the output

### One sprint (`/sprint-status <name>`)

```
## <Name> · <state: active | ready | waiting | idea | done>

**Objective:** 2–3 lines, plain words: what the owner gets and why it matters.
**Deliverable:** the registry's numbered list, each item ✅ done / 🔨 in progress / ⏳ waiting / ○ not started.
**Status:** 2–3 lines: what is done, what is in flight, what it waits on, derived this run.
**Going forward:**
1. The next step: one line, with who or what it waits on (an owner decision, a date, data, a trigger).
2. …the steps after it, in order, until the deliverable is complete.
```

Then **Details**, only when they change what the owner does next: open owner decisions (named,
one line each), blockers, risks, and the CRs or studies underneath, each with a one-clause gloss.

### Every sprint (`/sprint-status`)

The same block per sprint, cut to: the objective (1–2 lines), the deliverable as a one-line
checklist (`✅ 1 · 🔨 2 · ○ 3`), the status (2 lines) and **Next:** one line. Order: active, ready,
waiting, idea. Standing lists such as *Upkeep* get one line: items due now, or "nothing due".
End with a one-line pointer: `/sprint-status <name>` for any sprint in full.

## Phase 2 — check before posting

1. **Registry drift.** Flag in one closing line, recommending `/sprint-setup`:
   - a sprint whose derived state differs from the registry's;
   - a sprint whose whole deliverable is done but is not marked done;
   - `Scripts/sprint-coverage.py` reports a problem: an open roadmap item in no sprint, Upkeep or
     Backlog (new work nobody assigned), or a quote that matches no item or several. Name the items
     and recommend `/sprint-setup assign`;
   - an open CR, or an open `follow-ups.md` item, that is in no sprint.
2. **Nothing listed as next is already done.** Cross-check against the CR index.
3. **Every CR named carries a one-clause description** of what it is about. A bare number is the
   thing this skill exists to replace.
4. **Links resolve.**

## Hard rules

- ⛔ **Read-only.**
- ⛔ **Never restate a ship date or version.** Link the CR index.
- ⚠️ The sprint's **name** leads every block. CR numbers are the detail underneath.
- ⚠️ Plain words. Explain any term the owner would not use themselves.
