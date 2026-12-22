#!/usr/bin/env python3
# Copyright 2026 Zelo LLC
# Licensed under the MIT License (see LICENSE at the repository root).
"""Improve a Gatelane queue's harness with harness2's Propose-Probe-Compose loop.

Tasks come from --task (repeatable) or from a queue section (default: the first
entry of Done). Every candidate runs in an isolated clone of the work repo and
is adjudicated by the repo's gate command. A refined harness is written back to
the queue repo's .gatelane/harness/ only when its rollout's gate passed and the
tree actually changed. Runs, evidence and backups stay under .gatelane/tune/.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from gatelane_adapter import GatelaneAdapter, load_env  # noqa: E402
from gatelane_proposer import GatelaneProposer, ScriptedProposer  # noqa: E402

from harness2.core import schedule as SCHED  # noqa: E402
from harness2.core import tree as HT  # noqa: E402

_SECTIONS = {
    "approved": re.compile(r"^###\s+Approved for Execution\s*$", re.I),
    "in-progress": re.compile(r"^###\s+In Progress\s*$", re.I),
    "done": re.compile(r"^###\s+Done\s*$", re.I),
    "backlog": re.compile(r"^###\s+Backlog\s*$", re.I),
}


def queue_entries(text: str, section: str = "done") -> list[str]:
    """Read one queue section's task texts, mirroring bridge/src/queue.mjs."""
    if section not in _SECTIONS:
        raise ValueError(f"unknown queue section {section!r}; expected one of {sorted(_SECTIONS)}")
    lines = str(text or "").split("\n")
    start = next((i for i, line in enumerate(lines) if _SECTIONS[section].match(line.strip())), -1)
    if start < 0:
        raise ValueError(f"queue has no {section} section")
    end = next((i for i in range(start + 1, len(lines)) if re.match(r"^###\s+", lines[i])), len(lines))
    entries: list[str] = []
    current: str | None = None
    for line in lines[start + 1 : end]:
        if re.match(r"^<!--\s*gatelane:sorted\b", line.strip()):
            continue
        marked = re.match(r"^(\d+\.|[-*])\s+(.*)$", line)
        if marked:
            if current is not None:
                entries.append(current.strip())
            current = marked.group(2)
            continue
        if current is None:
            continue
        current += "\n" + (line[3:] if line.startswith("   ") else line)
    if current is not None:
        entries.append(current.strip())
    return [entry for entry in entries if entry.strip() and entry.strip() != "_Empty._"]


def ensure_harness_dir(gatelane_root: Path, node_command: str, harness_dir: Path) -> None:
    module_url = (Path(gatelane_root) / "bridge" / "src" / "harness.mjs").as_uri()
    code = (
        f"import {{ ensureHarness }} from {json.dumps(module_url)};\n"
        "(async () => {\n"
        "  const r = await ensureHarness(process.env.GATELANE_HARNESS_DIR);\n"
        "  if (!r.ok) { console.error(r.error || 'could not create harness'); process.exit(1); }\n"
        "})();\n"
    )
    proc = subprocess.run(
        [node_command, "--input-type=module", "-e", code],
        cwd=str(gatelane_root),
        env={**os.environ, "GATELANE_HARNESS_DIR": str(harness_dir)},
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"could not create {harness_dir}: {(proc.stderr or proc.stdout).strip()}")


def apply_harness_tree(surface, tree: dict[str, str], harness_dir: Path) -> list[str]:
    """Write an adopted tree onto the queue harness, keeping non-surface files."""
    harness_dir.mkdir(parents=True, exist_ok=True)
    old = HT.read_tree(surface, harness_dir)
    changed: list[str] = []
    for rel in sorted(set(old) - set(tree)):
        path = harness_dir / rel
        if path.is_file():
            path.unlink()
            changed.append(f"deleted {rel}")
    for rel, content in sorted(tree.items()):
        if old.get(rel) == content:
            continue
        path = harness_dir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        changed.append(f"wrote {rel}")
    return changed


