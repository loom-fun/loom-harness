#!/usr/bin/env python3
"""A port's CREDITS.md -> the JSON make_info.py build --acknowledgments reads: [{"technique", "credits": [{"name", "url"}]}].

usage: credits_to_ack.py CREDITS.md [--lineage t4,t13,... | --lineage-git WORKSPACE [--upto tN]] > acknowledgments.json

--lineage-git: the champion chain from the workspace's first-parent history ("champion tN: ..." commits), oldest first,
up to --upto (the finished champion; a later champion's credits are not in its package).

Reads the techniques table by its header names, so both layouts work:
  - Technique | Source / Ref | Author(s) | Link | License | Trial / Commit       (qwen35): each link is credited to the
    author at the same position (authors and links are ' ; '-separated), else to the row's authors; an author with no link
    of its own gets the Hugging Face repo the row names under that author's org (z-lab / Modal -> z-lab/<model>);
  - Technique | ... | Source (author, ref, link) | License | Trial / commit     (inkling2, devtest/card/credits_to_ack.py).
and the bullets the harness records between <!-- harness:credits:start --> and :end (- tN: technique — Author, [ref](url),
License; ...). The card's section is "techniques in this package that came from other people's work", so a row is left
out when it is parked or not shipped, when none of its trials is in --lineage (the champion chain; a row for "all
champions" stays), or when it credits no external link.
"""
import argparse
import json
import re
import subprocess
import sys

URL = re.compile(r"https?://[^\s;,)]+")


def split(cell):
    return [p.strip() for p in re.split(r"\s;\s|;\s", cell) if p.strip()]


def url_name(u):
    m = re.match(r"https?://(?:www\.)?(github\.com|huggingface\.co)/([^/\s]+/[^/\s#?]+)", u)
    if m:
        return m.group(2)
    m = re.match(r"https?://arxiv\.org/abs/(\S+)", u)
    return f"arXiv:{m.group(1)}" if m else u


def canon(u):
    """A link's short id: arXiv:N, owner/repo#N for a pull request, owner/repo otherwise."""
    m = re.match(r"https?://github\.com/([^/\s]+/[^/\s]+)/pull/(\d+)", u)
    return f"{m.group(1)}#{m.group(2)}" if m else url_name(u)


def source_for(u, sources, links):
    """The Source entry that names this link (by its id), if short and about it alone; else the link's own id."""
    ident = canon(u).lower().replace("arxiv:", "")
    others = [canon(x).lower().replace("arxiv:", "") for x in links if x != u]
    for x in sources:
        xl = x.lower()
        if (ident in xl or ident.split("#")[0].split("/")[-1] in xl) and len(x) <= 90 and not any(o in xl for o in others):
            return x.replace("`", "")
    return canon(u)


def short(text, n=160):
    text = text.strip()
    if len(text) <= n:
        return text
    return text[:n].rsplit(" ", 1)[0].rstrip(",;:") + "…"


def table_rows(lines):
    head, out = None, []
    for ln in lines:
        if ln.startswith("| Technique"):
            head = [c.strip().lower() for c in ln.strip().strip("|").split(" | ")]
            continue
        if head is None or not ln.startswith("|") or ln.startswith("|---"):
            if head is not None and not ln.startswith("|") and out:
                head = None if ln.startswith("#") else head
            continue
        cells = [c.strip() for c in ln.strip().strip("|").split(" | ")]
        out.append(dict(zip(head, cells)))
    return out


def col(row, *names):
    for k, v in row.items():
        if any(n in k for n in names):
            return v
    return ""


