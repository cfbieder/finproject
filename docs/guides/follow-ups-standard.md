# Follow-ups and the project headline — the standard every project uses

> Fleet owner: CR-047 (`mon0:~/docs/cr/cr-047-follow-up-actions.md`; this pack copy is self-contained because project
> guests cannot read `mon0`). Parser: `mon0:~/mon1/project-monitor/host/followups.py`. Template:
> [templates/docs/current/follow-ups.md](templates/docs/current/follow-ups.md).
> **Last reviewed 2026-12-18.**

Two small, fixed-format pieces in every project repo, read by Project Monitor and (filtered) by Claude Duet:

1. **`docs/current/follow-ups.md`** — what is waiting on the operator (Chris), one line per item.
2. **A headline block at the top of `docs/current/status.md`** — three fields that say where the project is.

Everything else in a project's docs stays free prose. These two are written by people (and Claude sessions)
but read by a program, so the format below is exact.

**What goes where.** Three places, three questions:

| It is… | It goes in |
|---|---|
| something Chris must do: decide, supply a credential, do a manual step, review, check | `follow-ups.md`, one line. The detail stays in the roadmap item or CR the line links to. |
| what the project does next | the headline's `Next` lines (1–3). With sprints, the first one names the active sprint. |
| work the project will do itself | the roadmap or a CR; with `sprints.md`, grouped under a named sprint. |

A `Next` that cannot move until Chris acts is both: the `Next` says what waits, and the follow-up says
what Chris must do.

---

## 1. The follow-ups file

Only items **waiting on the operator**: a decision, a credential, a manual step, a review, a check after a ship.
A session's own reminders stay on its roadmap.

```
- [ ] <id> · kind: <kind> · raised: <date> [· due: <date>] [· blocks: <text>] · src: <link> [· class: <class>] [· sprint: <name>] — <what Chris must do>
- [x] <id> · kind: <kind> · raised: <date> · closed: <date> · src: <link> — <what it was>
```

Fields are separated by ` · ` (space, middle dot, space); the text follows the first ` — ` (space, em dash, space).

| Field | Rule |
|---|---|
| `id` | `<raised date>-<slug>`, lowercase, e.g. `2026-12-13-escrow-upload`. **Never a counter** — two sessions adding at once must not collide. Unique in the file. |
| `kind` | `decide` · `credential` · `manual` · `review` · `check` |
| `raised` | ISO date, required |
| `due` | ISO date, optional — only when something real expires or is scheduled |
| `closed` | ISO date, required on a ticked `[x]` line |
| `blocks` | optional, ≤ 60 chars: what waits on it |
| `src` | required: relative link to the roadmap item / CR section holding the detail, written from `follow-ups.md` (`project-roadmap.md`, `../cr/cr-012-x.md`) or from `docs/` (`current/project-roadmap.md`). Both pass; Project Monitor shows it as text. |
| `class` | `share` · `internal` (default when omitted) · `restricted`. Only `share` leaves the fleet (the digest, the Duet connector). `restricted`: the page shows id and kind only. Mark `share` only when the text names **no host, address, credential, person or clinic**. |
| `sprint` | optional, ≤ 40 chars: the name of the sprint in `docs/current/sprints.md` the item belongs to (`Upkeep` for the standing list). Project Monitor groups by it. It leaves the fleet only beside `share` text (§5), so the same rule applies: no host, address, credential, person or clinic in it. |
| text | ≤ 120 chars, plain words, starts with a verb. **Never** a secret value, an IP address, or a person's or patient's identifiers. |

**Lifecycle.**
- Close: tick it, add `closed:`. `/close` prunes `[x]` lines closed over 30 days ago.
- `due` passed → shown **overdue**. No `due` and older than 14 days → **stale**.
- An id that disappears without `[x]` is shown once as **deleted, not closed** — tick, don't delete.
- Detail lives in the roadmap item or CR the line links to; the roadmap line ends with `➜ FU <id>`.
- **With sprints** (`docs/current/sprints.md`): each open item belongs to exactly one sprint, or to its
  *Upkeep* list, and that sprint's *Covers* names the item's id. `/sprint-status` reports it as what the sprint
  waits on. Put that sprint's name in the line's `sprint:` field, so Project Monitor can group by it
  (Follow Up Actions → Group: Sprint). Field added 2026-12-18.