def pick_adoption(adapter: GatelaneAdapter, task_ids: list[str], runs_root: Path, k: int, mode_token: str):
    """The last task whose final harness passed its gate and differs from base."""
    surface = adapter.substrate.surface()
    base_tree = HT.read_tree(surface, adapter.base_harness())
    ns = SCHED.Namespace(adapter.spec.name, adapter.substrate.name, "agg", k, None, "")
    chosen = None
    for tid in task_ids:
        work = ns.task_dir(runs_root, tid)
        try:
            summary = json.loads((work / "summary.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        sel = (summary.get("selections") or {}).get(mode_token) or {}
        if not sel.get("ok") or not sel.get("chosen_label") or sel.get("chosen_tree_is_base"):
            continue
        run_dir = Path(sel.get("chosen_run_dir") or "")
        if not run_dir.is_dir() or not adapter.delivered(run_dir):
            continue
        harness_dir = work / "harnesses" / str(sel["chosen_label"])
        if not HT.is_tree(surface, harness_dir):
            continue
        tree = HT.read_tree(surface, harness_dir)
        try:
            adapter.validate_tree(tree)
        except ValueError:
            continue
        change = HT.diff_summary(surface, base_tree, tree)
        if not (change["added"] or change["removed"] or change["modified"]):
            continue
        chosen = {
            "task_id": tid,
            "tree": tree,
            "harness_dir": harness_dir,
            "run_dir": run_dir,
            "chosen_label": sel.get("chosen_label"),
            "why": sel.get("why", ""),
            "change": change,
        }
    return chosen


def run_tune(
    *,
    work_repo: Path | str,
    queue_repo: Path | str,
    queue_file: str = "QUEUE.md",
    gate_command: str = "true",
    env_path: Path | str,
    gatelane_root: Path | str,
    tasks: list[str] | None = None,
    section: str = "done",
    max_tasks: int = 1,
    k: int = 1,
    mode: str = "parallel",
    runs_root: Path | str | None = None,
    apply: bool = True,
    base_branch: str = "main",
    domain: str = "repo",
    timeout_min: int = 45,
    node_command: str | None = None,
    proposer=None,
    scripted: bool = False,
) -> dict:
    work_repo = Path(work_repo).expanduser().resolve()
    queue_repo = Path(queue_repo).expanduser().resolve()
    env_path = Path(env_path).expanduser().resolve()
    gatelane_root = Path(gatelane_root).expanduser().resolve()
    node_command = node_command or os.environ.get("GATELANE_NODE") or "node"
    if runs_root is None:
        runs_root = queue_repo / ".gatelane" / "tune"
    runs_root = Path(runs_root).expanduser().resolve()
    runs_root.mkdir(parents=True, exist_ok=True)

    if tasks is None or not tasks:
        queue_path = queue_repo / queue_file
        if not queue_path.is_file():
            raise FileNotFoundError(f"queue file not found: {queue_path}")
        entries = queue_entries(queue_path.read_text(encoding="utf-8"), section)
        if not entries:
            raise ValueError(f"{queue_path} has no tasks in {section}")
        tasks = entries[: max(1, int(max_tasks))]
    tasks = [str(t) for t in tasks if str(t).strip()]
    if not tasks:
        raise ValueError("no tasks to tune; pass --task or add a task to the queue")
    task_ids = [f"task-{i + 1}" for i in range(len(tasks))]
    task_map = dict(zip(task_ids, tasks))

    harness_dir = queue_repo / ".gatelane" / "harness"
    ensure_harness_dir(gatelane_root, node_command, harness_dir)

    adapter = GatelaneAdapter(
        work_repo=work_repo,
        queue_repo=queue_repo,
        queue_file=queue_file,
        gate_command=gate_command,
        env_path=env_path,
        gatelane_root=gatelane_root,
        tasks=task_map,
        runs_root=runs_root,
        domain=domain,
        base_branch=base_branch,
        timeout_min=timeout_min,
        node_command=node_command,
    )
    if proposer is None:
        proposer = (
            ScriptedProposer()
            if scripted
            else GatelaneProposer(
                env_path=env_path,
                gatelane_root=gatelane_root,
                node_command=node_command,
                timeout_min=timeout_min,
                audit_dir=runs_root / "_audit",
            )
        )
    token = SCHED.mode_token(mode)
    print(
        f"tune {work_repo.name}: {len(tasks)} task(s), k={k}, mode={mode}, gate={gate_command!r}",
        flush=True,
    )
    report = SCHED.run_domain(
        domain,
        task_ids,
        k,
        adapter=adapter,
        prop=proposer,
        runs_root=runs_root,
        library_root=runs_root / "library",
        modes=(token,),
        selector_prop=proposer,
    )

    chosen = pick_adoption(adapter, task_ids, runs_root, k, token)
    adoption: dict = {"applied": False, "reason": ""}
    if chosen is None:
        adoption["reason"] = (
            "no refined harness passed its gate and differed from the base harness; "
            "the queue harness is unchanged"
        )
    elif not apply:
        adoption = {
            "applied": False,
            "reason": f"--no-apply: candidate from {chosen['task_id']} not written",
            "task_id": chosen["task_id"],
            "chosen_label": chosen["chosen_label"],
            "change": chosen["change"],
        }
    else:
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        backup = runs_root / "backups" / stamp
        if harness_dir.is_dir():
            shutil.copytree(harness_dir, backup / "harness", dirs_exist_ok=True)
        changed = apply_harness_tree(adapter.substrate.surface(), chosen["tree"], harness_dir)
        adoption = {
            "applied": True,
            "task_id": chosen["task_id"],
            "chosen_label": chosen["chosen_label"],
            "why": chosen["why"],
            "change": chosen["change"],
            "files": changed,
            "backup": str(backup / "harness") if backup.exists() else "",
            "at": stamp,
        }
        print(
            f"adopted harness from {chosen['task_id']} ({chosen['chosen_label']}): "
            f"{len(changed)} file(s) changed in {harness_dir}",
            flush=True,
        )
    (runs_root / "adoption.json").write_text(
        json.dumps({**adoption, "task_ids": task_ids, "mode": mode, "k": k}, indent=2) + "\n",
        encoding="utf-8",
    )
    if not adoption["applied"]:
        print(adoption["reason"], flush=True)
    return {"report": report, "adoption": adoption, "runs_root": str(runs_root), "harness_dir": str(harness_dir)}


def acquire_queue_lock(queue_repo: Path):
    """One tune at a time per queue, so an automatic tune cannot overlap a manual one."""
    try:
        import fcntl
    except ImportError:
        return True
    path = Path(queue_repo) / ".gatelane" / "tune" / ".tune.lock"
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(path, "a+", encoding="utf-8")
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        return None
    handle.seek(0)
    handle.truncate()
    handle.write(str(os.getpid()))
    handle.flush()
    return handle


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--env", default=os.environ.get("GATELANE_ENV", ""), help="Gatelane .env path")
    p.add_argument("--repo", default="", help="work repo (default: AGENT_REPO from .env)")
    p.add_argument("--queue-repo", default="", help="queue repo (default: QUEUE_REPO or work repo)")
    p.add_argument("--queue-file", default="", help="queue file name (default: QUEUE_FILE or QUEUE.md)")
    p.add_argument("--gate", default="", help="gate command (default: GATE_COMMAND from .env)")
    p.add_argument("--base", default="", help="base branch to clone (default: GIT_BASE_BRANCH or main)")
    p.add_argument("--task", action="append", default=[], help="task brief to tune on (repeatable)")
    p.add_argument("--section", default="done", choices=sorted(_SECTIONS), help="queue section to draw tasks from")
    p.add_argument("--max-tasks", type=int, default=1, help="tasks to draw from the section")
    p.add_argument("--k", type=int, default=1, help="harness2 task-level recursion budget")
    p.add_argument("--mode", default="parallel", choices=("parallel", "sequential"), help="recursion mode")
    p.add_argument("--runs-dir", default="", help="output root (default: <queue>/.gatelane/tune)")
    p.add_argument("--no-apply", action="store_true", help="run the loop but do not write the adopted harness")
    p.add_argument("--scripted", action="store_true", help="deterministic proposer for an offline smoke run")
    p.add_argument("--timeout-min", type=int, default=0, help="per-rollout/session timeout (default: TASK_TIMEOUT_MINUTES or 45)")
    p.add_argument("--domain", default="", help="library domain name (default: work repo name)")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    gatelane_root = Path(os.environ.get("GATELANE_ROOT") or HERE.parent.parent).resolve()
    env_path = Path(args.env).expanduser() if args.env else gatelane_root / ".env"
    env = load_env(env_path)
    work_repo = args.repo or env.get("AGENT_REPO", "")
    if not work_repo:
        print("error: no work repo; pass --repo or set AGENT_REPO in .env", file=sys.stderr)
        return 2
    queue_repo = args.queue_repo or env.get("QUEUE_REPO", "") or work_repo
    queue_file = args.queue_file or env.get("QUEUE_FILE", "") or "QUEUE.md"
    gate_command = args.gate or env.get("GATE_COMMAND", "") or "true"
    base_branch = args.base or env.get("GIT_BASE_BRANCH", "") or "main"
    domain = args.domain or Path(work_repo).name
    timeout_min = args.timeout_min or int(env.get("TASK_TIMEOUT_MINUTES") or 45)
    lock = acquire_queue_lock(Path(queue_repo).expanduser().resolve())
    if lock is None:
        print("error: another harness tune is already running for this queue", file=sys.stderr)
        return 1
    try:
        result = run_tune(
            work_repo=work_repo,
            queue_repo=queue_repo,
            queue_file=queue_file,
            gate_command=gate_command,
            env_path=env_path,
            gatelane_root=gatelane_root,
            tasks=args.task or None,
            section=args.section,
            max_tasks=args.max_tasks,
            k=args.k,
            mode=args.mode,
            runs_root=args.runs_dir or None,
            apply=not args.no_apply,
            base_branch=base_branch,
            domain=domain,
            timeout_min=timeout_min,
            scripted=args.scripted,
        )
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    finally:
        try:
            lock.close()
        except Exception:
            pass
    report = result["report"]
    if "done" in report:
        done = int(report.get("done", 0))
    else:
        done = sum(int(d.get("done", 0)) for d in report.get("domains", []))
    return 0 if done > 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
