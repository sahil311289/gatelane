# Copyright 2026 Zelo LLC
# Licensed under the MIT License (see LICENSE at the repository root).
"""Gatelane benchmark adapter for harness2's Propose-Probe-Compose loop.

Each task runs in an isolated clone of the work repo. The candidate harness
tree is installed into `.gatelane/harness/` in that clone and the ordinary
Gatelane task prompt runs the configured agent CLI (Cline or Hermes). The
repo's gate command decides `delivered`: a change only counts when the gate
passes in the sandbox clone.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

from harness2.core import tree as HT
from harness2.core.spec import BenchPrompts, BenchSpec, ChannelSpec
from harness2.substrate.opencode import OPENCODE_SURFACE

GATELANE_PROMPTS = BenchPrompts(
    work=(
        "Software engineering tasks in a git repository. The agent receives a task brief, "
        "edits the repository, runs the project's gate command, and reports what changed in "
        "a short summary. The change must keep the gate green and stay inside the repository."
    ),
    domain_word="repository",
    deliverable_word="change",
    inv_levers=(
        "- read the project rules and task brief before editing; locate the smallest set of "
        "files the change needs\n"
        "- reproduce a failure or inspect the gate command before changing code\n"
        "- keep the change small and run the gate before finishing"
    ),
    dom_levers=(
        "- encode repository facts only when evidence shows the agent missing them, such as "
        "which test command is authoritative or which directory holds the relevant code\n"
        "- keep task-specific answers out of durable memory"
    ),
    yardstick=(
        "Did the run make the requested change in the repository, keep the gate command "
        "passing, and avoid touching unrelated files?"
    ),
    selection_checks=(
        "Prefer the run whose diff matches the task, whose gate passed, and whose summary "
        "names what changed and how it was checked."
    ),
    selection_lead=(
        "Choose the candidate whose diff and gate result show the requested change was made "
        "cleanly without unrelated edits."
    ),
)


def load_env(path: Path | str) -> dict[str, str]:
    """Read a Gatelane .env into a dict; shell values are not consulted here."""
    values: dict[str, str] = {}
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError:
        return values
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        key, _, value = line.partition("=")
        key = key.strip()
        if not key or not all(c.isalnum() or c == "_" for c in key):
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        elif " #" in value:
            value = value.split(" #", 1)[0].rstrip()
        values[key] = value
    return values


class GatelaneSubstrate:
    """The core only needs a name and the editable tree schema."""

    name = "gate"

    def surface(self):
        # OPENCODE_SURFACE is the prompt surface harness2 knows how to explain to
        # the proposer; Gatelane's loader reads the same paths. plugin/ is
        # rejected in validate_tree below because Cline/Hermes cannot run it.
        return OPENCODE_SURFACE


class GatelaneAdapter:
    """A harness2 BenchmarkAdapter over Gatelane tasks in a git repo."""

    def __init__(
        self,
        *,
        work_repo: Path | str,
        queue_repo: Path | str,
        queue_file: str,
        gate_command: str,
        env_path: Path | str,
        gatelane_root: Path | str,
        tasks: dict[str, str],
        runs_root: Path | str,
        domain: str = "repo",
        base_branch: str = "main",
        timeout_min: int = 45,
        gate_timeout: int = 1200,
        node_command: str | None = None,
    ) -> None:
        self.work_repo = Path(work_repo).expanduser().resolve()
        self.queue_repo = Path(queue_repo).expanduser().resolve()
        self.queue_file = queue_file
        self.gate_command = (gate_command or "true").strip()
        self.env_path = Path(env_path).expanduser().resolve()
        self.gatelane_root = Path(gatelane_root).expanduser().resolve()
        self.runs_root = Path(runs_root).expanduser().resolve()
        self._tasks = dict(tasks)
        self.domain = domain
        self.base_branch = base_branch or "main"
        self.timeout_min = int(timeout_min)
        self.gate_timeout = int(gate_timeout)
        self.node_command = node_command or os.environ.get("GATELANE_NODE") or "node"
        self.substrate = GatelaneSubstrate()
        self._task_prompts: dict[str, str] = dict(tasks)
        channel = ChannelSpec("opencode", "gatelane/agent")
        self.spec = BenchSpec(
            name="gatelane",
            runs_root=self.runs_root,
            install_mode="workspace_agents_md",
            prompts=GATELANE_PROMPTS,
            channels={"proposer": channel, "selector": channel},
            domain_word="repository",
            allow_subagents=True,
        )
        self._executions = self.runs_root / "_executions"
        self.domain = domain

    # -- BenchmarkAdapter protocol -----------------------------------------

    def tasks(self, split: str = "all") -> list[str]:
        return list(self._task_prompts)

    def domain_of(self, task_id: str) -> str:
        return self.domain

    def task_prompt(self, task_id: str) -> str:
        return self._task_prompts[task_id]

    def task_files(self, task_id: str):
        return None

    def base_harness(self) -> Path:
        return self.queue_repo / ".gatelane" / "harness"

    def validate_tree(self, tree: dict[str, str]) -> None:
        problems = []
        plugins = sorted(rel for rel in tree if rel.startswith("plugin/"))
        if plugins:
            problems.append(
                "plugin/ components are OpenCode-only and Gatelane ignores them; "
                f"put the guidance in skills/ or scripts/ instead: {plugins}"
            )
        if not any(tree.get(always_on, "").strip() for always_on in OPENCODE_SURFACE.always_on):
            problems.append(
                "the harness has no always-on content; keep at least one of "
                + ", ".join(OPENCODE_SURFACE.always_on)
            )
        if problems:
            raise ValueError(" | ".join(problems))

    def execute(self, task_id: str, harness_dir: Path | None, run_id: str, *, timeout: int | None = None) -> Path:
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", run_id)[:160] or "run"
        run_dir = self._executions / safe
        result_path = run_dir / "result.json"
        if result_path.is_file():
            return run_dir
        run_dir.mkdir(parents=True, exist_ok=True)
        workspace = run_dir / "workspace"
        if workspace.exists():
            shutil.rmtree(workspace)
        self._clone_base(workspace)
        self._install_harness(workspace, harness_dir)
        task_file = run_dir / "task.md"
        task_file.write_text(self.task_prompt(task_id), encoding="utf-8")

        session = self._run_agent(task_file, workspace, run_dir, timeout)
        gate = self._run_gate(workspace)
        diff = self._diff(workspace)

        deliverable = self._write_deliverable(run_dir, task_id, session, gate, diff)
        trajectory = run_dir / "trajectory.md"
        prior = trajectory.read_text(encoding="utf-8") if trajectory.is_file() else ""
        gate_note = (
            f"[OBSERVATION] gate passed: {self.gate_command}"
            if gate["ok"]
            else f"[OBSERVATION ERROR] gate failed: {self.gate_command}\n{gate['output'][-2000:]}"
        )
        trajectory.write_text((prior.rstrip() + "\n" + gate_note + "\n").strip() + "\n", encoding="utf-8")

        result = {
            "ok": True,
            "run_id": run_id,
            "task_id": task_id,
            "gate_ok": bool(gate["ok"]),
            "gate_command": self.gate_command,
            "gate_status": gate["status"],
            "session_ok": bool(session.get("ok")),
            "session_error": session.get("error", ""),
            "timed_out": bool(session.get("timedOut")),
            "speech": session.get("speech", ""),
            "changed": diff["files"],
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "deliverable": deliverable,
        }
        result_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        return run_dir

    def delivered(self, run_dir: Path) -> bool:
        try:
            data = json.loads((Path(run_dir) / "result.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        return bool(data.get("gate_ok"))

    def trajectory(self, run_dir: Path, *, obs_trunc: int) -> str:
        path = Path(run_dir) / "trajectory.md"
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return "(no trajectory events)"
        return text[: max(10_000, int(obs_trunc) * 8)]

    def deliverable_text(self, run_dir: Path) -> str:
        path = Path(run_dir) / "deliverable.md"
        try:
            return path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""

    def deliverable_files(self, run_dir: Path) -> dict[str, str]:
        files = {"result.md": self.deliverable_text(run_dir)}
        patch = Path(run_dir) / "diff.patch"
        if patch.is_file():
            files["diff.patch"] = patch.read_text(encoding="utf-8", errors="replace")
        return files

    def score(self, run_dir: Path, task_id: str):
        return None

    # -- helpers -----------------------------------------------------------

    def _clone_base(self, workspace: Path) -> None:
        branches = [self.base_branch, "main", "master"]
        for branch in branches:
            proc = subprocess.run(
                [
                    "git",
                    "clone",
                    "--quiet",
                    "--no-hardlinks",
                    "--branch",
                    branch,
                    "--single-branch",
                    str(self.work_repo),
                    str(workspace),
                ],
                capture_output=True,
                text=True,
            )
            if proc.returncode == 0:
                return
            shutil.rmtree(workspace, ignore_errors=True)
        shutil.copytree(self.work_repo, workspace, ignore=shutil.ignore_patterns(".git"))
        subprocess.run(["git", "-C", str(workspace), "init", "-q"], check=False)
        subprocess.run(["git", "-C", str(workspace), "add", "-A"], check=False)
        subprocess.run(
            ["git", "-C", str(workspace), "-c", "user.email=tune@gatelane", "-c", "user.name=Gatelane Tune", "commit", "-qm", "base"],
            check=False,
        )

    def _install_harness(self, workspace: Path, harness_dir: Path | None) -> None:
        dest = workspace / ".gatelane" / "harness"
        if dest.exists():
            shutil.rmtree(dest)
        source = Path(harness_dir) if harness_dir is not None else self.base_harness()
        if source.is_dir():
            shutil.copytree(source, dest, dirs_exist_ok=True)
        else:
            dest.mkdir(parents=True, exist_ok=True)
        exclude = workspace / ".git" / "info" / "exclude"
        try:
            exclude.parent.mkdir(parents=True, exist_ok=True)
            existing = exclude.read_text(encoding="utf-8") if exclude.is_file() else ""
            if ".gatelane/" not in existing:
                exclude.write_text(existing + "\n.gatelane/\n.evidence/\n", encoding="utf-8")
        except OSError:
            pass

    def _run_agent(self, task_file: Path, workspace: Path, run_dir: Path, timeout: int | None) -> dict:
        script = self.gatelane_root / "bridge" / "src" / "agent-session.mjs"
        cmd = [
            self.node_command,
            str(script),
            "--env",
            str(self.env_path),
            "--mode",
            "task",
            "--prompt-file",
            str(task_file),
            "--cwd",
            str(workspace),
            "--queue-repo",
            str(workspace),
            "--gate",
            self.gate_command,
            "--timeout-min",
            str(self.timeout_min),
            "--output-file",
            str(run_dir / "agent.log"),
            "--trajectory-file",
            str(run_dir / "trajectory.md"),
        ]
        wall = int(timeout or self.timeout_min * 60) + 120
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=wall,
                cwd=str(self.gatelane_root),
            )
        except subprocess.TimeoutExpired:
            return {"ok": False, "error": f"agent session timed out after {wall}s", "timedOut": True, "speech": ""}
        payload: dict = {}
        for line in reversed((proc.stdout or "").splitlines()):
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                payload = json.loads(line)
                break
            except ValueError:
                continue
        if not payload:
            payload = {
                "ok": False,
                "error": (proc.stderr or proc.stdout or f"agent-session exited {proc.returncode}")[-500:],
                "speech": "",
            }
        (run_dir / "agent-meta.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        return payload

    def _run_gate(self, workspace: Path) -> dict:
        if not self.gate_command or self.gate_command == "true":
            return {"ok": True, "status": 0, "output": "no gate"}
        try:
            proc = subprocess.run(
                self.gate_command,
                shell=True,
                cwd=str(workspace),
                capture_output=True,
                text=True,
                timeout=self.gate_timeout,
            )
            output = f"{proc.stdout or ''}{proc.stderr or ''}".strip()
            (workspace.parent / "gate.log").write_text(output + "\n", encoding="utf-8")
            return {"ok": proc.returncode == 0, "status": proc.returncode, "output": output}
        except subprocess.TimeoutExpired:
            return {"ok": False, "status": 124, "output": f"gate timed out after {self.gate_timeout}s"}

    def _diff(self, workspace: Path) -> dict:
        subprocess.run(["git", "-C", str(workspace), "add", "-A", "-N"], capture_output=True, text=True)
        raw = subprocess.run(
            ["git", "-C", str(workspace), "diff", "--no-color", "--", ".", ":(exclude).gatelane"],
            capture_output=True,
            text=True,
        )
        stat = subprocess.run(
            ["git", "-C", str(workspace), "diff", "--stat", "--", ".", ":(exclude).gatelane"],
            capture_output=True,
            text=True,
        )
        names = subprocess.run(
            ["git", "-C", str(workspace), "diff", "--name-only", "--", ".", ":(exclude).gatelane"],
            capture_output=True,
            text=True,
        )
        patch = raw.stdout or ""
        (workspace.parent / "diff.patch").write_text(patch[:200_000], encoding="utf-8")
        return {
            "patch": patch[:20_000],
            "stat": (stat.stdout or "").strip(),
            "files": [line.strip() for line in (names.stdout or "").splitlines() if line.strip()],
        }

    def _write_deliverable(self, run_dir: Path, task_id: str, session: dict, gate: dict, diff: dict) -> str:
        parts = [
            "# Task",
            self.task_prompt(task_id),
            "",
            "# Gate",
            f"command: {self.gate_command}",
            f"result: {'PASSED' if gate['ok'] else 'FAILED'} (exit {gate['status']})",
            "",
            "```",
            (gate.get("output") or "")[-4000:],
            "```",
            "",
            "# Agent reply",
            str(session.get("speech") or session.get("error") or "").strip() or "(none)",
            "",
            "# Files changed",
            diff.get("stat") or "(none)",
            "",
            "# Diff",
            "```diff",
            diff.get("patch") or "",
            "```",
        ]
        text = "\n".join(parts) + "\n"
        (run_dir / "deliverable.md").write_text(text, encoding="utf-8")
        return "result.md"


__all__ = ["GatelaneAdapter", "GatelaneSubstrate", "GATELANE_PROMPTS", "load_env"]