def credits_of(row):
    # By how the header starts: inkling2's "Source (author, ref, link)" is neither the Link nor the Author(s) column.
    start = lambda name: next((v for k, v in row.items() if k.startswith(name)), "")
    link_cell, authors_cell, source_cell = start("link"), start("author"), col(row, "source")
    if not link_cell and not authors_cell:  # inkling2: "Source (author, ref, link)", one credit per ' ; ' part
        out = []
        for part in source_cell.split(" ; "):
            m = URL.search(part)
            if m:
                out.append({"name": part[: m.start()].strip().rstrip(",").strip() or url_name(m.group(0)), "url": m.group(0).rstrip(".,;")})
        if not out:  # no link in the cell: spell out "owner/repo#N" references and the HF repo (as devtest/card/credits_to_ack.py)
            base = "https://github.com/"
            for m in re.finditer(r"([\w.-]+/[\w.-]+)#(\d+)", source_cell):
                out.append({"name": f"{m.group(1)}#{m.group(2)}", "url": f"{base}{m.group(1)}/pull/{m.group(2)}"})
            for m in re.finditer(r"#(\d+)\b", source_cell.split(";")[0]):
                if not any(c["name"].endswith("#" + m.group(1)) for c in out):
                    out.append({"name": f"ggml-org/llama.cpp#{m.group(1)}", "url": f"{base}ggml-org/llama.cpp/pull/{m.group(1)}"})
            for m in re.finditer(r"`([\w.-]+/[\w.-]+)`( rev \w+)?", source_cell):
                out.append({"name": f"Unsloth {m.group(1)}{m.group(2) or ''}", "url": f"https://huggingface.co/{m.group(1)}"})
        return out
    links = [u.rstrip(".,;") for u in URL.findall(link_cell)]
    authors, sources = split(authors_cell), split(source_cell)
    toks = lambda x: {t for t in re.split(r"[^\w-]+", x.lower()) if len(t) > 2}
    used, out = set(), []
    for i, u in enumerate(links):
        if len(authors) == len(links):
            who = authors[i]
        else:
            # The author named in the link (Anbeeld -> huggingface.co/Anbeeld/...), else the next external one not credited yet.
            who = next((x for x in authors if toks(x) & toks(u)), None) or next((x for x in authors if x not in used and x.lower() != "loom team"), None) or authors_cell
        used.add(who)
        src = source_for(u, sources, links)
        out.append({"name": f"{who}, {src}" if src and src.lower() not in who.lower() and not src.lower().startswith(("hugging face", "loom-skills kit")) else who, "url": u})
    # An author with no link of its own: the Hugging Face repo the row names under that author's org (z-lab / Modal).
    text = " ".join(row.values())
    for x in authors:
        if x in used:
            continue
        org = re.split(r"[\s/,]", x)[0]
        m = re.search(rf"\b({re.escape(org)}/[\w.-]+)", text, re.I) if org else None
        if m:
            out.append({"name": f"{x} ({m.group(1)})", "url": f"https://huggingface.co/{m.group(1)}"})
    return out


def harness_bullets(lines):
    on, out = False, []
    for ln in lines:
        if "harness:credits:start" in ln:
            on = True
        elif "harness:credits:end" in ln:
            on = False
        elif on:
            m = re.match(r"-\s*(t\d+):\s*(.+?)\s+—\s+(.+)$", ln.strip())
            if not m:
                continue
            credits = []
            for part in m.group(3).split("; "):
                c = re.match(r"(.+?),\s*\[([^\]]+)\]\((https?://[^)]+)\)", part.strip())
                if c:
                    credits.append({"name": f"{c.group(1).strip()} ({c.group(2)})", "url": c.group(3)})
            out.append({"trial": m.group(1), "technique": short(m.group(2)), "credits": credits})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("credits")
    ap.add_argument("--lineage", default="", help="comma-separated champion trials (the package's chain); default: no filter")
    ap.add_argument("--lineage-git", default=None)
    ap.add_argument("--upto", default=None)
    a = ap.parse_args()
    lineage = {t for t in a.lineage.split(",") if t}
    if a.lineage_git:
        subjects = subprocess.run(["git", "-C", a.lineage_git, "log", "--first-parent", "--reverse", "--format=%s"], capture_output=True, text=True, check=True).stdout.splitlines()
        chain = [m.group(1) for m in (re.match(r"champion (t\d+):", x) for x in subjects) if m]
        if a.upto:
            if a.upto not in chain:
                sys.exit(f"credits_to_ack: {a.upto} is not a champion in {a.lineage_git}'s history")
            chain = chain[: chain.index(a.upto) + 1]
        lineage = set(chain)
    lines = open(a.credits, encoding="utf-8").read().splitlines()
    rows = []
    for r in table_rows(lines):
        tech = col(r, "technique")
        trials = set(re.findall(r"\bt\d+\b", col(r, "trial")))
        if re.search(r"parked|not shipped", tech, re.I):
            continue
        if lineage and trials and not trials & lineage and "all champions" not in col(r, "trial"):
            continue
        cr = credits_of(r)
        if cr:
            rows.append({"technique": short(re.sub(r"`", "", tech)), "credits": cr})
    for b in harness_bullets(lines):
        if b["credits"] and (not lineage or b["trial"] in lineage):
            rows.append({"technique": b["technique"], "credits": b["credits"]})
    json.dump(rows, sys.stdout, indent=1, ensure_ascii=False)
    print()


if __name__ == "__main__":
    main()
