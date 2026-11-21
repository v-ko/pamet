"""Strict replay of one history branch and its repair by forward healing.

History is best effort, but every stored delta must stay strictly replayable:
each change must find the state that its old values describe. Healing replays
from the root and fixes each fault at the commit where it occurs. It discards a
commit that repeats the state, or adds a History repair before the commit that
sets the state its old values describe. The user approves the proposed actions,
and a fix is written only if a rerun proposes the same actions.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from collections.abc import Callable, Iterator
from contextlib import closing
from dataclasses import dataclass, field, replace
from functools import cache, partial
from pathlib import Path
from typing import Any

from sivkit.libs.model import Entity, dump_to_dict, load_from_dict, transformed_entity
from sivkit.storage.change import Change, ChangeTypes
from sivkit.storage.commit import Commit
from sivkit.storage.commit_graph import BranchMetadata, CommitGraph
from sivkit.storage.delta import Delta
from sivkit.storage.hash_tree import HashTree, build_hash_tree, update_hash_tree
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.vcs_adapter import InternalRepoUpdate, VcsAdapter
from sivkit.util import get_new_id

BATCH_SIZE = 500
Progress = Callable[[dict], None] | None
_CHANGE_ORDER = {ChangeTypes.CREATE: 0, ChangeTypes.UPDATE: 1, ChangeTypes.DELETE: 2}


class HistoryIntegrityError(ValueError):
    pass


def backup_database(source: Path, destination: Path) -> None:
    """Copy a consistent SQLite snapshot."""
    with closing(
        sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)
    ) as src:
        with closing(sqlite3.connect(destination)) as dst:
            src.backup(dst)


def history_chain(graph: CommitGraph, branch: str) -> list[str]:
    """Commit IDs from the oldest reachable commit to the head.

    The walk stops at a missing or repeated parent. Replay then reports the
    first commit's parent link as broken.
    """
    head = graph.branch(branch)
    ids: list[str] = []
    seen: set[str] = set()
    current = head.head_commit_id if head else None
    while current and current not in seen:
        commit = graph.commit(current)
        if commit is None:
            break
        seen.add(current)
        ids.append(current)
        current = commit.parent_id
    ids.reverse()
    return ids


def _read(adapter: VcsAdapter, ids: list[str]) -> Iterator[Commit]:
    for start in range(0, len(ids), BATCH_SIZE):
        yield from adapter.get_commits(ids[start : start + BATCH_SIZE])


def _verify_reverse_matches_state(store: InMemoryStore, change: Change) -> None:
    """Raise if the state does not hold the values that `change` replaces."""
    entity = store.find_one(id=change.entity_id)
    if entity is None or not (change.is_update() or change.is_delete()):
        return  # The store itself rejects a missing or an existing entity.
    # Both sides go through the model, so defaults and dropped fields do not count.
    if change.is_delete():
        expected = load_from_dict(dict(change.reverse_component))
    else:
        expected = transformed_entity(entity, change.reversed())
    if dump_to_dict(expected) != dump_to_dict(entity):
        raise ValueError(f"the old values of {change.entity_id} do not match the state")


def _apply(store: InMemoryStore, delta: Delta) -> Delta:
    """Apply strictly. On failure the store is unchanged."""
    # A delta holds one change per entity, so the checks do not depend on each other.
    for change in delta.changes():
        _verify_reverse_matches_state(store, change)
    return store.apply_delta(delta)


def _step(store: InMemoryStore, tree: HashTree, delta: Delta) -> None:
    """Apply strictly and update `tree`. On failure the store is unchanged,
    but `tree` can be stale."""
    applied = _apply(store, delta)
    try:
        update_hash_tree(tree, store, applied)
    except Exception:
        _apply(store, applied.reversed())
        raise


def _stop_check(stop: threading.Event | None) -> None:
    if stop is not None and stop.is_set():
        raise InterruptedError("History replay stopped")


@dataclass
class Replay:
    """Result of a strict replay.

    `store` and `tree` hold the state after the last good commit. If `error` is
    set, replay stopped at index `applied_commits_count`.
    """

    store: InMemoryStore
    tree: HashTree
    applied_commits_count: int = 0
    error: str | None = None
    mismatches: dict[str, str] = field(default_factory=dict)  # ID -> computed hash


def _replay_error(commit: Commit, index: int, reason: object) -> str:
    return f"Commit {commit.id} (index {index}) cannot be replayed: {reason}"


def _parent_error(commit: Commit) -> str:
    return f"its parent {commit.parent_id!r} does not precede it in history"


def replay(
    adapter: VcsAdapter,
    ids: list[str],
    *,
    on_progress: Progress = None,
    stop: threading.Event | None = None,
) -> Replay:
    """Replay commits strictly from an empty store and compare stored hashes."""
    store = InMemoryStore()
    result = Replay(store, build_hash_tree(store))
    parent = ""
    for index, commit in enumerate(_read(adapter, ids)):
        _stop_check(stop)
        try:
            if commit.parent_id != parent:
                raise ValueError(_parent_error(commit))
            _step(store, result.tree, Delta.from_data(commit.delta_data or {}))
        except Exception as exc:
            result.error = _replay_error(commit, index, exc)
            return result
        computed = result.tree.root_hash()
        if commit.snapshot_hash != computed:
            result.mismatches[commit.id] = computed
        result.applied_commits_count = index + 1
        parent = commit.id
        if on_progress is not None:
            on_progress({"type": "progress", "index": index + 1, "total": len(ids)})
    return result


def state_delta(old: list[Entity], new: list[Entity]) -> Delta:
    """Field-level changes from entities `old` to `new`.

    Creates come first and deletes last, so parents exist when children move.
    """
    # A Delete > Create merge keeps only the changed fields.
    delta = Delta.from_changes([Change.delete(entity) for entity in old])
    delta.merge_with_priority(Delta.from_changes([Change.create(e) for e in new]))
    changes = sorted(delta.changes(), key=lambda change: _CHANGE_ORDER[change.type()])
    return Delta.from_changes(changes)


def _repeats_state(store: InMemoryStore, delta: Delta) -> bool:
    """Whether the state already holds what `delta` leads to."""
    for change in delta.changes():
        if change.is_empty():
            continue
        entity = store.find_one(id=change.entity_id)
        if change.is_delete():
            if entity is not None:
                return False
            continue
        if entity is None:
            return False
        if change.is_create():
            target = load_from_dict(dict(change.forward_component))
        else:
            target = transformed_entity(entity, change)
        if dump_to_dict(target) != dump_to_dict(entity):
            return False
    return True


def _backward_state(
    adapter: VcsAdapter,
    ids: list[str],
    head: list[Entity],
    stop: threading.Event | None,
) -> InMemoryStore:
    """The state before `ids[0]`, made by undoing `ids` from `head`.

    Best effort: an undo change that does not apply is skipped.
    """
    store = InMemoryStore()
    store.load_data([entity.copy() for entity in head])
    for commit in _read(adapter, ids[::-1]):
        _stop_check(stop)
        for change in Delta.from_data(commit.delta_data or {}).reversed().changes():
            try:
                store.apply_delta(Delta.from_changes([change]))
            except Exception:
                pass
    return store


def _patch(
    store: InMemoryStore, delta: Delta, backward: Callable[[], InMemoryStore]
) -> Delta:
    """State changes that lead to the state that the old values of `delta` describe.

    An updated entity that the state lacks comes from the `backward` state.
    """
    old: list[Entity] = []
    new: list[Entity] = []
    for change in delta.changes():
        if change.is_empty():
            continue
        entity = store.find_one(id=change.entity_id)
        target = None
        if change.is_delete():
            target = load_from_dict(dict(change.reverse_component))
        elif change.is_update():
            base = entity
            if base is None:
                base = backward().find_one(id=change.entity_id)
            if base is not None:
                target = transformed_entity(base, change.reversed())
        if entity is not None:
            old.append(entity)
        if target is not None:
            new.append(target)
    return state_delta(old, new)


@dataclass
class Healing:
    """JSON actions that make history strictly replayable, and the problems found."""

    actions: list[dict[str, Any]] = field(default_factory=list)
    problems: list[dict[str, Any]] = field(default_factory=list)


def heal(
    adapter: VcsAdapter,
    ids: list[str],
    head: list[Entity],
    *,
    on_progress: Progress = None,
    stop: threading.Event | None = None,
) -> Healing:
    """Replay strictly from the root and fix each fault at its commit.

    A failing commit that repeats the state is discarded. Otherwise a patch
    before it sets the state that its old values describe. Entities that the
    delta does not hold come from undoing later commits from `head`. Stored
    hashes that differ from the healed replay are updated.
    """
    store = InMemoryStore()
    tree = build_hash_tree(store)
    result = Healing()
    mismatches: list[str] = []
    for index, commit in enumerate(_read(adapter, ids)):
        _stop_check(stop)
        # The chain follows parent links, so only the first commit can break here.
        if commit.parent_id != (ids[index - 1] if index else ""):
            message = _replay_error(commit, index, _parent_error(commit))
            result.problems.append(_problem(commit, message))
            result.actions.append({"type": "relink", "commit_id": commit.id})
        delta = Delta.from_data(commit.delta_data or {})
        discarded = False
        try:
            _step(store, tree, delta)
        except Exception as exc:
            tree = build_hash_tree(store)
            result.problems.append(_problem(commit, _replay_error(commit, index, exc)))
            discarded = _repeats_state(store, delta)
            if discarded:
                result.actions.append({"type": "discard", "commit_id": commit.id})
            else:
                backward = cache(
                    partial(_backward_state, adapter, ids[index:], head, stop)
                )
                patch = _patch(store, delta, backward)
                try:
                    _step(store, tree, patch)
                    patch_hash = tree.root_hash()
                    _step(store, tree, delta)
                except Exception as retry_exc:
                    raise HistoryIntegrityError(
                        f"No fix found for commit {commit.id}: {retry_exc}"
                    ) from retry_exc
                result.actions.append(
                    {
                        "type": "patch",
                        "commit_id": commit.id,
                        "delta": patch.asdict(),
                        "snapshot_hash": patch_hash,
                    }
                )
        if not discarded:
            computed = tree.root_hash()
            if commit.snapshot_hash != computed:
                mismatches.append(commit.id)
                result.actions.append(
                    {
                        "type": "rehash",
                        "commit_id": commit.id,
                        "snapshot_hash": computed,
                    }
                )
        if on_progress is not None:
            on_progress({"type": "progress", "index": index + 1, "total": len(ids)})
    if mismatches:
        result.problems.append(
            {
                "type": "hash_mismatch",
                "commit_ids": mismatches,
                "message": f"{len(mismatches)} commits store a hash "
                "that differs from replay",
            }
        )
    return result


def _problem(commit: Commit, message: str) -> dict[str, Any]:
    return {"type": "replay_error", "commit_id": commit.id, "message": message}


def _describe(actions: list[dict[str, Any]]) -> str:
    parts = []
    for action in actions:
        commit_id = action["commit_id"]
        if action["type"] == "relink":
            parts.append(f"Make {commit_id} the first commit.")
        elif action["type"] == "discard":
            parts.append(f"Discard {commit_id}, which repeats the state before it.")
        elif action["type"] == "patch":
            parts.append(
                f"Add a History repair before {commit_id} that changes "
                f"{len(action['delta'])} entities."
            )
    rehashed = sum(action["type"] == "rehash" for action in actions)
    if rehashed:
        parts.append(f"Update {rehashed} stored hashes.")
    if any(action["type"] == "patch" for action in actions):
        parts.append(
            "A History repair stands for changes that history did not record. "
            "Their time and order are lost."
        )
    return " ".join(parts)


def check_history(
    adapter: VcsAdapter,
    branch: str,
    head: list[Entity],
    *,
    on_progress: Progress = None,
    stop: threading.Event | None = None,
) -> dict[str, Any]:
    """Report problems and propose the healing actions. `head` is the project state."""
    ids = history_chain(adapter.get_commit_graph(), branch)
    result = heal(adapter, ids, head, on_progress=on_progress, stop=stop)
    proposal = None
    if result.actions:
        proposal = {"description": _describe(result.actions), "actions": result.actions}
    return {"total": len(ids), "problems": result.problems, "proposal": proposal}


def plan_fix(
    adapter: VcsAdapter,
    branch: str,
    head: list[Entity],
    proposal: dict[str, Any],
    *,
    on_progress: Progress = None,
    stop: threading.Event | None = None,
) -> InternalRepoUpdate:
    """Heal again and return the repository update, if the approved actions still hold.

    The actions are not trusted: they must match the rerun exactly.
    """
    graph = adapter.get_commit_graph()
    ids = history_chain(graph, branch)
    actions = heal(adapter, ids, head, on_progress=on_progress, stop=stop).actions
    # Compare in JSON form, as the client sees them.
    if not actions or json.loads(json.dumps(actions)) != proposal.get("actions"):
        raise HistoryIntegrityError(
            "History or the project changed after the check. Check again."
        )
    by_type: dict[str, dict[str, dict[str, Any]]] = {}
    for action in actions:
        by_type.setdefault(action["type"], {})[action["commit_id"]] = action
    discarded = by_type.get("discard", {})
    patches = by_type.get("patch", {})
    hashes = {i: a["snapshot_hash"] for i, a in by_type.get("rehash", {}).items()}

    added: list[Commit] = []
    parents: dict[str, str] = {}
    parent = ""
    for commit_id in ids:
        if commit_id in discarded:
            continue
        stored = graph.commit(commit_id)
        if commit_id in patches:
            repair = Commit(
                id=get_new_id(),
                parent_id=parent,
                snapshot_hash=patches[commit_id]["snapshot_hash"],
                timestamp=stored.timestamp,
                message="History repair",
                delta_data=patches[commit_id]["delta"],
            )
            added.append(repair)
            parent = repair.id
        if stored.parent_id != parent:
            parents[commit_id] = parent
        parent = commit_id
    updated = [
        replace(
            commit,
            parent_id=parents.get(commit.id, commit.parent_id),
            snapshot_hash=hashes.get(commit.id, commit.snapshot_hash),
        )
        for commit in adapter.get_commits(list(parents.keys() | hashes.keys()))
    ]
    return InternalRepoUpdate(
        added_commits=added,
        removed_commits=[graph.commit(i) for i in discarded],
        updated_commits=updated,
        added_branches=[],
        updated_branches=(
            [BranchMetadata(branch, parent or None)] if parent != ids[-1] else []
        ),
        removed_branches=[],
    )
