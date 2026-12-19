#!/usr/bin/env python3
# Copy of the fleet parser, mon0:~/mon1/project-monitor/host/followups.py, taken 2026-12-18 for
# project guests that cannot reach mon0. The fleet copy is authoritative; re-copy it when
# follow-ups-standard.md changes. Usage:
#   python3 scripts/followups-check.py docs/current/follow-ups.md docs/current/status.md
# Both files pass when every "violations" list in the JSON it prints is empty.
"""CR-047: parse a project's follow-ups file and the headline block of its status.md.

Pure stdlib. Spec: ~/docs/guides/follow-ups-standard.md.

    parse_followups(text) -> {"items": [...], "violations": [...]}
    parse_headline(text)  -> {"found": bool, "phase": str|None, "next": [str], "prod": str|None, "violations": [...]}

A violation is a short string naming the line and the rule. The reader never raises on bad
input: a file that does not parse still returns every line it could read.
"""
import datetime
import re

KINDS = ("decide", "credential", "manual", "review", "check")
CLASSES = ("share", "internal", "restricted")
TEXT_CAP = 120
BLOCKS_CAP = 60
SPRINT_CAP = 40
PHASE_CAP = 80
NEXT_CAP = 100
PROD_CAP = 80
NEXT_MAX = 3

_ITEM = re.compile(r"^\s*- \[( |x|X)\] (.+)$")
_ID = re.compile(r"^(\d{4}-\d{2}-\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*$")
_DATE_FIELDS = ("raised", "due", "closed")
_KNOWN = {"kind", "raised", "due", "closed", "blocks", "src", "class", "sprint"}  # sprint: 2026-12-18


def _is_date(s):
    try:
        datetime.date.fromisoformat(s)
        return True
    except (TypeError, ValueError):
        return False


def _unfenced(text):
    """Yield (line_no, line) outside ``` code fences — examples in a doc are not items."""
    fenced = False
    for n, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("```"):
            fenced = not fenced
            continue
        if not fenced:
            yield n, line


def parse_followups(text):
    items, violations, seen = [], [], set()
    for n, line in _unfenced(text):
        m = _ITEM.match(line)
        if not m:
            continue
        done, body = m.group(1).lower() == "x", m.group(2)
        if " — " not in body:
            violations.append(f"L{n}: no ' — ' before the text")
            continue
        head, what = body.split(" — ", 1)
        parts = [p.strip() for p in head.split(" · ")]
        iid, fields = parts[0], {}
        for p in parts[1:]:
            if ": " not in p:
                violations.append(f"L{n}: field '{p}' is not 'key: value'")
                continue
            k, v = p.split(": ", 1)
            k = k.strip()
            if k not in _KNOWN:
                violations.append(f"L{n}: unknown field '{k}'")
            fields[k] = v.strip()
        what = what.strip()
        item = {"line": n, "id": iid, "done": done, "text": what,
                "kind": fields.get("kind"), "raised": fields.get("raised"),
                "due": fields.get("due"), "closed": fields.get("closed"),
                "blocks": fields.get("blocks"), "src": fields.get("src"),
                "class": fields.get("class", "internal"), "sprint": fields.get("sprint")}
        if not _ID.match(iid):
            violations.append(f"L{n}: id '{iid}' is not <YYYY-MM-DD>-<slug>")
        elif not _is_date(iid[:10]):
            violations.append(f"L{n}: id '{iid}' starts with an invalid date")
        if iid in seen:
            violations.append(f"L{n}: duplicate id '{iid}'")
        seen.add(iid)
        if item["kind"] not in KINDS:
            violations.append(f"L{n}: kind '{item['kind']}' is not one of {'/'.join(KINDS)}")
        if item["class"] not in CLASSES:
            violations.append(f"L{n}: class '{item['class']}' is not one of {'/'.join(CLASSES)}")
        for f in _DATE_FIELDS:
            if fields.get(f) is not None and not _is_date(fields[f]):
                violations.append(f"L{n}: {f} '{fields[f]}' is not an ISO date")
        if not item["raised"]:
            violations.append(f"L{n}: raised: is required")
        if not item["src"]:
            violations.append(f"L{n}: src: is required")
        if done and not item["closed"]:
            violations.append(f"L{n}: a ticked item needs closed:")
        if item["blocks"] and len(item["blocks"]) > BLOCKS_CAP:
            violations.append(f"L{n}: blocks over {BLOCKS_CAP} chars")
        if item["sprint"] and len(item["sprint"]) > SPRINT_CAP:
            violations.append(f"L{n}: sprint over {SPRINT_CAP} chars")
        if not what:
            violations.append(f"L{n}: empty text")
        elif len(what) > TEXT_CAP:
            violations.append(f"L{n}: text over {TEXT_CAP} chars ({len(what)})")
        items.append(item)
    return {"items": items, "violations": violations}


_HL = re.compile(r"<!--\s*headline\s*-->(.*?)<!--\s*/headline\s*-->", re.S)
_HL_LINE = re.compile(r"^\s*- \*\*(Phase|Next|Prod):\*\*\s*(.*?)\s*$")


def parse_headline(text):
    out = {"found": False, "phase": None, "next": [], "prod": None, "violations": []}
    m = _HL.search("\n".join(l for _, l in _unfenced(text)))
    if not m:
        out["violations"].append("no headline block (<!-- headline --> … <!-- /headline -->)")
        return out
    out["found"] = True
    v = out["violations"]
    for line in m.group(1).splitlines():
        if not line.strip():
            continue
        lm = _HL_LINE.match(line)
        if not lm:
            v.append(f"headline: unexpected line '{line.strip()[:40]}'")
            continue
        key, val = lm.group(1), lm.group(2)
        if key == "Phase":
            if out["phase"] is not None:
                v.append("headline: more than one Phase")
            out["phase"] = val
        elif key == "Prod":
            if out["prod"] is not None:
                v.append("headline: more than one Prod")
            out["prod"] = val
        else:
            out["next"].append(val)
    if not out["phase"]:
        v.append("headline: Phase missing")
    elif len(out["phase"]) > PHASE_CAP:
        v.append(f"headline: Phase over {PHASE_CAP} chars ({len(out['phase'])})")
    if not out["next"]:
        v.append("headline: at least one Next")
    if len(out["next"]) > NEXT_MAX:
        v.append(f"headline: more than {NEXT_MAX} Next lines ({len(out['next'])})")
    for i, nx in enumerate(out["next"], 1):
        if len(nx) > NEXT_CAP:
            v.append(f"headline: Next {i} over {NEXT_CAP} chars ({len(nx)})")
    if not out["prod"]:
        v.append("headline: Prod missing")
    elif len(out["prod"]) > PROD_CAP:
        v.append(f"headline: Prod over {PROD_CAP} chars ({len(out['prod'])})")
    return out


if __name__ == "__main__":
    import json
    import sys
    res = {}
    for path in sys.argv[1:]:
        t = open(path, encoding="utf-8").read()
        res[path] = parse_headline(t) if path.endswith("status.md") else parse_followups(t)
    print(json.dumps(res, indent=1, ensure_ascii=False))
