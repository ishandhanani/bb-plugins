#!/usr/bin/env python3
"""Sync BB automations from declarative definitions in bb-plugins/automations/."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import difflib
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

AUTOMATIONS_DIR = Path(__file__).resolve().parent
DEFINITIONS_DIR = AUTOMATIONS_DIR / "definitions"


class BbError(RuntimeError):
    pass


class BbClient:
    def __init__(self, bb_bin: str = "bb") -> None:
        self.bb_bin = bb_bin

    def run(self, args: list[str], *, parse_json: bool = False) -> Any:
        cmd = [self.bb_bin, *args]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            msg = (proc.stderr or proc.stdout).strip()
            raise BbError(f"Command failed ({proc.returncode}): {' '.join(cmd)}\n{msg}")
        if not parse_json:
            return proc.stdout
        out = proc.stdout.strip()
        if not out:
            return None
        return json.loads(out)

    def list_projects(self) -> list[dict[str, Any]]:
        return self.run(["project", "list", "--include-personal", "--json"], parse_json=True) or []

    def list_automations(self, project_id: str) -> list[dict[str, Any]]:
        return self.run(["automation", "list", "--project", project_id, "--json"], parse_json=True) or []

    def show_automation(self, automation_id: str, project_id: str) -> dict[str, Any]:
        return self.run(["automation", "show", automation_id, "--project", project_id, "--json"], parse_json=True)

    def list_environments(self, project_id: str) -> list[dict[str, Any]]:
        return self.run(["environment", "list", "--project", project_id, "--json"], parse_json=True) or []


@dataclass
class Definition:
    slug: str
    dir_path: Path
    config: dict[str, Any]
    prompt: str | None = None
    script: str | None = None
    script_path: Path | None = None


def strip_single_trailing_newline(text: str) -> str:
    return text[:-1] if text.endswith("\n") else text


def load_definitions(definitions_dir: Path = DEFINITIONS_DIR, only: set[str] | None = None) -> list[Definition]:
    if not definitions_dir.exists():
        return []
    defs: list[Definition] = []
    for entry in sorted(definitions_dir.iterdir()):
        if not entry.is_dir():
            continue
        cfg_path = entry / "automation.json"
        if not cfg_path.exists():
            continue
        slug = entry.name
        if only is not None and slug not in only:
            continue
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        execution = cfg.get("execution", {})
        mode = execution.get("mode")
        prompt = None
        script = None
        script_path = None
        if mode == "agent":
            prompt_file = execution.get("promptFile")
            if prompt_file:
                prompt = strip_single_trailing_newline((entry / prompt_file).read_text(encoding="utf-8"))
            else:
                prompt = execution.get("prompt", "")
        elif mode == "script":
            script_file = execution["scriptFile"]
            script_path = (entry / script_file).resolve()
            script = script_path.read_text(encoding="utf-8")
        else:
            raise ValueError(f"{cfg_path}: unsupported execution.mode={mode!r}")
        defs.append(Definition(slug=slug, dir_path=entry, config=cfg, prompt=prompt, script=script, script_path=script_path))
    if only is not None:
        missing = sorted(only - {d.slug for d in defs})
        if missing:
            raise BbError(f"Unknown automation slug(s): {', '.join(missing)}")
    return defs


def resolve_project(project_ref: str, projects: list[dict[str, Any]]) -> dict[str, Any]:
    for p in projects:
        if p["id"] == project_ref or p["name"] == project_ref:
            return p
    raise BbError(f"BB project not found: {project_ref!r}")


def normalize_live_environment(execution: dict[str, Any]) -> dict[str, Any]:
    if execution.get("targetThreadId"):
        return {"type": "target-thread", "threadId": execution["targetThreadId"]}
    env = execution.get("environment") or {"type": "project-default"}
    env_type = env.get("type", "project-default")
    if env_type == "project-default":
        return {"type": "project-default"}
    if env_type == "reuse":
        return {"type": "reuse", "environmentId": env["environmentId"]}
    if env_type == "host":
        ws = env.get("workspace") or {}
        if ws.get("type") == "unmanaged" and ws.get("path"):
            return {"type": "path", "path": ws["path"]}
    if env_type in ("new", "new-worktree", "worktree"):
        out: dict[str, Any] = {"type": "new-worktree"}
        if env.get("baseBranch"):
            out["baseBranch"] = env["baseBranch"]
        return out
    return env


def resolve_desired_environment(
    env_spec: dict[str, Any] | None,
    existing_env_ids: set[str],
) -> dict[str, Any]:
    if not env_spec:
        return {"type": "project-default"}
    env_type = env_spec.get("type", "project-default")
    if env_type == "project-default":
        return {"type": "project-default"}
    if env_type == "reuse":
        env_id = env_spec.get("environmentId")
        if env_id and env_id in existing_env_ids:
            return {"type": "reuse", "environmentId": env_id}
        if env_spec.get("path"):
            return {"type": "path", "path": env_spec["path"]}
        return {"type": "reuse", "environmentId": env_id}
    if env_type == "path":
        return {"type": "path", "path": env_spec["path"]}
    if env_type == "new-worktree":
        out: dict[str, Any] = {"type": "new-worktree"}
        if env_spec.get("baseBranch"):
            out["baseBranch"] = env_spec["baseBranch"]
        return out
    if env_type == "target-thread":
        return {"type": "target-thread", "threadId": env_spec["threadId"]}
    return env_spec


def normalize_working_directory(wd: dict[str, Any] | None) -> dict[str, Any]:
    if not wd:
        return {"type": "automation-storage"}
    wd_type = wd.get("type", "automation-storage")
    if wd_type == "path":
        return {"type": "path", "path": wd["path"]}
    return {"type": wd_type}


def normalize_trigger(trigger: dict[str, Any]) -> dict[str, Any]:
    ttype = trigger.get("triggerType")
    if ttype == "schedule":
        return {
            "triggerType": "schedule",
            "cron": trigger["cron"],
            "timezone": trigger["timezone"],
        }
    return dict(trigger)


def diff_definition(
    defn: Definition,
    live: dict[str, Any],
    existing_env_ids: set[str],
) -> dict[str, tuple[Any, Any]]:
    """Return mapping of field -> (live_value, desired_value) for all drifted fields."""
    diffs: dict[str, tuple[Any, Any]] = {}
    cfg = defn.config

    if live.get("name") != cfg["name"]:
        diffs["name"] = (live.get("name"), cfg["name"])
    if bool(live.get("enabled", True)) != bool(cfg.get("enabled", True)):
        diffs["enabled"] = (bool(live.get("enabled", True)), bool(cfg.get("enabled", True)))

    live_trigger = normalize_trigger(live.get("trigger") or {})
    desired_trigger = normalize_trigger(cfg["trigger"])
    if live_trigger != desired_trigger:
        diffs["trigger"] = (live_trigger, desired_trigger)

    live_exec = live.get("execution") or {}
    desired_exec = cfg["execution"]
    if live_exec.get("mode") != desired_exec["mode"]:
        diffs["execution.mode"] = (live_exec.get("mode"), desired_exec["mode"])
        return diffs

    mode = desired_exec["mode"]
    if mode == "agent":
        if (live_exec.get("prompt") or "") != (defn.prompt or ""):
            diffs["execution.prompt"] = (live_exec.get("prompt") or "", defn.prompt or "")
        for field in ("providerId", "model", "reasoningLevel", "permissionMode", "serviceTier"):
            lval = live_exec.get(field)
            dval = desired_exec.get(field)
            if lval != dval:
                diffs[f"execution.{field}"] = (lval, dval)
        lenv = normalize_live_environment(live_exec)
        denv = resolve_desired_environment(desired_exec.get("environment"), existing_env_ids)
        if lenv != denv:
            diffs["execution.environment"] = (lenv, denv)
    elif mode == "script":
        if (live_exec.get("script") or "") != (defn.script or ""):
            diffs["execution.script"] = (live_exec.get("script") or "", defn.script or "")
        if live_exec.get("interpreter") != desired_exec.get("interpreter"):
            diffs["execution.interpreter"] = (live_exec.get("interpreter"), desired_exec.get("interpreter"))
        if live_exec.get("timeoutMs") != desired_exec.get("timeoutMs", 120000):
            diffs["execution.timeoutMs"] = (live_exec.get("timeoutMs"), desired_exec.get("timeoutMs", 120000))
        lwd = normalize_working_directory(live_exec.get("workingDirectory"))
        dwd = normalize_working_directory(desired_exec.get("workingDirectory"))
        if lwd != dwd:
            diffs["execution.workingDirectory"] = (lwd, dwd)
        lenv_vars = live_exec.get("env") or {}
        denv_vars = desired_exec.get("env") or {}
        if lenv_vars != denv_vars:
            diffs["execution.env"] = (lenv_vars, denv_vars)

    return diffs


def build_execution_flags(
    defn: Definition,
    existing_env_ids: set[str],
    *,
    is_update: bool,
    live_exec: dict[str, Any] | None = None,
) -> list[str]:
    exec_cfg = defn.config["execution"]
    mode = exec_cfg["mode"]
    flags: list[str] = []

    if mode == "agent":
        flags.extend(["--prompt", defn.prompt or ""])
        flags.extend(["--provider", exec_cfg["providerId"]])
        flags.extend(["--model", exec_cfg["model"]])
        if exec_cfg.get("reasoningLevel"):
            flags.extend(["--reasoning", exec_cfg["reasoningLevel"]])
        if exec_cfg.get("permissionMode"):
            flags.extend(["--permission-mode", exec_cfg["permissionMode"]])
        if exec_cfg.get("serviceTier"):
            flags.extend(["--service-tier", exec_cfg["serviceTier"]])
        elif is_update and live_exec and live_exec.get("serviceTier"):
            flags.append("--clear-service-tier")

        denv = resolve_desired_environment(exec_cfg.get("environment"), existing_env_ids)
        etype = denv["type"]
        if etype == "reuse":
            flags.extend(["--environment", denv["environmentId"]])
        elif etype == "path":
            flags.extend(["--environment", denv["path"]])
        elif etype == "new-worktree":
            flags.extend(["--new-environment", "worktree"])
            if denv.get("baseBranch"):
                flags.extend(["--base-branch", denv["baseBranch"]])
        elif etype == "target-thread":
            flags.extend(["--target-thread", denv["threadId"]])
    elif mode == "script":
        assert defn.script_path is not None
        flags.extend(["--script-file", str(defn.script_path)])
        if exec_cfg.get("interpreter"):
            flags.extend(["--interpreter", exec_cfg["interpreter"]])
        if exec_cfg.get("timeoutMs") is not None:
            flags.extend(["--timeout", str(exec_cfg["timeoutMs"])])
        wd = normalize_working_directory(exec_cfg.get("workingDirectory"))
        wd_arg = wd["path"] if wd["type"] == "path" else wd["type"]
        flags.extend(["--working-directory", wd_arg])
        env_vars = exec_cfg.get("env")
        if env_vars:
            flags.extend(["--env-json", json.dumps(env_vars, sort_keys=True)])
        elif is_update and live_exec and live_exec.get("env"):
            flags.extend(["--env-json", "{}"])

    return flags


def build_trigger_flags(trigger: dict[str, Any]) -> list[str]:
    ttype = trigger.get("triggerType")
    if ttype == "schedule":
        return ["--cron", trigger["cron"], "--timezone", trigger["timezone"]]
    raise ValueError(f"Unsupported triggerType: {ttype!r}")


def build_create_command(defn: Definition, project_id: str, existing_env_ids: set[str]) -> list[str]:
    cfg = defn.config
    cmd = ["automation", "create", "--project", project_id, "--name", cfg["name"]]
    if not cfg.get("enabled", True):
        cmd.append("--disabled")
    cmd.extend(build_trigger_flags(cfg["trigger"]))
    cmd.extend(build_execution_flags(defn, existing_env_ids, is_update=False))
    cmd.append("--json")
    return cmd


def build_update_command(
    defn: Definition,
    automation_id: str,
    project_id: str,
    diffs: dict[str, tuple[Any, Any]],
    live: dict[str, Any],
    existing_env_ids: set[str],
) -> list[str] | None:
    non_enabled_keys = [k for k in diffs if k != "enabled"]
    if not non_enabled_keys:
        return None
    cfg = defn.config
    cmd = ["automation", "update", automation_id, "--project", project_id]
    if "name" in diffs:
        cmd.extend(["--name", cfg["name"]])
    if "trigger" in diffs:
        cmd.extend(build_trigger_flags(cfg["trigger"]))
    if any(k.startswith("execution.") for k in non_enabled_keys):
        cmd.extend(build_execution_flags(defn, existing_env_ids, is_update=True, live_exec=live.get("execution")))
    cmd.append("--json")
    return cmd


def match_live_automation(
    defn: Definition,
    live_in_project: list[dict[str, Any]],
) -> dict[str, Any] | None:
    desired_id = defn.config.get("id")
    if desired_id:
        for item in live_in_project:
            if item["id"] == desired_id:
                return item
    desired_name = defn.config["name"]
    for item in live_in_project:
        if item.get("name") == desired_name:
            return item
    return None


def fetch_live_state(
    client: BbClient,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    projects = client.list_projects()
    by_project: dict[str, list[dict[str, Any]]] = {p["id"]: [] for p in projects}
    if not projects:
        return projects, by_project
    with ThreadPoolExecutor(max_workers=min(8, len(projects))) as pool:
        listed_by_pid = dict(zip((p["id"] for p in projects), pool.map(lambda p: client.list_automations(p["id"]), projects)))
        show_pairs = [(pid, a["id"]) for pid, items in listed_by_pid.items() for a in items]
        if show_pairs:
            shown = list(pool.map(lambda pair: client.show_automation(pair[1], pair[0]), show_pairs))
            for (pid, _), detail in zip(show_pairs, shown):
                by_project[pid].append(detail)
    return projects, by_project


def get_project_env_ids(
    client: BbClient,
    project_id: str,
    cache: dict[str, set[str]],
) -> set[str]:
    if project_id not in cache:
        envs = client.list_environments(project_id)
        cache[project_id] = {e["id"] for e in envs}
    return cache[project_id]


def format_diff_entry(field: str, live_val: Any, desired_val: Any) -> str:
    if field in ("execution.prompt", "execution.script"):
        udiff = list(
            difflib.unified_diff(
                (live_val or "").splitlines(),
                (desired_val or "").splitlines(),
                fromfile=f"live/{field}",
                tofile=f"repo/{field}",
                lineterm="",
            )
        )
        return f"  {field}:\n" + "\n".join("    " + line for line in udiff)
    return f"  {field}: live={json.dumps(live_val)} -> repo={json.dumps(desired_val)}"


def cmd_diff(client: BbClient, definitions_dir: Path, only: set[str] | None) -> int:
    defs = load_definitions(definitions_dir, only=only)
    projects, live_by_project = fetch_live_state(client)
    env_cache: dict[str, set[str]] = {}
    matched_ids: set[str] = set()
    drifted = False

    for defn in defs:
        proj = resolve_project(defn.config["project"], projects)
        pid = proj["id"]
        live = match_live_automation(defn, live_by_project.get(pid, []))
        if live is None:
            drifted = True
            print(f"[CREATE] {defn.slug} ({proj['name']} / {defn.config['name']})")
            continue
        matched_ids.add(live["id"])
        env_spec = defn.config["execution"].get("environment") or {}
        existing_env_ids = get_project_env_ids(client, pid, env_cache) if env_spec.get("type") == "reuse" else set()
        diffs = diff_definition(defn, live, existing_env_ids)
        if diffs:
            drifted = True
            print(f"[DRIFT]  {defn.slug} ({live['id']} in {proj['name']})")
            for field, (lval, dval) in diffs.items():
                print(format_diff_entry(field, lval, dval))
        else:
            print(f"[OK]     {defn.slug} ({live['id']} in {proj['name']})")

    if only is None:
        proj_names = {p["id"]: p["name"] for p in projects}
        for pid, items in live_by_project.items():
            for item in items:
                if item["id"] not in matched_ids:
                    drifted = True
                    print(f"[UNMANAGED] {item['id']} in {proj_names.get(pid, pid)}: {item.get('name')}")

    return 1 if drifted else 0


def cmd_apply(
    client: BbClient,
    definitions_dir: Path,
    only: set[str] | None,
    *,
    dry_run: bool,
    prune: bool,
) -> int:
    defs = load_definitions(definitions_dir, only=only)
    projects, live_by_project = fetch_live_state(client)
    env_cache: dict[str, set[str]] = {}
    matched_ids: set[str] = set()

    for defn in defs:
        proj = resolve_project(defn.config["project"], projects)
        pid = proj["id"]
        env_spec = defn.config["execution"].get("environment") or {}
        existing_env_ids = get_project_env_ids(client, pid, env_cache) if env_spec.get("type") == "reuse" else set()
        live = match_live_automation(defn, live_by_project.get(pid, []))

        if live is None:
            create_cmd = build_create_command(defn, pid, existing_env_ids)
            if dry_run:
                print(f"[DRY-RUN CREATE] {defn.slug}: bb {' '.join(create_cmd)}")
            else:
                created = client.run(create_cmd, parse_json=True)
                print(f"[CREATED] {defn.slug} -> {created['id']} in {proj['name']}")
            continue

        matched_ids.add(live["id"])
        diffs = diff_definition(defn, live, existing_env_ids)
        if not diffs:
            print(f"[OK]      {defn.slug} ({live['id']})")
            continue

        update_cmd = build_update_command(defn, live["id"], pid, diffs, live, existing_env_ids)
        if update_cmd:
            if dry_run:
                print(f"[DRY-RUN UPDATE] {defn.slug}: bb {' '.join(update_cmd)}")
            else:
                client.run(update_cmd, parse_json=True)
                print(f"[UPDATED] {defn.slug} ({live['id']})")

        if "enabled" in diffs:
            desired_enabled = bool(defn.config.get("enabled", True))
            action = "resume" if desired_enabled else "pause"
            toggle_cmd = ["automation", action, live["id"], "--project", pid, "--json"]
            if dry_run:
                print(f"[DRY-RUN {action.upper()}] {defn.slug}: bb {' '.join(toggle_cmd)}")
            else:
                client.run(toggle_cmd, parse_json=True)
                print(f"[{action.upper()}D] {defn.slug} ({live['id']})")

    if prune:
        if only is not None:
            raise BbError("--prune cannot be combined with --only")
        proj_names = {p["id"]: p["name"] for p in projects}
        for pid, items in live_by_project.items():
            for item in items:
                if item["id"] in matched_ids:
                    continue
                del_cmd = ["automation", "delete", item["id"], "--project", pid, "--yes", "--json"]
                if dry_run:
                    print(f"[DRY-RUN DELETE] {item['id']} ({proj_names.get(pid, pid)}): bb {' '.join(del_cmd)}")
                else:
                    client.run(del_cmd, parse_json=True)
                    print(f"[DELETED] {item['id']} ({proj_names.get(pid, pid)}: {item.get('name')})")

    return 0


def slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return slug[:60] or "automation"


def build_exported_config(
    live: dict[str, Any],
    project_name: str,
    env_paths: dict[str, str],
) -> tuple[dict[str, Any], tuple[str, str]]:
    """Convert a live BB automation record into (automation.json dict, (aux_filename, aux_content))."""
    live_exec = live["execution"]
    mode = live_exec["mode"]
    out_exec: dict[str, Any] = {"mode": mode}

    if mode == "agent":
        out_exec["promptFile"] = "prompt.md"
        for field in ("providerId", "model", "reasoningLevel", "permissionMode", "serviceTier"):
            if live_exec.get(field) is not None:
                out_exec[field] = live_exec[field]
        env = normalize_live_environment(live_exec)
        if env["type"] == "reuse" and env["environmentId"] in env_paths:
            env = {**env, "path": env_paths[env["environmentId"]]}
        out_exec["environment"] = env
        prompt = live_exec.get("prompt") or ""
        aux = ("prompt.md", prompt if prompt.endswith("\n") else prompt + "\n")
    elif mode == "script":
        stored = live_exec.get("storedScriptPath") or ""
        script_name = Path(stored).name if stored else "script.sh"
        out_exec["scriptFile"] = script_name
        out_exec["interpreter"] = live_exec["interpreter"]
        out_exec["timeoutMs"] = live_exec.get("timeoutMs", 120000)
        out_exec["workingDirectory"] = normalize_working_directory(live_exec.get("workingDirectory"))
        if live_exec.get("env"):
            out_exec["env"] = live_exec["env"]
        aux = (script_name, live_exec.get("script") or "")
    else:
        raise BbError(f"Unsupported execution mode: {mode!r}")

    cfg = {
        "id": live["id"],
        "project": project_name,
        "name": live["name"],
        "enabled": bool(live.get("enabled", True)),
        "trigger": normalize_trigger(live["trigger"]),
        "execution": out_exec,
    }
    return cfg, aux


def cmd_export(client: BbClient, definitions_dir: Path, only: set[str] | None) -> int:
    existing = load_definitions(definitions_dir)
    existing_by_id = {d.config["id"]: d for d in existing if d.config.get("id")}
    existing_by_key = {(d.config["project"], d.config["name"]): d for d in existing}
    used_slugs = {d.slug for d in existing}

    projects, live_by_project = fetch_live_state(client)
    definitions_dir.mkdir(parents=True, exist_ok=True)

    for proj in projects:
        pid = proj["id"]
        pname = proj["name"]
        items = live_by_project.get(pid, [])
        if not items:
            continue
        env_paths: dict[str, str] = {}
        needs_envs = any(
            (a.get("execution", {}).get("environment") or {}).get("type") == "reuse"
            for a in items
        )
        if needs_envs:
            for e in client.list_environments(pid):
                if e.get("path"):
                    env_paths[e["id"]] = e["path"]

        for live in items:
            matched = existing_by_id.get(live["id"]) or existing_by_key.get((pname, live["name"]))
            if matched:
                slug = matched.slug
            else:
                base = slugify(live["name"])
                slug = base
                idx = 2
                while slug in used_slugs:
                    slug = f"{base}-{idx}"
                    idx += 1
                used_slugs.add(slug)

            if only is not None and slug not in only:
                continue

            cfg, (aux_name, aux_content) = build_exported_config(live, pname, env_paths)
            dest = definitions_dir / slug
            dest.mkdir(parents=True, exist_ok=True)
            (dest / "automation.json").write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
            aux_path = dest / aux_name
            aux_path.write_text(aux_content, encoding="utf-8")
            if cfg["execution"]["mode"] == "script":
                os.chmod(aux_path, 0o755)
            print(f"[EXPORTED] {slug} ({live['id']} in {pname})")

    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Reconcile BB automations with bb-plugins/automations/definitions/.")
    parser.add_argument("--definitions-dir", type=Path, default=DEFINITIONS_DIR)
    sub = parser.add_subparsers(dest="command", required=True)

    p_diff = sub.add_parser("diff", help="Compare repo definitions against live BB automations (exit 1 on drift)")
    p_diff.add_argument("--only", action="append", help="Limit to specific automation slug(s)")

    p_apply = sub.add_parser("apply", help="Push repo definitions to live BB automations")
    p_apply.add_argument("--only", action="append", help="Limit to specific automation slug(s)")
    p_apply.add_argument("--dry-run", action="store_true", help="Print bb commands without modifying BB")
    p_apply.add_argument("--prune", action="store_true", help="Delete live BB automations not defined in repo")

    p_export = sub.add_parser("export", help="Export live BB automations into repo definitions")
    p_export.add_argument("--only", action="append", help="Limit to specific automation slug(s)")

    args = parser.parse_args(argv)
    only = set(args.only) if args.only else None
    client = BbClient()

    if args.command == "diff":
        return cmd_diff(client, args.definitions_dir, only)
    if args.command == "apply":
        return cmd_apply(client, args.definitions_dir, only, dry_run=args.dry_run, prune=args.prune)
    if args.command == "export":
        return cmd_export(client, args.definitions_dir, only)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BbError as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(2)
