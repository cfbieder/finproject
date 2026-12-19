---
name: sprint-setup
description: Group all open work — open and partly shipped CRs, roadmap items, watch items, parked triggers, studies and ideas the owner has raised — into named sprints, each with an objective, a deliverable, a state and the work it covers, and write them to docs/current/sprints.md after the owner approves. Re-running keeps approved names, adds new work and closes finished sprints. Feeds /sprint-status. Use when the user types /sprint-setup, /sprint-setup add <idea>, or asks to "group the open work into sprints", "set up sprints", "add a sprint for …".
---

# /sprint-setup — group open work into named sprints

CR numbers get lost over time; a name the owner chose does not. A **sprint** is open work grouped
under one objective the owner could say out loud, with a **deliverable**: what exists when it is
done. This skill builds and maintains the registry, `docs/current/sprints.md`, which
`/sprint-status` reads.

- `/sprint-setup`: inventory everything open and propose the full grouping. On a re-run, it updates
  the existing registry instead of starting over.
- `/sprint-setup add <idea>`: propose one new sprint for an idea or request, leaving the rest alone.
- `/sprint-setup assign <item> to <sprint>`: place one roadmap item, follow-up or CR increment in an
  existing sprint, in *Upkeep* or in *Backlog*, or move it between them. That is one edit to
  `sprints.md`, plus the follow-up's `sprint:` field; no inventory and no table. Confirm it with the
  owner in one line, unless the owner named both the item and the sprint. Then run the coverage
  check (Phase 4).

**It writes only after the owner approves the grouping.** It changes no code and deploys nothing.

## Phase 1 — inventory (read-only)

Collect every open item. Derive from the files, never from memory:

| source | what to take |
|---|---|
| `docs/current/sprints.md` | the existing sprints: **their names are owner-approved — keep them** |
| `docs/cr/README.md` | every row not shipped or closed, plus every shipped row whose status names an increment still to come |
| each of those CR docs | the remaining increments, and each one's trigger or blocker |
| `docs/current/project-roadmap.md` | Now / In flight / Next items; watch items; parked items with triggers. Past ~500 lines, list the open items first (`grep -nE '^\s*- \[( \|~)\]'`) and read each one's span, rather than reading top to bottom |
| `docs/current/status.md` | Next, watch items |
| `docs/current/follow-ups.md`, if the project keeps one | items waiting on the operator; each open item's id goes in the *Covers* of exactly one sprint, or Upkeep, and that name in the line's `sprint:` field |
| study or analysis design docs the project keeps | open studies and their next step |
| `docs/sprints/*.md` | sprint briefs: ideas recorded before any CR |
| this conversation | ideas the owner has named but not yet recorded; ask before recording one |

Leave the backlog where it is. *Later / ideas* and *Known issues* items nobody is working on are not
sprints.

## Phase 2 — group

1. **Classify each item:**
   - **sprint work**: it has an output someone will use;
   - **standing**: a watch item, a parked trigger or a recurring task. These go to one *Upkeep*
     list, which never finishes;
   - **backlog**: it stays in the roadmap.
2. **Group sprint work by shared objective,** one outcome per sprint. Two finish lines mean two
   sprints. Each CR **increment** sits in exactly one sprint, so a CR may be split across sprints
   by increment.
3. **Name each sprint** in 1–3 plain words from the owner's own vocabulary. No CR numbers. Keep
   existing names. Never rename an approved sprint without asking.
4. **For each sprint, write:**
   - **Objective:** 2–3 lines, in plain words: what the owner gets and why it matters.
   - **Deliverable:** a numbered list of concrete, checkable outputs: a screen, a study result,
     a rule, a retired page. "Done" must be recognisable from this list alone.
   - **State:** `active` / `ready` / `waiting` (and on what: a date, data, an owner action, a
     trigger) / `idea` / `done`, with the evidence in a few words.
   - **Covers:** every CR increment, roadmap item, follow-up id, study and brief, each with a
     one-clause description. **Quote a roadmap item's title** in curly quotes, “like this”, or a
     distinctive prefix of it ending in `…`. Never cite a line number: it goes stale at the next
     insertion above it.
   - **Brief** (optional): `docs/sprints/<kebab-name>.md` for material that predates any CR, such
     as research the owner pasted or a first evaluation. When the sprint's first CR is written, the
     design moves there.
5. **Re-run housekeeping:**
   - a sprint whose deliverable is fully done → `done`, moved to a *Done* section that links the CR
     index (no dates);
   - new open work → into an existing sprint, or a proposed new one;
   - an item that vanished from the sources without shipping → ask, never drop it silently;
   - a *Covers* entry citing a line number → rewrite it as a title quote;
   - every open roadmap item in no sprint and not Upkeep → *Backlog*.

## Phase 3 — propose, then ask

Present one table, ordered active, ready, waiting, idea, then Upkeep:

| # | Sprint | Objective | Deliverable | Covers | State |
|---|---|---|---|---|---|

Then **one** approval question in the question protocol's form:
- **A** approve as shown;
- **B** approve with changes (rename, merge, split, reword a deliverable);
- **C** a named alternative grouping, if a real one exists.

Give your recommendation and its reason. Stay on the question until it is resolved. A change the
owner asks for is applied and the table re-shown only if the change was structural.

## Phase 4 — write

1. Write `docs/current/sprints.md`:
   - a header saying what the file is, that `/sprint-setup` writes it and `/sprint-status` reads
     it, and that ship dates live only in the CR index;
   - `**Set up:** <date>` in the project's timezone, and the order rule;
   - one `## <Name>` section per sprint with the fields above, in order;
   - *Upkeep* after the sprints, under a rule, then *Backlog*: every other open roadmap item,
     quoted by title and grouped by roadmap section. Listing it lets the coverage check tell new,
     unassigned work from known backlog;
   - file-relative links, each checked to resolve.
2. Write any new brief under `docs/sprints/`.
3. Point the living docs at the registry, surgically:
   - `status.md`'s *Next* names the active sprint and links the registry, within the headline caps
     (`follow-ups-standard.md`: at most 3 `Next` lines, ≤ 100 chars each);
   - the roadmap's *Next* gets a one-line pointer;
   - each CR doc a sprint covers gets a `**Sprint:** <Name>` tag beside its status line;
   - each open follow-up gets ` · sprint: <Name>` (or `Upkeep`) before its ` — ` (`follow-ups-standard.md`).
4. Run `python3 Scripts/sprint-coverage.py` (copied from the pack's `templates/scripts/`). It must
   end `0 problem(s)`: every open roadmap item is quoted somewhere, and every quote matches exactly
   one item.
5. Commit only if the owner asks or the session is closing, by explicit pathspec:
   `git commit -m "<msg>" -- <paths>`, then `git show HEAD --name-status` to confirm only those landed.

## Hard rules

- ⛔ Write nothing until the owner approves the grouping.
- ⛔ Never restate a ship date or version. Link the CR index.
- ⛔ Never rename or drop an owner-approved sprint without asking.
- ⚠️ Every CR named carries a one-clause description.
- ⚠️ Every open roadmap item sits in a sprint, in *Upkeep* or in *Backlog*, named by its title.
- ⚠️ A sprint without a checkable deliverable is a theme, not a sprint. Sharpen it or move its
  items to Upkeep or the backlog.
