#!/usr/bin/env python3
"""sprint-coverage — does every open roadmap item sit in exactly one place in sprints.md?

    python3 scripts/sprint-coverage.py [ROADMAP] [SPRINTS]   (defaults: docs/current/ in the repo)

sprints.md names roadmap items by QUOTING THEIR TITLE in curly quotes, “like this”, never by
line number: a line number goes stale the moment anything is inserted above it (it did, three
times on 2026-12-18). A quote matches an item when the item's title (its first **bold** span of 12+ characters,
else its first line) starts with the quote, compared after stripping markdown, so a long title
may be quoted by a distinctive prefix. A trailing "…" in a quote is ignored.

Every open item ([ ] or [~]) must be quoted at least once, under a sprint, Upkeep or Backlog.
Reports, and exits 1 on any of the first three:
  unassigned  an open item no quote matches        -> put it in a sprint, Upkeep or Backlog
  dangling    a quote that matches no item         -> the item was renamed or removed: re-quote
  ambiguous   a quote that matches several items   -> quote more of the title
  closed      a quote whose item is ticked [x]     -> info: the sprint can mark it done

Pure stdlib. Copy of the fleet tool mon0:~/docs/fleet-tools/sprint-coverage (2026-12-19).
"""
import os, re, sys


ROADMAP = sys.argv[1] if len(sys.argv) > 1 else "docs/current/project-roadmap.md"
SPRINTS = sys.argv[2] if len(sys.argv) > 2 else "docs/current/sprints.md"


def norm(s):
    s = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", s)        # [text](link) -> text
    s = s.replace("*", "").replace("`", "").replace("~~", "")
    s = s.rstrip().rstrip("…").rstrip(".").strip()
    return re.sub(r"\s+", " ", s).lower()


def items(path):
    out = []
    for n, line in enumerate(open(path, encoding="utf-8").read().splitlines(), 1):
        m = re.match(r"^\s*- \[( |~|x|X)\]\s*(.*)$", line)
        if not m:
            continue
        rest = m.group(2)
        b = re.search(r"\*\*(.+?)\*\*", rest)
        title = b.group(1) if b and len(norm(b.group(1))) >= 12 else rest   # a short bold ("2026-10-01:") names nothing
        out.append({"line": n, "open": m.group(1) in " ~", "title": title, "key": norm(title)})
    return out


def quotes(path):
    out = []
    for n, line in enumerate(open(path, encoding="utf-8").read().splitlines(), 1):
        for q in re.findall(r"“([^”]+)”", line):
            out.append({"line": n, "text": q, "key": norm(q)})
    return out


def main():
    its, qs = items(ROADMAP), quotes(SPRINTS)
    hit, bad = set(), 0
    for q in qs:
        m = [i for i in its if q["key"] and i["key"].startswith(q["key"])]
        if not m:
            print(f"dangling   sprints L{q['line']}: “{q['text']}” matches no roadmap item"); bad += 1
        elif len(m) > 1:
            print(f"ambiguous  sprints L{q['line']}: “{q['text']}” matches roadmap " +
                  ", ".join(f"L{i['line']}" for i in m)); bad += 1
        else:
            hit.add(m[0]["line"])
            if not m[0]["open"]:
                print(f"closed     sprints L{q['line']}: “{q['text']}” is ticked (roadmap L{m[0]['line']})")
    open_items = [i for i in its if i["open"]]
    for i in open_items:
        if i["line"] not in hit:
            print(f"unassigned roadmap L{i['line']}: {i['title'][:100]}"); bad += 1
    print(f"{len(open_items)} open items · {len(qs)} quotes · {bad} problem(s)")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
