#!/usr/bin/env python3
"""Unit tests for automations/sync.py."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

import sync


class FakeBbClient(sync.BbClient):
    def __init__(
        self,
        projects: list[dict[str, Any]],
        automations: dict[str, list[dict[str, Any]]],
        environments: dict[str, list[dict[str, Any]]] | None = None,
    ) -> None:
        super().__init__(bb_bin="bb")
        self.projects = projects
        self.automations = automations
        self.environments = environments or {}
        self.calls: list[list[str]] = []

    def run(self, args: list[str], *, parse_json: bool = False) -> Any:
        self.calls.append(args)
        if args[:2] == ["automation", "create"]:
            return {"id": "auto_new123"}
        return {"ok": True}

    def list_projects(self) -> list[dict[str, Any]]:
        return self.projects

    def list_automations(self, project_id: str) -> list[dict[str, Any]]:
        return self.automations.get(project_id, [])

    def show_automation(self, automation_id: str, project_id: str) -> dict[str, Any]:
        for item in self.automations.get(project_id, []):
            if item["id"] == automation_id:
                return item
        raise KeyError(automation_id)

    def list_environments(self, project_id: str) -> list[dict[str, Any]]:
        return self.environments.get(project_id, [])


def write_defn(root: Path, slug: str, cfg: dict[str, Any], aux_name: str, aux_text: str) -> None:
    d = root / slug
    d.mkdir(parents=True, exist_ok=True)
    (d / "automation.json").write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    (d / aux_name).write_text(aux_text, encoding="utf-8")


class SyncTests(unittest.TestCase):
    def setUp(self) -> None:
        self.projects = [
            {"id": "proj_personal", "name": "Personal"},
            {"id": "proj_sgl", "name": "sglang"},
            {"id": "proj_mem", "name": "work-vault"},
        ]

    def test_diff_clean_across_agent_and_script(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            defs_dir = Path(tmp)
            write_defn(
                defs_dir,
                "sglang-tracking",
                {
                    "id": "auto_1",
                    "project": "sglang",
                    "name": "Daily tracking",
                    "enabled": True,
                    "trigger": {"triggerType": "schedule", "cron": "0 8 * * *", "timezone": "America/Los_Angeles"},
                    "execution": {
                        "mode": "agent",
                        "promptFile": "prompt.md",
                        "providerId": "claude-code",
                        "model": "claude-opus-5-5",
                        "reasoningLevel": "medium",
                        "permissionMode": "auto",
                        "environment": {"type": "reuse", "environmentId": "env_1", "path": "/home/ubuntu/sglang"},
                    },
                },
                "prompt.md",
                "Line 1\nLine 2\n",
            )
            write_defn(
                defs_dir,
                "watchdog",
                {
                    "id": "auto_2",
                    "project": "work-vault",
                    "name": "Watchdog",
                    "enabled": True,
                    "trigger": {"triggerType": "schedule", "cron": "0 7 * * *", "timezone": "Asia/Shanghai"},
                    "execution": {
                        "mode": "script",
                        "scriptFile": "watchdog.sh",
                        "interpreter": "bash",
                        "timeoutMs": 60000,
                        "workingDirectory": {"type": "path", "path": "/home/ubuntu/memory"},
                    },
                },
                "watchdog.sh",
                "set -eu\necho ok\n",
            )
            client = FakeBbClient(
                projects=self.projects,
                automations={
                    "proj_sgl": [
                        {
                            "id": "auto_1",
                            "projectId": "proj_sgl",
                            "name": "Daily tracking",
                            "enabled": True,
                            "trigger": {"triggerType": "schedule", "cron": "0 8 * * *", "timezone": "America/Los_Angeles"},
                            "execution": {
                                "mode": "agent",
                                "prompt": "Line 1\nLine 2",
                                "providerId": "claude-code",
                                "model": "claude-opus-5-5",
                                "reasoningLevel": "medium",
                                "permissionMode": "auto",
                                "environment": {"type": "reuse", "environmentId": "env_1"},
                            },
                        }
                    ],
                    "proj_mem": [
                        {
                            "id": "auto_2",
                            "projectId": "proj_mem",
                            "name": "Watchdog",
                            "enabled": True,
                            "trigger": {"triggerType": "schedule", "cron": "0 7 * * *", "timezone": "Asia/Shanghai"},
                            "execution": {
                                "mode": "script",
                                "interpreter": "bash",
                                "timeoutMs": 60000,
                                "workingDirectory": {"type": "path", "path": "/home/ubuntu/memory"},
                                "script": "set -eu\necho ok\n",
                            },
                        }
                    ],
                },
                environments={"proj_sgl": [{"id": "env_1", "path": "/home/ubuntu/sglang"}]},
            )
            self.assertEqual(sync.cmd_diff(client, defs_dir, None), 0)

    def test_reuse_env_falls_back_to_path_when_env_id_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            defs_dir = Path(tmp)
            write_defn(
                defs_dir,
                "sglang-tracking",
                {
                    "id": "auto_1",
                    "project": "sglang",
                    "name": "Daily tracking",
                    "enabled": True,
                    "trigger": {"triggerType": "schedule", "cron": "0 8 * * *", "timezone": "America/Los_Angeles"},
                    "execution": {
                        "mode": "agent",
                        "promptFile": "prompt.md",
                        "providerId": "claude-code",
                        "model": "claude-opus-5-5",
                        "reasoningLevel": "medium",
                        "permissionMode": "auto",
                        "environment": {"type": "reuse", "environmentId": "env_old", "path": "/home/ubuntu/sglang"},
                    },
                },
                "prompt.md",
                "Check PRs\n",
            )
            client = FakeBbClient(projects=self.projects, automations={}, environments={"proj_sgl": []})
            rc = sync.cmd_apply(client, defs_dir, None, dry_run=False, prune=False)
            self.assertEqual(rc, 0)
            self.assertEqual(len(client.calls), 1)
            cmd = client.calls[0]
            self.assertEqual(cmd[:2], ["automation", "create"])
            env_idx = cmd.index("--environment")
            self.assertEqual(cmd[env_idx + 1], "/home/ubuntu/sglang")

    def test_apply_updates_drifted_and_toggles_enabled_and_prunes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            defs_dir = Path(tmp)
            write_defn(
                defs_dir,
                "dream",
                {
                    "id": "auto_dream",
                    "project": "work-vault",
                    "name": "memory dream",
                    "enabled": False,
                    "trigger": {"triggerType": "schedule", "cron": "0 4 * * *", "timezone": "Asia/Shanghai"},
                    "execution": {
                        "mode": "agent",
                        "promptFile": "prompt.md",
                        "providerId": "claude-code",
                        "model": "claude-opus-5-5",
                        "reasoningLevel": "high",
                        "permissionMode": "full",
                        "environment": {"type": "path", "path": "/home/ubuntu/memory-wt/dream"},
                    },
                },
                "prompt.md",
                "Updated prompt\n",
            )
            client = FakeBbClient(
                projects=self.projects,
                automations={
                    "proj_mem": [
                        {
                            "id": "auto_dream",
                            "projectId": "proj_mem",
                            "name": "memory dream",
                            "enabled": True,
                            "trigger": {"triggerType": "schedule", "cron": "0 3 * * *", "timezone": "Asia/Shanghai"},
                            "execution": {
                                "mode": "agent",
                                "prompt": "Old prompt",
                                "providerId": "claude-code",
                                "model": "claude-opus-5-5",
                                "reasoningLevel": "high",
                                "permissionMode": "full",
                                "environment": {
                                    "type": "host",
                                    "hostId": "host_1",
                                    "workspace": {"type": "unmanaged", "path": "/home/ubuntu/memory-wt/dream"},
                                },
                            },
                        },
                        {
                            "id": "auto_orphan",
                            "projectId": "proj_mem",
                            "name": "Orphan",
                            "enabled": True,
                            "trigger": {"triggerType": "schedule", "cron": "0 1 * * *", "timezone": "UTC"},
                            "execution": {"mode": "agent", "prompt": "x", "providerId": "claude-code", "model": "m"},
                        },
                    ]
                },
            )
            self.assertEqual(sync.cmd_diff(client, defs_dir, None), 1)
            self.assertEqual(sync.cmd_apply(client, defs_dir, None, dry_run=False, prune=True), 0)
            self.assertEqual([c[:2] for c in client.calls], [
                ["automation", "update"],
                ["automation", "pause"],
                ["automation", "delete"],
            ])
            self.assertIn("0 4 * * *", client.calls[0])
            self.assertIn("Updated prompt", client.calls[0])
            self.assertIn("auto_orphan", client.calls[2])

    def test_export_roundtrip_is_clean_on_diff(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            defs_dir = Path(tmp)
            client = FakeBbClient(
                projects=self.projects,
                automations={
                    "proj_personal": [
                        {
                            "id": "auto_p",
                            "projectId": "proj_personal",
                            "name": "Factory learn (weekly)",
                            "enabled": True,
                            "trigger": {"triggerType": "schedule", "cron": "0 8 * * 1", "timezone": "America/Los_Angeles"},
                            "execution": {
                                "mode": "agent",
                                "prompt": "Run weekly learn",
                                "providerId": "claude-code",
                                "model": "claude-fable-5-2",
                                "reasoningLevel": "medium",
                                "permissionMode": "auto",
                                "environment": {"type": "project-default"},
                            },
                        }
                    ],
                    "proj_mem": [
                        {
                            "id": "auto_s",
                            "projectId": "proj_mem",
                            "name": "Eval nightly",
                            "enabled": True,
                            "trigger": {"triggerType": "schedule", "cron": "15 7 * * *", "timezone": "Asia/Shanghai"},
                            "execution": {
                                "mode": "script",
                                "interpreter": "bash",
                                "timeoutMs": 900000,
                                "workingDirectory": {"type": "path", "path": "/home/ubuntu/memory-wt/dream"},
                                "storedScriptPath": "/tmp/auto_s/eval-nightly.sh",
                                "script": "set -u\necho hi\n",
                            },
                        }
                    ],
                },
            )
            self.assertEqual(sync.cmd_export(client, defs_dir, None), 0)
            self.assertTrue((defs_dir / "factory-learn-weekly" / "prompt.md").exists())
            self.assertTrue((defs_dir / "eval-nightly" / "eval-nightly.sh").exists())
            self.assertEqual(sync.cmd_diff(client, defs_dir, None), 0)


if __name__ == "__main__":
    unittest.main()
