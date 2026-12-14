#!/usr/bin/env python3
"""The replay harness of factory-learn. One file, so every weekly run measures the same way.

  replay.py events  [--since <iso or ms>]                 count telemetry records after a time (default: state.json)
  replay.py setup   --run DIR --heads B=<sha>,C=<sha> --variants full,bare,omit:procedures,rule:<id>[,<name>=<prompt.json>]
  replay.py run     --run DIR [--only REGEX] [--runs 3] [--parallel 4] [--model M]
  replay.py blind   --run DIR [--with OTHER_RUN_DIR ...]  shuffle the runs for a scorer who must not know the variant
  replay.py metrics --run DIR [--with OTHER_RUN_DIR ...]  unblind blind/matches, print the table, write scores.json

A head is named by one letter and a sha prefix from ~/.review-desk/learn/replay-set.json. A run is <letter><variant><n>,
for example Bfull1. Targets of a head are its human comments that carry a category (a sign-off carries none), in stored
order, and then its confirmed findings; a match line names them by that number.
"""
import argparse, concurrent.futures, datetime, hashlib, itertools, json, pathlib, random, re, statistics, subprocess, sys

HOME = pathlib.Path.home()
DESK = HOME / ".review-desk"
EVENTS = DESK / "telemetry" / "events.jsonl"
LEARN = DESK / "learn"
WORKTREES = pathlib.Path("/tmp/factory-replay")
SKILL = pathlib.Path(__file__).resolve().parent


def millis(value):
    """A record's or a state file's time as epoch milliseconds: telemetry writes numbers, state.json writes ISO text."""
    if value is None:
        return 0
    if isinstance(value, (int, float)):
        return int(value)
    if re.fullmatch(r"\d+", str(value)):
        return int(value)
    return int(datetime.datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000)


def records(since=0, types=None):
    with EVENTS.open() as lines:
        for line in lines:
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if millis(record.get("at")) > since and (types is None or record.get("type") in types):
                yield record


def load(path):
    return json.loads(pathlib.Path(path).read_text())


def entry(prefix):
    hits = [e for e in load(LEARN / "replay-set.json") if e["head"].startswith(prefix)]
    if len(hits) != 1:
        sys.exit(f"{len(hits)} replay-set entries start with {prefix}")
    return hits[0]


def targets(e):
    humans = [h for h in e["humans"] if h.get("category")]
    return humans, e.get("confirmed") or []


def worktree(e):
    return WORKTREES / f"{e['number']}-{e['head'][:7]}"


def cmd_events(args):
    since = millis(args.since) if args.since else millis(load(LEARN / "state.json").get("lastRunAt"))
    counts, newest = {}, since
    for record in records(since):
        counts[record.get("type")] = counts.get(record.get("type"), 0) + 1
        newest = max(newest, millis(record.get("at")))
    iso = lambda ms: datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    print(json.dumps({"since": iso(since), "newest": iso(newest), "counts": counts}, indent=1))


def cmd_setup(args):
    run = pathlib.Path(args.run)
    run.mkdir(parents=True, exist_ok=True)
    heads = dict(pair.split("=") for pair in args.heads.split(","))
    review_ids = {}
    for record in records(types={"job", "pr_closed"}):
        review_ids[record.get("pr")] = record.get("reviewId")
    plan = {"heads": {}, "variants": args.variants.split(",")}
    for letter, prefix in heads.items():
        e = entry(prefix)
        humans, confirmed = targets(e)
        plan["heads"][letter] = {"pr": e["pr"], "head": e["head"], "base": e["base"], "split": e.get("split"), "humans": len(humans), "confirmed": len(confirmed)}
        tree = worktree(e)
        if not tree.exists():
            git = ["git", "-C", e["repoPath"]]
            if subprocess.run([*git, "cat-file", "-e", e["head"]]).returncode != 0:
                subprocess.run([*git, "fetch", "--no-tags", "origin", f"refs/pull/{e['number']}/head"], check=True)
            subprocess.run([*git, "worktree", "add", "--detach", str(tree), e["head"]], check=True)
        description = run / f"{letter}.desc"
        description.write_text(e.get("description") or "")
        lines = [f" H{i} {h.get('path')}:{h.get('line')} | {' '.join((h.get('body') or '').split())}" for i, h in enumerate(humans, 1)]
        lines += [f" C{len(humans) + i} {c.get('path')}:{c.get('line')} {c.get('title')} | {' '.join((c.get('body') or '').split())}" for i, c in enumerate(confirmed, 1)]
        (run / f"{letter}.targets").write_text("\n".join(lines) + "\n")
        review_id = review_ids.get(e["pr"])
        for variant in plan["variants"]:
            name, _, given = variant.partition("=")
            out = run / f"{letter}{slug(name)}.json"
            if given:
                # A proposal: a prompt file somebody patched by hand. {letter} in the path picks the head's copy.
                out.write_text(pathlib.Path(given.replace("{letter}", letter)).read_text())
                continue
            if review_id is None:
                sys.exit(f"{e['pr']} is in no job record, so there is no review id to build its prompt from; build it by hand")
            flags = [] if name == "full" else ["--variant", "bare"] if name == "bare" else ["--omit", name[5:] if name.startswith("omit:") else name]
            made = subprocess.run(
                ["bb", "review-desk", "factory", "prompt", review_id, "--head", e["head"], "--base", e["base"], "--skills-sha", e["base"], "--description", str(description.resolve()), "--replay", "--json", *flags],
                capture_output=True, text=True)
            if made.returncode != 0:
                sys.exit(f"prompt for {letter} {name}: {made.stderr.strip()}")
            out.write_text(made.stdout)
            print(letter, name, hashlib.sha256(made.stdout.encode()).hexdigest()[:12])
    (run / "plan.json").write_text(json.dumps(plan, indent=1))
    (run / "guard.json").write_text(json.dumps({"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": f"bash {SKILL / 'guard.sh'}"}]}]}}))


