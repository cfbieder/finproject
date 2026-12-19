---
description: Finalize release — docs, version bump, commit, push, deploy
allowed-tools: Bash(git *), Bash(./Scripts/*), Bash(Scripts/*), Bash(python3 Scripts/*), Bash(cat *), Bash(ls *), Edit, Read, Write
---

## Context
- Current branch: !`git branch --show-current`
- Status: !`git status --short`
- Current VERSION (from HEAD — repo-root path, works from any subdirectory): !`git show HEAD:VERSION`
- Last tag: !`git describe --tags --abbrev=0 2>/dev/null || echo "none"`
- Recent commits (find the last `release:`/tag entry to see what's new since): !`git log --oneline -30`

## Task
Finalize this release end-to-end for **psproject** (Fin). Follow the project conventions in `CLAUDE.md` — there is no README.md / CHANGELOG.md at the repo root; release notes live in `docs/`.

1. **Update documentation** — Review the commits listed above and update:
   - `docs/current/status.md` — refresh the session snapshot (current phase, shipped headlines as links, what's next). Keep ≤ ~60 lines; it links onward, never restates.
   - `docs/current/project-description.md` — any changed routes, API endpoints, DB tables, scripts, or architecture.
   - `docs/current/project-roadmap.md` — mark completed CRs/items as done, add a "Released vX.Y.Z (YYYY-MM-DD)" entry summarising what shipped, and capture any new known issues discovered.
   - `docs/cr/` — update the status header/body of any CR that was completed or advanced; if the release warrants a new CR (substantive feature, multi-session work, architectural impact), create the next-numbered `cr-NNN-<topic>.md` and add a row to `docs/cr/README.md` (the CR index). Trivial fixes stay as bullets in `docs/current/project-roadmap.md`.
   - `docs/current/migrations.md` / `docs/current/secrets-inventory.md` — if the release added a migration or a secret (names/locations only).

1b. **Headline, follow-ups and sprints** (fleet standard: [follow-ups-standard.md](../../docs/guides/follow-ups-standard.md); starter pack v1.12.1):
   - Update the `<!-- headline -->` block at the top of `docs/current/status.md`: one Phase (≤ 80 chars), one to
     three Next (≤ 100), one Prod (≤ 80).
   - In `docs/current/follow-ups.md`:
     - add every new item **waiting on Chris** (decide · credential · manual · review · check);
     - tick (`[x]` + `closed:`) every item resolved this session; tick, never delete;
     - prune `[x]` lines closed over 30 days ago.
   - Run `python3 Scripts/followups-check.py docs/current/follow-ups.md docs/current/status.md` and fix every
     violation before committing.
   - **Sprints** (when `docs/current/sprints.md` exists): each roadmap item, follow-up or CR increment this session
     opened goes into one place:
     - a sprint's *Covers*, quoting the roadmap item's title in curly quotes;
     - *Upkeep*, for a watch, a dated renewal or a trigger;
     - *Backlog*, for hygiene nobody is working on.

     A follow-up also gets ` · sprint: <Name>`. When no sprint fits, or two do, ask Chris one question.
     `python3 Scripts/sprint-coverage.py` must end `0 problem(s)`.
   - End the closing message with one line generated from `follow-ups.md`: `Waiting on Chris: <text of each open
     item>`, or `Waiting on Chris: nothing open.`

2. **Bump version** — Decide patch/minor/major from the diff (semver). Run:
   - `./Scripts/bump-version.sh patch` (or `minor` / `major` / explicit `X.Y.Z`).
   This updates `VERSION` and `frontend/.env`. Confirm the new version with `cat VERSION`.

3. **Commit, tag, push** — Stage the release files with explicit **file** pathspecs (never `git add -A` / `git add .`, and never a directory such as `docs/` — it stages every other session's uncommitted doc edits too; see `.claude/rules/git-concurrency.md`). `frontend/.env` is gitignored and is not committed. Commit with `release: vX.Y.Z (summary)`, tag `vX.Y.Z`, push commits and tags to origin:
   ```
   git add VERSION <each doc file you edited> <other files you changed>
   git commit -m "release: vX.Y.Z (summary)" -- VERSION <the same files>
   git tag vX.Y.Z
   git push origin HEAD
   git push origin vX.Y.Z
   ```
   Verify with `git show HEAD --name-status` that only your files landed before pushing.

4. **Deploy to prod** — Run `./Scripts/deploy-to-production.sh` from the repo root. This backs up the prod DB, rebuilds + restarts production containers, and verifies health. Watch the output and report success/failure.
   - **Step 0b consults CI** (Known Issue #12). Because you have just pushed, CI is normally still running — the script **waits** for it (up to 10 min), so expect a pause with `· CI still running, waiting…` lines. That is the gate working, not a hang.
   - If it reports **CI is RED**, the deploy stops. **Do not reach for `--allow-red-ci`** — report the failing job and stop; shipping over a red gate is the thing this exists to prevent, and it has happened before. Overriding is an owner decision, not a step in this workflow.

5. **Refresh the operator brief** — only if one exists (its URL is recorded in `docs/current/status.md` → *Conventions & drills*). Run `/brief` against that URL after the deploy settles. ⚠️ **Re-derive every figure; do not hand-patch the ones this release moved** — otherwise `/close` becomes the mechanism that copies numbers forward. Skip silently if there is no brief; never create one as a side effect of closing.

## Guardrails
- Stop and ask before any destructive or irreversible step: force-push, deploying a **major** version bump, tagging over an existing tag, or anything `deploy-to-production.sh` warns about.
- Never use `--no-verify` or skip hooks.
- Report what was done at each step (file paths changed, version chosen + why, tag pushed, deploy outcome).
- If `git status` shows unrelated uncommitted work at the start, ask before staging — don't sweep it into the release commit.
