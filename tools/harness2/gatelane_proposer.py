# Copyright 2026 Zelo LLC
# Licensed under the MIT License (see LICENSE at the repository root).
"""Proposer sessions for Gatelane's harness2 sidecar.

A proposer session is one agent turn (the same Cline or Hermes CLI the bridge
runs) inside a temporary copy of the evidence tree, with `context/` present and
the mission as its prompt. For propose/compose stages the agent edits
`context/harness/` in place and we harvest that directory back; for selection
and reflection stages only the reply text is read.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from harness2.core.proposer import Proposer, ProposerError, Reply
from harness2.core.spec import ChannelSpec


def _last_json_line(text: str) -> dict:
    for line in reversed(str(text or "").splitlines()):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            data = json.loads(line)
        except ValueError:
            continue
        if isinstance(data, dict):
            return data
    return {}


class GatelaneProposer(Proposer):
    """Runs proposer sessions through bridge/src/agent-session.mjs."""

    def __init__(
        self,
        *,
        env_path: Path | str,
        gatelane_root: Path | str,
        node_command: str | None = None,
        timeout_min: int = 45,
        audit_dir: Path | str | None = None,
    ) -> None:
        super().__init__(
            ChannelSpec("opencode", "gatelane/agent", steps=120, timeout=int(timeout_min) * 60),
            audit_dir=Path(audit_dir) if audit_dir else None,
        )
        self.env_path = Path(env_path).expanduser().resolve()
        self.gatelane_root = Path(gatelane_root).expanduser().resolve()
        self.node_command = node_command or "node"
        self.timeout_min = int(timeout_min)

    def call(
        self,
        mission: str,
        context_dir: Path | str | None,
        label: str,
        *,
        system: str = "",
        timeout: int | None = None,
        max_attempts: int | None = None,
        harvest: str | None = None,
    ) -> Reply:
        del max_attempts
        wall = int(timeout or self.timeout_min * 60)
        work = Path(tempfile.mkdtemp(prefix="gatelane-prop-"))
        try:
            if context_dir and Path(context_dir).is_dir():
                shutil.copytree(Path(context_dir), work / "context", dirs_exist_ok=True)
            prompt_file = work / "_mission.md"
            prompt_file.write_text(
                (f"{system}\n\n---\n\n" if system else "") + mission, encoding="utf-8"
            )
            script = self.gatelane_root / "bridge" / "src" / "agent-session.mjs"
            cmd = [
                self.node_command,
                str(script),
                "--env",
                str(self.env_path),
                "--mode",
                "raw",
                "--prompt-file",
                str(prompt_file),
                "--cwd",
                str(work),
                "--queue-repo",
                str(work),
                "--output-file",
                str(work / "agent.log"),
                "--trajectory-file",
                str(work / "trajectory.md"),
                "--timeout-min",
                str(self.timeout_min),
            ]
            started = time.time()
            try:
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    timeout=wall + 120,
                    cwd=str(self.gatelane_root),
                )
            except subprocess.TimeoutExpired as exc:
                raise ProposerError(f"[{label}] session timed out after {wall}s") from exc
            payload = _last_json_line(proc.stdout)
            text = str(payload.get("speech") or "").strip()
            if not payload.get("ok") or not text:
                detail = str(payload.get("error") or proc.stderr or proc.stdout or "empty reply")[-400:]
                raise ProposerError(f"[{label}] agent session failed: {detail}")
            workspace = None
            if harvest:
                source = work / harvest
                if source.is_dir():
                    root = Path(self.audit_dir) if self.audit_dir else Path(tempfile.mkdtemp(prefix="gatelane-harvest-"))
                    root.mkdir(parents=True, exist_ok=True)
                    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", label)
                    dest = root / f"{safe}.workspace"
                    shutil.rmtree(dest, ignore_errors=True)
                    shutil.copytree(source, dest)
                    workspace = dest
            reply = Reply(
                label=label,
                text=text,
                ok=True,
                cost_usd=0.0,
                wall_s=round(time.time() - started, 1),
                attempts=1,
                channel="gatelane",
                workspace=workspace,
            )
            self._calls.append(reply)
            return reply
        finally:
            shutil.rmtree(work, ignore_errors=True)


class ScriptedProposer(Proposer):
    """Deterministic proposer for the offline pipeline test and environment smoke.

    It edits the candidate harness by appending one guardrail, answers selector
    missions with the first candidate, and returns a valid reflection block.
    """

    def __init__(self) -> None:
        super().__init__(ChannelSpec("opencode", "gatelane/scripted"))

    def call(
        self,
        mission: str,
        context_dir: Path | str | None,
        label: str,
        *,
        system: str = "",
        timeout: int | None = None,
        max_attempts: int | None = None,
        harvest: str | None = None,
    ) -> Reply:
        del mission, system, timeout, max_attempts, harvest
        root = Path(context_dir) if context_dir else None
        text = ""
        workspace = None
        if label.startswith("select."):
            candidates = sorted((root / "candidates").glob("*.md")) if root else []
            chosen = candidates[0].stem if candidates else "A"
            if not chosen:
                chosen = "A"
            text = f"<why>Scripted choice of the first candidate.</why>\n```choice\n{chosen}\n```"
        elif label.startswith("experience."):
            text = (
                "<edits>\ncomponent: guardrails.md\ncandidates: inv1\n"
                "change: added one guardrail from the scripted proposer\n"
                "observed: the scripted rollout completed\nverdict: helped\n</edits>\n\n"
                "<experience>\ncue: when a task runs in this repository\n"
                "lesson: follow the scripted guardrail\n"
                "evidence: the scripted rollout completed with the gate green\n"
                "confidence: high\n</experience>"
            )
        else:
            harness = root / "harness" if root else None
            if harness and harness.is_dir():
                guardrails = harness / "guardrails.md"
                existing = guardrails.read_text(encoding="utf-8") if guardrails.is_file() else ""
                marker = "Scripted guardrail added by the tuning script."
                if marker not in existing:
                    guardrails.parent.mkdir(parents=True, exist_ok=True)
                    guardrails.write_text(
                        (existing.rstrip() + "\n" if existing.strip() else "") + f"- {marker}\n",
                        encoding="utf-8",
                    )
                workspace = harness
            text = "<notes>Scripted: added one guardrail line.</notes>"
        reply = Reply(label=label, text=text, ok=True, attempts=1, workspace=workspace)
        self._calls.append(reply)
        return reply


__all__ = ["GatelaneProposer", "ScriptedProposer"]