def slug(variant):
    return re.sub(r"[^a-z0-9]+", "", variant.replace("omit:", "omit").replace("rule:", "norule").lower())


def cmd_run(args):
    run = pathlib.Path(args.run)
    plan = load(run / "plan.json")
    jobs = [(letter, slug(v.partition("=")[0]), n) for v in plan["variants"] for n in range(1, args.runs + 1) for letter in plan["heads"]]
    jobs = [j for j in jobs if (args.only is None or re.search(args.only, f"{j[0]}{j[1]}{j[2]}")) and not finished(run / f"{j[0]}{j[1]}{j[2]}.out")]

    def one(job):
        letter, variant, n = job
        prompt = load(run / f"{letter}{variant}.json")
        tree = worktree(entry(plan["heads"][letter]["head"]))
        out = run / f"{letter}{variant}{n}.out"
        command = [
            "claude", "-p", "--model", args.model, "--no-session-persistence", "--strict-mcp-config", "--permission-mode", "dontAsk",
            "--tools", "Read,Grep,Glob,Bash",
            "--allowedTools", "Read", "Grep", "Glob", "Bash(git diff:*)", "Bash(git show:*)", "Bash(git grep:*)", "Bash(git log:*)", "Bash(git ls-files:*)", "Bash(rg:*)", "Bash(gh pr list:*)", "Bash(gh search prs:*)",
            "--disallowedTools", "Bash(curl:*)", "Bash(wget:*)", "Bash(git fetch:*)",
            "--settings", str((run / "guard.json").resolve()), "--output-format", "stream-json", "--verbose",
        ]
        # The intro names the board's worktree, which sits at the merged head; a replay reads the frozen one.
        intro = re.sub(r"/home/\S+/\.review-desk/worktrees/[^ ]+", str(tree), prompt.get("intro") or "")
        with out.open("w") as sink:
            done = subprocess.run(command, cwd=tree, input=f"{intro}\n{prompt['prompt']}", text=True, stdout=sink, stderr=sink)
        print(out.name, done.returncode, flush=True)

    with concurrent.futures.ThreadPoolExecutor(args.parallel) as pool:
        list(pool.map(one, jobs))


def result(path):
    """The findings of a finished run, or None."""
    try:
        last = json.loads(pathlib.Path(path).read_text().splitlines()[-1])
        text = last["result"]
        return json.JSONDecoder().raw_decode(text[text.index("{"):])[0]["findings"] if last["type"] == "result" else None
    except Exception:
        return None


def finished(path):
    return pathlib.Path(path).exists() and result(path) is not None


def all_runs(dirs):
    runs = {}
    for directory in dirs:
        for out in sorted(pathlib.Path(directory).glob("*.out")):
            findings = result(out)
            if findings is None:
                print(f"no result in {out}", file=sys.stderr)
            elif out.stem not in runs:
                runs[out.stem] = findings
    return runs


