import asyncio
import threading
from dataclasses import replace
from pathlib import Path

import pytest
from sivkit.storage.change import Change
from sivkit.storage.commit import Commit
from sivkit.storage.commit_graph import BranchMetadata
from sivkit.storage.delta import Delta
from sivkit.storage.hash_tree import build_hash_tree
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.sqlite_vcs_adapter import SqliteVcsAdapter
from sivkit.storage.vcs_adapter import InternalRepoUpdate

from pamet.model.page import Page
from pamet.services.full_change_history_service import (
    FullChangeHistoryService,
    HistoryClosedError,
    HistoryConflictError,
    HistoryUnreadableError,
    ParentMismatchError,
)


def _commit(store: InMemoryStore, page: Page, commit_id: str, parent_id: str) -> Commit:
    delta = Delta.from_changes([Change.create(page)])
    store.apply_delta(delta)
    return Commit(
        id=commit_id,
        parent_id=parent_id,
        snapshot_hash=build_hash_tree(store).root_hash(),
        timestamp=0,
        message="test",
        delta_data=delta.asdict(),
    )


def test_recording_and_fix_update(tmp_path):
    async def check():
        db_path = tmp_path / "change-history.db"
        service = FullChangeHistoryService(db_path)
        project = InMemoryStore()
        c1 = _commit(project, Page(), "c1", "")
        await service.append([c1])

        # An append on a stale parent is rejected and leaves history unchanged.
        with pytest.raises(ParentMismatchError):
            await service.append([_commit(project, Page(), "c2", "wrong")])
        c2 = _commit(project, Page(), "c2", "c1")
        redundant = replace(c2, id="redundant", parent_id="c2")
        await service.append([c2, redundant])
        await service.close()
        cache = SqliteVcsAdapter(db_path)
        cache.save_snapshot("redundant", {})
        cache.close()

        # Reopening restores the head and pages through ordered history.
        service = FullChangeHistoryService(db_path)
        first, has_more = await service.get_commits_page("main", None, 2)
        assert [commit.id for commit in first] == ["c1", "c2"] and has_more
        rest, has_more = await service.get_commits_page("main", "c2", 10)
        assert [commit.id for commit in rest] == ["redundant"] and not has_more

        # A fix computed for an older head is refused.
        fix = InternalRepoUpdate(
            added_commits=[],
            removed_commits=[redundant.metadata()],
            updated_commits=[],
            added_branches=[],
            updated_branches=[BranchMetadata("main", "c2")],
            removed_branches=[],
        )
        with pytest.raises(HistoryConflictError):
            await service.update(fix, "c2")

        # An approved fix moves the head, and recording continues from it.
        assert await service.update(fix, "redundant") == "c2"
        with pytest.raises(ValueError):
            await service.get_commits(["redundant"])
        await service.append([_commit(project, Page(), "c3", "c2")])
        assert (await service.commit_graph()).branch("main").head_commit_id == "c3"
        await service.close()

        # Snapshot caches of the old history are dropped with the fix.
        cache = SqliteVcsAdapter(db_path)
        assert cache.snapshot_commit_ids() == []
        cache.close()

    asyncio.run(check())


@pytest.mark.parametrize("existing_db", [False, True], ids=["absent", "empty"])
def test_unused_history_stays_unwritten(tmp_path, existing_db):
    async def check():
        db_path = tmp_path / "change-history.db"
        if existing_db:
            SqliteVcsAdapter(db_path).close()
        service = FullChangeHistoryService(db_path)
        assert await service.get_commits([]) == []
        branch = (await service.commit_graph()).branch("main")
        assert branch is None or branch.head_commit_id is None
        await service.close()
        assert db_path.exists() == existing_db

    asyncio.run(check())


def test_unreadable_history_moves_aside(tmp_path):
    async def check():
        db_path = tmp_path / "change-history.db"
        garbage = b"not a database" * 100
        db_path.write_bytes(garbage)
        service = FullChangeHistoryService(db_path)

        # Reads and appends report an unreadable database.
        with pytest.raises(HistoryUnreadableError):
            await service.commit_graph()
        with pytest.raises(HistoryUnreadableError):
            await service.append([_commit(InMemoryStore(), Page(), "c1", "")])

        # Starting a new history keeps the old file, and recording starts again.
        moved = Path(await service.start_new_history())
        assert moved.read_bytes() == garbage
        await service.append([_commit(InMemoryStore(), Page(), "c1", "")])
        assert (await service.commit_graph()).branch("main").head_commit_id == "c1"

        # A readable database is never moved aside.
        with pytest.raises(HistoryConflictError):
            await service.start_new_history()
        await service.close()

    asyncio.run(check())


@pytest.mark.parametrize("first_fails", [False, True])
def test_history_shutdown(tmp_path, monkeypatch, first_fails):
    async def check():
        service = FullChangeHistoryService(tmp_path / "history.db")
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()
        order = []

        def blocked_update(update, expected_head):
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5), "history worker timed out"
            order.append("update")
            if first_fails:
                raise OSError("update failed after disconnect")
            return expected_head

        append_commits = service._append

        def append_after(commits):
            order.append("append")
            return append_commits(commits)

        monkeypatch.setattr(service, "_update", blocked_update)
        monkeypatch.setattr(service, "_append", append_after)
        first = asyncio.create_task(
            service.update(InternalRepoUpdate([], [], [], [], [], []), "")
        )
        await asyncio.wait_for(started.wait(), 5)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first

        commit = _commit(InMemoryStore(), Page(), "c1", "")
        append = asyncio.create_task(service.append([commit]))
        await asyncio.sleep(0)
        assert not append.done()
        append.cancel()
        with pytest.raises(asyncio.CancelledError):
            await append

        closing = asyncio.create_task(service.close())
        await asyncio.sleep(0)
        with pytest.raises(HistoryClosedError):
            await service.commit_graph()
        release.set()
        await asyncio.wait_for(closing, 5)
        assert order == ["update", "append"]

        # Neither a disconnected caller nor a failed earlier job loses the append.
        reopened = FullChangeHistoryService(tmp_path / "history.db")
        assert [commit.id for commit in await reopened.get_commits(["c1"])] == ["c1"]
        await reopened.close()

    asyncio.run(check())
