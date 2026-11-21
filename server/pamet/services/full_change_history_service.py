"""Change history: a copy of the project's commits in a separate SQLite repo.

The web app's storage worker appends commits and verifies and reconciles history
when recording starts, automatically committing any missing project changes.
The history view checks all history and applies fixes that the user approved.
The service owns serial worker execution and drains admitted work on close.
Public methods run on the owner loop; private database methods run in workers.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any, ParamSpec, TypeVar

from sivkit.libs.model import Entity, load_from_dict
from sivkit.storage.commit import Commit
from sivkit.storage.commit_graph import BranchMetadata, CommitGraph
from sivkit.storage.delta import Delta
from sivkit.storage.hash_tree import build_hash_tree
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.sqlite_vcs_adapter import SqliteVcsAdapter
from sivkit.storage.vcs_adapter import InternalRepoUpdate
from sivkit.util import get_new_id
from sqlalchemy.exc import DatabaseError

from pamet.storage.history_integrity import (
    HistoryIntegrityError,
    backup_database,
    check_history,
    history_chain,
    plan_fix,
    replay,
    state_delta,
)

log = logging.getLogger(__name__)

BRANCH = "main"
T = TypeVar("T")
P = ParamSpec("P")


class ParentMismatchError(Exception):
    pass


class HistoryClosedError(RuntimeError):
    pass


class HistoryCheckInProgressError(RuntimeError):
    pass


class HistoryVerificationError(ValueError):
    pass


class IntegrityRunningError(RuntimeError):
    pass


class HistoryCommitNotFoundError(KeyError):
    pass


def _repository_update(
    added_commits: list[Commit] | None = None,
    added_branches: list[BranchMetadata] | None = None,
    updated_branches: list[BranchMetadata] | None = None,
) -> InternalRepoUpdate:
    return InternalRepoUpdate(
        added_commits=added_commits or [],
        removed_commits=[],
        updated_commits=[],
        added_branches=added_branches or [],
        updated_branches=updated_branches or [],
        removed_branches=[],
    )


class FullChangeHistoryService:
    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._lock = asyncio.Lock()
        self._tasks: set[asyncio.Task] = set()
        self._close_task: asyncio.Task | None = None
        self._closing = False
        self._adapter: SqliteVcsAdapter | None = None
        self._head_commit_id = ""
        self._integrity_task: asyncio.Task | None = None
        self._verification_task: asyncio.Task | None = None
        self._verification_snapshot_hash: str | None = None
        self._verification_cancel: threading.Event | None = None
        self._integrity_cancel: threading.Event | None = None

    def _start_worker_task(
        self, method: Callable[P, T], *args: P.args, **kwargs: P.kwargs
    ) -> asyncio.Task[T]:
        """Run a private database method serially; retain it until close can drain it."""
        if self._closing:
            raise HistoryClosedError("Change history is closing")

        async def run() -> T:
            async with self._lock:
                return await asyncio.to_thread(method, *args, **kwargs)

        task = asyncio.create_task(run())
        self._tasks.add(task)
        task.add_done_callback(self._task_done)
        return task

    def _task_done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if not task.cancelled():
            task.exception()  # Retrieve failures even when the caller disconnected.

    async def append(self, commits: list[Commit]) -> str:
        """Append one batch, preserving order with checks, repairs and reads."""
        return await asyncio.shield(self._start_worker_task(self._append, commits))

    async def verify_and_reconcile(
        self, entities: list[dict[str, Any]], snapshot_hash: str
    ) -> dict[str, Any]:
        if self._verification_task is not None and not self._verification_task.done():
            if snapshot_hash != self._verification_snapshot_hash:
                raise HistoryCheckInProgressError(
                    "A check for a different project snapshot is already running"
                )
            task = self._verification_task
        else:
            cancel = threading.Event()
            task = self._start_worker_task(
                self._verify_and_reconcile, entities, snapshot_hash, cancel
            )
            self._verification_task = task
            self._verification_snapshot_hash = snapshot_hash
            self._verification_cancel = cancel
            task.add_done_callback(self._verification_done)
        return await asyncio.shield(task)

    def _verification_done(self, task: asyncio.Task) -> None:
        if self._verification_task is task:
            self._verification_task = None
            self._verification_snapshot_hash = None
            self._verification_cancel = None

    async def commit_graph(self) -> CommitGraph:
        return await asyncio.shield(self._start_worker_task(self._commit_graph))

    async def get_commits(self, ids: list[str]) -> list[Commit]:
        return await asyncio.shield(self._start_worker_task(self._get_commits, ids))

    async def get_commits_page(
        self, branch: str, from_id: str | None, count: int
    ) -> tuple[list[Commit], bool]:
        return await asyncio.shield(
            self._start_worker_task(self._get_commits_page, branch, from_id, count)
        )

    def start_check(
        self, head: list[Entity], on_progress: Callable[[dict], None]
    ) -> asyncio.Future[dict]:
        """Check all history against the project state `head` and propose a fix."""
        return self._start_integrity(self._run_check, on_progress, head)

    def start_fix(
        self,
        head: list[Entity],
        proposal: dict[str, Any],
        on_progress: Callable[[dict], None],
    ) -> asyncio.Future[dict]:
        """Check again, and if the approved fix still holds, back up and apply it."""
        return self._start_integrity(self._apply_fix, on_progress, head, proposal)

    def _start_integrity(
        self,
        method: Callable[..., dict],
        on_progress: Callable[[dict], None],
        *args: Any,
    ) -> asyncio.Future[dict]:
        """Start a check or fix independent of its stream; progress runs in the worker."""
        if self._integrity_task is not None and not self._integrity_task.done():
            raise IntegrityRunningError("An integrity operation is already running")
        # Admission is synchronous so the route can reject a second run before
        # returning its StreamingResponse. The returned future is cancellation-safe.
        cancel = threading.Event()
        self._integrity_task = self._start_worker_task(
            method, *args, on_progress, cancel
        )
        self._integrity_cancel = cancel
        self._integrity_task.add_done_callback(self._integrity_done)
        return asyncio.shield(self._integrity_task)

    def _integrity_done(self, task: asyncio.Task) -> None:
        if self._integrity_task is task:
            self._integrity_cancel = None

    async def close(self) -> None:
        """Refuse new work, drain admitted jobs and close SQLite. Safe to repeat."""
        if self._close_task is None:
            self._closing = True
            if self._verification_cancel is not None:
                self._verification_cancel.set()
            if self._integrity_cancel is not None:
                self._integrity_cancel.set()
            self._close_task = asyncio.create_task(self._drain_and_close())
            self._close_task.add_done_callback(self._task_done)
        await asyncio.shield(self._close_task)

    async def _drain_and_close(self) -> None:
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        await asyncio.to_thread(self._close)

    def _load_existing_history(self) -> SqliteVcsAdapter | None:
        """Lazily load existing history without creating a database or branch."""
        if self._adapter is None:
            if not self._db_path.exists():
                return None
            adapter = SqliteVcsAdapter(self._db_path)
            try:
                branch = adapter.get_commit_graph().branch(BRANCH)
            except Exception:
                adapter.close()
                raise
            if branch is not None:
                self._head_commit_id = branch.head_commit_id or ""
            self._adapter = adapter
        return self._adapter

    def _ensure_history_created(self) -> SqliteVcsAdapter:
        """Lazily create the database and main branch before writing history."""
        adapter = self._load_existing_history()
        if adapter is None:
            adapter = SqliteVcsAdapter(self._db_path)
            self._adapter = adapter
        if adapter.get_commit_graph().branch(BRANCH) is None:
            adapter.apply_update(
                _repository_update(added_branches=[BranchMetadata(BRANCH, None)])
            )
        return adapter

    def _append_commits(self, adapter: SqliteVcsAdapter, commits: list[Commit]) -> None:
        expected_parent_id = self._head_commit_id
        for commit in commits:
            if commit.parent_id != expected_parent_id:
                raise ParentMismatchError(
                    f"Commit {commit.id} has parent {commit.parent_id!r}, "
                    f"expected {expected_parent_id!r}"
                )
            expected_parent_id = commit.id
        adapter.apply_update(
            _repository_update(
                added_commits=commits,
                updated_branches=[BranchMetadata(BRANCH, expected_parent_id)],
            )
        )
        self._head_commit_id = expected_parent_id

    def _append(self, commits: list[Commit]) -> str:
        """Append commits on top of the head. Returns the new head id."""
        adapter = self._ensure_history_created()
        self._append_commits(adapter, commits)
        return self._head_commit_id

    def _replay_history(self, cancel: threading.Event):
        """Strictly replay the main branch; an empty store when there is no history."""
        try:
            adapter = self._load_existing_history()
            ids = (
                history_chain(adapter.get_commit_graph(), BRANCH)
                if adapter is not None
                else []
            )
            result = replay(adapter, ids, stop=cancel)  # type: ignore[arg-type]
        except InterruptedError as exc:
            raise HistoryClosedError("Change history is closing") from exc
        except DatabaseError as exc:
            raise HistoryVerificationError(
                f"History database is unreadable: {exc}. Open history to review a fix."
            ) from exc
        if result.error is not None:
            raise HistoryVerificationError(
                f"{result.error}. Open history to review a fix."
            )
        return result

    def _build_reconciliation_commit(self, delta: Delta, head: list[Entity]) -> Commit:
        """Hash the target using the same Python models as history verification."""
        target_store = InMemoryStore()
        target_store.load_data(head)
        return Commit(
            id=get_new_id(),
            parent_id=self._head_commit_id,
            snapshot_hash=build_hash_tree(target_store).root_hash(),
            timestamp=int(time.time() * 1000),
            message="History patch",
            delta_data=delta.asdict(),
        )

    def _verify_and_reconcile(
        self,
        entities: list[dict[str, Any]],
        snapshot_hash: str,
        cancel: threading.Event,
    ) -> dict:
        """Strictly replay history and append a History patch if the project differs."""
        if cancel.is_set():
            raise HistoryClosedError("Change history is closing")
        replayed = self._replay_history(cancel)
        hashes_disagree = False
        if replayed.tree.root_hash() != snapshot_hash:
            if cancel.is_set():
                raise HistoryClosedError("Change history is closing")
            head = [load_from_dict(dict(data)) for data in entities]
            reconciliation_delta = state_delta(list(replayed.store.find()), head)
            if reconciliation_delta.is_empty():
                hashes_disagree = True
            else:
                patch = self._build_reconciliation_commit(reconciliation_delta, head)
                if cancel.is_set():
                    raise HistoryClosedError("Change history is closing")
                # From here through append is one accepted history write; let
                # it finish if shutdown starts while SQLite is being updated.
                adapter = self._ensure_history_created()
                self._append_commits(adapter, [patch])
                hashes_disagree = patch.snapshot_hash != snapshot_hash
                log.info("Patched change history with %s", patch.id)
        return {
            "head_id": self._head_commit_id,
            "mismatches": len(replayed.mismatches),
            "hashes_disagree": hashes_disagree,
        }

    def _commit_graph(self) -> CommitGraph:
        adapter = self._load_existing_history()
        if adapter is None:
            graph = CommitGraph()
            graph.create_branch(BRANCH)
            return graph
        return adapter.get_commit_graph()

    def _get_commits(self, ids: list[str]) -> list[Commit]:
        adapter = self._load_existing_history()
        return adapter.get_commits(ids) if adapter is not None else []

    def _get_commits_page(
        self, branch: str, from_id: str | None, count: int
    ) -> tuple[list[Commit], bool]:
        commits = self._commit_graph().branch_commits(branch)
        start = 0
        if from_id:
            for index, commit in enumerate(commits):
                if commit.id == from_id:
                    start = index + 1
                    break
            else:
                raise HistoryCommitNotFoundError(from_id)
        selected = commits[start : start + count]
        return self._get_commits(
            [commit.id for commit in selected]
        ), start + count < len(commits)

    def _run_check(
        self,
        head: list[Entity],
        on_progress: Callable[[dict], None],
        cancel: threading.Event,
    ) -> dict:
        """Report problems and one proposed fix. Never writes."""
        try:
            adapter = self._load_existing_history()
            if adapter is None:
                return {
                    "total": 0,
                    "problems": [],
                    "proposal": None,
                    "history_error": None,
                }
            result = check_history(
                adapter, BRANCH, head, on_progress=on_progress, stop=cancel
            )
        except InterruptedError as exc:
            raise HistoryClosedError("Change history is closing") from exc
        except HistoryIntegrityError as exc:
            raise HistoryVerificationError(str(exc)) from exc
        except DatabaseError as exc:
            message = f"History database is unreadable: {exc}"
            result = {
                "total": 0,
                "problems": [{"type": "unreadable_db", "message": message}],
                "proposal": {
                    "description": f"{message}. Rename the database file and "
                    "start a new history.",
                    "new_history": True,
                },
            }
        problem = next(iter(result["problems"]), None)
        return {**result, "history_error": problem["message"] if problem else None}

    def _apply_fix(
        self,
        head: list[Entity],
        proposal: dict[str, Any],
        on_progress: Callable[[dict], None],
        cancel: threading.Event,
    ) -> dict:
        """Apply an approved fix if a rerun proposes it again. A rejected fix writes nothing."""
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        if proposal.get("new_history"):
            try:
                self._replay_history(cancel)
            except HistoryVerificationError as exc:
                if isinstance(exc.__cause__, DatabaseError):
                    return self._start_new_history(timestamp)
            raise HistoryVerificationError(
                "Fix rejected: the history database is readable"
            )
        adapter = self._load_existing_history()
        if adapter is None:
            raise HistoryVerificationError("There is no history to fix")
        try:
            update = plan_fix(
                adapter, BRANCH, head, proposal, on_progress=on_progress, stop=cancel
            )
        except InterruptedError as exc:
            raise HistoryClosedError("Change history is closing") from exc
        except HistoryIntegrityError as exc:
            raise HistoryVerificationError(f"Fix rejected: {exc}") from exc
        backup = self._db_path.with_name(f"{self._db_path.stem}.backup-{timestamp}.db")
        backup_database(self._db_path, backup)
        adapter.apply_update(update)
        # Snapshot caches can refer to removed or changed commits.
        for commit_id in adapter.snapshot_commit_ids():
            adapter.delete_snapshot(commit_id)
        branch = adapter.get_commit_graph().branch(BRANCH)
        self._head_commit_id = (branch.head_commit_id if branch else None) or ""
        return {
            "head_id": self._head_commit_id,
            "backup_path": str(backup),
            "history_error": None,
        }

    def _start_new_history(self, timestamp: str) -> dict:
        """Move the database aside. The next startup check starts a new history."""
        if self._adapter is not None:
            self._adapter.close()
            self._adapter = None
        moved = self._db_path.with_name(f"{self._db_path.stem}.broken-{timestamp}.db")
        for suffix in ("", "-wal", "-shm", "-journal"):
            source = Path(f"{self._db_path}{suffix}")
            if source.exists():
                source.rename(f"{moved}{suffix}")
        self._head_commit_id = ""
        return {"head_id": "", "backup_path": str(moved), "history_error": None}

    def _close(self) -> None:
        if self._adapter is not None:
            self._adapter.close()
            self._adapter = None
        log.info("FullChangeHistoryService closed (db: %s)", self._db_path)