def cmd_blind(args):
    run = pathlib.Path(args.run)
    blind = run / "blind"
    blind.mkdir(exist_ok=True)
    runs = all_runs([run, *args.with_])
    names = list(runs)
    random.shuffle(names)
    key = {}
    for letter in sorted({n[0] for n in names}):
        source = next(d for d in [run, *map(pathlib.Path, args.with_)] if (d / f"{letter}.targets").exists())
        (blind / f"{letter}.targets").write_text((source / f"{letter}.targets").read_text())
    for i, name in enumerate(names, 1):
        anon = f"{name[0]}-{i:03d}"
        key[anon] = name
        lines = [f"{n}{'' if f.get('label') == 'NIT' else '+'} [{f.get('label')}] {f.get('path')}:{f.get('line')} {f.get('title')}\n    {' '.join((f.get('body') or '').split())}" for n, f in enumerate(runs[name], 1)]
        (blind / f"{anon}.findings").write_text("\n".join(lines) + "\n")
    (run / "blind-key.json").write_text(json.dumps(key, indent=1))
    (blind / "README").write_text(
        "Score each <head>-<nnn>.findings file against <head>.targets.\n"
        "A finding matches a target when it names the same problem at the same place. One finding may match several targets.\n"
        "Write one line per file to blind/matches, also when nothing matches:\n"
        "  <head>-<nnn> <finding number>:<target number>[,<target number>] ...\n"
        "Read nothing outside this directory.\n")
    print(f"{len(names)} runs in {blind}; the key is {run / 'blind-key.json'} and is not for the scorer")


def cmd_metrics(args):
    run = pathlib.Path(args.run)
    runs = all_runs([run, *args.with_])
    key = load(run / "blind-key.json")
    counts = {}
    for directory in [run, *map(pathlib.Path, args.with_)]:
        for file in directory.glob("?.targets"):
            lines = file.read_text().splitlines()
            counts.setdefault(file.stem, (sum(l.startswith(" H") for l in lines), sum(l.startswith(" C") for l in lines)))
    scores = {}
    for line in (run / "blind" / "matches").read_text().splitlines():
        if not line.strip():
            continue
        anon, *pairs = line.split()
        name = key[anon]
        humans, _ = counts[name[0]]
        matched = {int(p.split(":")[0]): [int(t) for t in p.split(":")[1].split(",")] for p in pairs}
        if any(not 0 < n <= len(runs[name]) for n in matched):
            sys.exit(f"{anon}: a finding number is out of range")
        hit = set(itertools.chain.from_iterable(matched.values()))
        scores[name] = {
            "human": sum(t <= humans for t in hit),
            "confirmed": sum(t > humans for t in hit),
            "extras": sum(n not in matched and f.get("label") != "NIT" for n, f in enumerate(runs[name], 1)),
            "findings": len(runs[name]),
            "matches": matched,
        }
    missing = sorted(set(runs) - set(scores))
    if missing:
        sys.exit(f"no match line for {', '.join(missing)}")
    (run / "scores.json").write_text(json.dumps(scores, indent=1))
    variants = sorted({re.fullmatch(r".(.*?)\d+", n).group(1) for n in scores})
    letters = sorted({n[0] for n in scores})
    show = lambda xs: f"{statistics.mean(xs):.2f} ({min(xs)}–{max(xs)})"
    print("| Head | Variant | Human matches | Confirmed matches | Extras |\n|---|---|---|---|---|")
    for group in [*letters, "".join(letters)]:
        for variant in variants:
            reps = sorted({int(re.fullmatch(r".*?(\d+)", n).group(1)) for n in scores if n[1:].rstrip("0123456789") == variant})
            try:
                series = lambda field: [sum(scores[f"{l}{variant}{r}"][field] for l in group) for r in reps]
                human, confirmed, extras = series("human"), series("confirmed"), series("extras")
            except KeyError:
                continue
            of_h, of_c = sum(counts[l][0] for l in group), sum(counts[l][1] for l in group)
            print(f"| {group} | {variant} | {show(human)} /{of_h} | {show(confirmed) + f' /{of_c}' if of_c else '—'} | {show(extras)} |")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    events = sub.add_parser("events")
    events.add_argument("--since")
    setup = sub.add_parser("setup")
    setup.add_argument("--run", required=True)
    setup.add_argument("--heads", required=True)
    setup.add_argument("--variants", required=True)
    run = sub.add_parser("run")
    run.add_argument("--run", required=True)
    run.add_argument("--only")
    run.add_argument("--runs", type=int, default=3)
    run.add_argument("--parallel", type=int, default=4)
    run.add_argument("--model", default="claude-fable-5-2")
    for name in ("blind", "metrics"):
        p = sub.add_parser(name)
        p.add_argument("--run", required=True)
        p.add_argument("--with", dest="with_", action="append", default=[])
    args = parser.parse_args()
    {"events": cmd_events, "setup": cmd_setup, "run": cmd_run, "blind": cmd_blind, "metrics": cmd_metrics}[args.command](args)


if __name__ == "__main__":
    main()
