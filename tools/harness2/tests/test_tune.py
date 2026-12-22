# Copyright 2026 Zelo LLC
# Licensed under the MIT License (see LICENSE at the repository root).
"""Offline end-to-end tests for the Gatelane harness2 sidecar.

Run with a Python that has harness2 installed:
    python -m unittest discover -s tools/harness2/tests -v
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
TOOLS = Path(__file__).resolve().parents[1]
if str(TOOLS) not in sys.path:
    sys.path.insert(0, str(TOOLS))

import tune  # noqa: E402
from gatelane_adapter import GatelaneAdapter, OPENCODE_SURFACE  # noqa: E402
from gatelane_proposer import GatelaneProposer  # noqa: E402


def git(cwd: Path, *args: str) -> None:
    proc = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {proc.stderr or proc.stdout}")


def make_workspace(*, gate_passes: bool = True, done_task: str = "Create ok.txt so the gate passes."):
    tmp = Path(tempfile.mkdtemp(prefix="gatelane-tune-test-"))
    work = tmp / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    (work / ".clinerules").write_text("Never commit to main.\n", encoding="utf-8")
    (work / "README.md").write_text("demo\n", encoding="utf-8")
    git(work, "add", "-A")
    git(work, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base")

    queue = tmp / "queue"
    harness = queue / ".gatelane" / "harness"
    (harness / "tool_descriptions").mkdir(parents=True)
    (harness / "systemprompt.md").write_text("Keep changes small.\n", encoding="utf-8")
    (harness / "guardrails.md").write_text("Base guardrails.\n", encoding="utf-8")
    (harness / "LongTermMEMORY.md").write_text("", encoding="utf-8")
    (harness / "tool_descriptions" / "tool_guidance.md").write_text("", encoding="utf-8")
    (queue / "QUEUE.md").write_text(
        "\n".join(
            [
                "# Tasks",
                "",
                "### Approved for Execution",
                "",
                "1. Another task",
                "",
                "### In Progress",
                "",
                "_Empty._",
                "",
                "### Done",
                "",
                f"- {done_task} Done 2026-12-20: merged.",
                "",
                "### Backlog",
                "",
            ]
        ),
        encoding="utf-8",
    )

    script = tmp / "fake-cline.sh"
    script.write_text(
        "#!/bin/sh\n"
        + (": > ok.txt\n" if gate_passes else "echo 'did not create it'\n")
        + "echo '{\"type\":\"agent_event\",\"event\":{\"type\":\"tool\",\"toolName\":\"write_file\"}}'\n"
        + "echo '{\"type\":\"agent_event\",\"event\":{\"type\":\"content_end\",\"contentType\":\"text\",\"text\":\"done\"}}'\n",
        encoding="utf-8",
    )
    script.chmod(0o755)
    env = tmp / ".env"
    env.write_text(
        "\n".join(
            [
                "AGENT_CLI=cline",
                f"CLINE_COMMAND={script}",
                "CLINE_MODEL=test/model",
                "CLINE_PROVIDER=test",
                "GIT_BASE_BRANCH=main",
                "TASK_TIMEOUT_MINUTES=1",
                "",
            ]
        ),
        encoding="utf-8",
    )
    return tmp, work, queue, env


class TuneTests(unittest.TestCase):
    def test_queue_entries_reads_done_and_continuations(self):
        text = "\n".join(
            [
                "# Tasks",
                "### Done",
                "",
                "- First task title",
                "   second line of the brief",
                "",
                "- Second task",
                "",
                "### Backlog",
                "",
            ]
        )
        entries = tune.queue_entries(text, "done")
        self.assertEqual(len(entries), 2)
        self.assertIn("second line of the brief", entries[0])
        self.assertEqual(entries[1], "Second task")

    def test_validate_tree_rejects_plugin_and_empty_harness(self):
        tmp = Path(tempfile.mkdtemp(prefix="gatelane-validate-"))
        work = tmp / "work"
        work.mkdir()
        (tmp / ".env").write_text("", encoding="utf-8")
        adapter = GatelaneAdapter(
            work_repo=work,
            queue_repo=tmp,
            queue_file="QUEUE.md",
            gate_command="true",
            env_path=tmp / ".env",
            gatelane_root=ROOT,
            tasks={"task-1": "x"},
            runs_root=tmp / "runs",
        )
        with self.assertRaises(ValueError):
            adapter.validate_tree({"systemprompt.md": "ok", "plugin/x.ts": "export default {}"})
        with self.assertRaises(ValueError):
            adapter.validate_tree({"systemprompt.md": "   "})
        adapter.validate_tree({"systemprompt.md": "ok"})

    def test_scripted_tune_adopts_a_gate_passing_harness(self):
        tmp, work, queue, env = make_workspace(gate_passes=True)
        result = tune.run_tune(
            work_repo=work,
            queue_repo=queue,
            queue_file="QUEUE.md",
            gate_command="test -f ok.txt",
            env_path=env,
            gatelane_root=ROOT,
            section="done",
            max_tasks=1,
            k=1,
            mode="parallel",
            runs_root=tmp / "runs",
            apply=True,
            scripted=True,
        )
        self.assertTrue(result["adoption"]["applied"], result["adoption"])
        self.assertEqual(result["adoption"]["task_id"], "task-1")
        guardrails = (queue / ".gatelane" / "harness" / "guardrails.md").read_text(encoding="utf-8")
        self.assertIn("Scripted guardrail added by the tuning script.", guardrails)
        # Four rollouts: base, inv1, dom1 and the final composition.
        executions = list((tmp / "runs" / "_executions").iterdir())
        self.assertGreaterEqual(len(executions), 4)
        # The sandbox clone preserved repo rules and ran the agent.
        deliverable = (executions[0] / "deliverable.md").read_text(encoding="utf-8")
        self.assertIn("result: PASSED", deliverable)
        self.assertIn("ok.txt", deliverable)
        # A backup of the previous harness was kept.
        backups = list((tmp / "runs" / "backups").iterdir())
        self.assertTrue(backups and (backups[0] / "harness" / "guardrails.md").is_file())

    def test_scripted_tune_does_not_adopt_when_the_gate_fails(self):
        tmp, work, queue, env = make_workspace(gate_passes=False)
        before = (queue / ".gatelane" / "harness" / "guardrails.md").read_text(encoding="utf-8")
        result = tune.run_tune(
            work_repo=work,
            queue_repo=queue,
            queue_file="QUEUE.md",
            gate_command="test -f ok.txt",
            env_path=env,
            gatelane_root=ROOT,
            max_tasks=1,
            k=1,
            mode="parallel",
            runs_root=tmp / "runs",
            apply=True,
            scripted=True,
        )
        self.assertFalse(result["adoption"]["applied"], result["adoption"])
        after = (queue / ".gatelane" / "harness" / "guardrails.md").read_text(encoding="utf-8")
        self.assertEqual(before, after)

    def test_gatelane_proposer_runs_a_raw_session_and_harvests_the_harness(self):
        tmp = Path(tempfile.mkdtemp(prefix="gatelane-proposer-test-"))
        script = tmp / "fake-agent.py"
        script.write_text(
            f"#!{sys.executable}\n"
            "import json, pathlib\n"
            "context = pathlib.Path('context')\n"
            "harness = context / 'harness' / 'guardrails.md'\n"
            "if harness.is_file():\n"
            "    harness.write_text(harness.read_text() + 'PROPOSER_RULE\\n')\n"
            "    text = 'updated harness'\n"
            "elif (context / 'candidates').is_dir():\n"
            "    text = '<why>first</why>\\n```choice\\nA\\n```'\n"
            "else:\n"
            "    text = 'ok'\n"
            "print(json.dumps({'type': 'agent_event', 'event': {'type': 'content_end', "
            "'contentType': 'text', 'text': text}}))\n",
            encoding="utf-8",
        )
        script.chmod(0o755)
        env = tmp / ".env"
        env.write_text(
            f"AGENT_CLI=cline\nCLINE_COMMAND={script}\nCLINE_MODEL=test/model\nCLINE_PROVIDER=test\n",
            encoding="utf-8",
        )
        context = tmp / "ctx"
        (context / "harness").mkdir(parents=True)
        (context / "harness" / "guardrails.md").write_text("base\n", encoding="utf-8")
        proposer = GatelaneProposer(env_path=env, gatelane_root=ROOT, timeout_min=1)
        reply = proposer.call("edit the harness", context, "inv1", harvest="context/harness")
        self.assertTrue(reply.ok)
        self.assertEqual(reply.text, "updated harness")
        self.assertIsNotNone(reply.workspace)
        self.assertIn("PROPOSER_RULE", (reply.workspace / "guardrails.md").read_text(encoding="utf-8"))

        select_context = tmp / "select"
        (select_context / "candidates").mkdir(parents=True)
        (select_context / "candidates" / "A.md").write_text("candidate", encoding="utf-8")
        chosen = proposer.call("choose", select_context, "select.agg1")
        self.assertIn("```choice\nA\n```", chosen.text)

    def test_no_apply_reports_candidate_without_writing(self):
        tmp, work, queue, env = make_workspace(gate_passes=True)
        before = (queue / ".gatelane" / "harness" / "guardrails.md").read_text(encoding="utf-8")
        result = tune.run_tune(
            work_repo=work,
            queue_repo=queue,
            queue_file="QUEUE.md",
            gate_command="test -f ok.txt",
            env_path=env,
            gatelane_root=ROOT,
            tasks=["Create ok.txt"],
            k=1,
            mode="parallel",
            runs_root=tmp / "runs",
            apply=False,
            scripted=True,
        )
        self.assertFalse(result["adoption"]["applied"])
        self.assertIn("--no-apply", result["adoption"]["reason"])
        self.assertEqual(
            before,
            (queue / ".gatelane" / "harness" / "guardrails.md").read_text(encoding="utf-8"),
        )


if __name__ == "__main__":
    unittest.main()