- Marking an item done in Project Monitor is advisory ("done by Chris, awaiting project") until the project's next
  session ticks it here.

**What the parser refuses** (each is a violation the conformance check reports): a duplicate id, an id not shaped
`<date>-<slug>`, an unknown `kind` or `class`, an unknown field, a date that is not ISO, a missing `raised:` or
`src:`, a ticked line without `closed:`, text over 120, `blocks` over 60 or `sprint` over 40 chars.

---

## 2. The headline block

At the top of `docs/current/status.md`:

```
<!-- headline -->
- **Phase:** <≤ 80 chars: what the project is doing now>
- **Next:** <≤ 100 chars>
- **Next:** <≤ 100 chars>
- **Prod:** <≤ 80 chars: which release runs where, or "none">
<!-- /headline -->
```

One `Phase`, one to three `Next`, one `Prod`. Nothing else inside the markers. Project Monitor shows this as the
first card on the project page; the rest of `status.md` is shown collapsed. Missing block, a missing field, a field
over its cap or more than three `Next` lines is a violation.

---

## 3. What a project adds to its own instructions

**CLAUDE.md line** (copy as is):

> Follow-ups waiting on Chris live in `docs/current/follow-ups.md` and the project headline at the top of
> `docs/current/status.md`, both in the fleet standard (`mon0:~/docs/guides/follow-ups-standard.md`). Read
> `follow-ups.md` before adding an item; never write a secret, an IP or a person's identifiers into it.

**`/close` step** (add before the commit step):

> 1. Update the headline in `docs/current/status.md` (Phase / Next ×1–3 / Prod, within the caps).
> 2. In `docs/current/follow-ups.md`: add every new item waiting on Chris, tick (`[x]` + `closed:`) every item
>    resolved this session, prune `[x]` lines closed over 30 days ago.
> 3. End the closing message with one line generated from the file: `Waiting on Chris: <text of each open item>`,
>    or `Waiting on Chris: nothing open.`
> 4. Run the self-check (§4) on both files and fix every violation before committing.

---

## 4. Checking a file by hand

On `mon0`:

```
python3 ~/mon1/project-monitor/host/followups.py docs/current/follow-ups.md docs/current/status.md
```

prints the parsed items, the headline and every violation as JSON.

On a project guest, which cannot reach `mon0`: copy the pack's
[`templates/scripts/followups-check.py`](templates/scripts/followups-check.py) (the same parser, pure stdlib)
to the project's `scripts/` and run

```
python3 scripts/followups-check.py docs/current/follow-ups.md docs/current/status.md
```

Both files pass when every `violations` list is empty. Project Monitor and `check-follow-ups-adopted` report
the same violations after the next read.

## 5. What leaves the fleet

Once a morning (after the 06:00 EST read), and after the 12:00 / 18:00 reads when something shareable
changed, Project Monitor mails a **digest** to `cfbieder+followups@gmail.com`, which Claude Duet reads
(CR-047 Phase 5). Only this leaves:

- per project: its slug and how many items wait (and how many are overdue);
- items marked **`class: share`**: kind, state, due, id, sprint (when set) and the one-line text;
- every other item: **counted only** — kind, state and due; no text, no id;
- projects holding clinical data (`ocme*`, `klinikaos*`, `vitalyz`, `health*`): no text and no id, **even when marked `share`**.

Before every send a scanner reads the whole digest and **withholds all of it** if it finds an IP
address, a `ts.net` name, a registry host name or domain, a credential id or a clinic name. A
withheld digest raises `FollowUpsDigestWithheld`; the copy is in `/var/lib/mon1/followups-digest/`.
So: write `share` only on items whose text names no host, address, credential or clinic — the
scanner is a backstop, not the classification.
