"""Inbound disk-to-store reconciliation for Pamet canvas files.

Parses changed ``*.canvas.html`` files off-thread into staged
``UnknownFieldBuffer`` instances, then reconciles a ``FolderDiff`` against
``disk_index``, ``unknown_fields``, ``problems``, and ``store`` on the event
loop under ``PFM.mutation_lock``.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from sivkit.libs.model import Entity, UnknownFieldBuffer
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta

from pamet.model.page import Page
from pamet.model.service_state import ProjectProblem
from pamet.storage.disk_index import DiskEntry, Fingerprint, file_fingerprint
from pamet.storage.folder_watcher import FolderDiff
from pamet.storage.pamet_in_memory_store import PametInMemoryStore
from pamet.storage.service_utils import (
    CanvasParseError,
    ForeignCanvasFile,
    read_canvas_file,
)


@dataclass
class ParsedCanvasFile:
    fingerprint: Fingerprint | None
    entities: dict[str, Entity]
    unknown_fields: UnknownFieldBuffer


@dataclass
class ParsedBatch:
    parsed: dict[str, ParsedCanvasFile] = field(default_factory=dict)
    parse_errors: dict[str, str] = field(default_factory=dict)
    foreign_files: set[str] = field(default_factory=set)


def parse_canvas_files(
    repo_root: Path,
    files: dict[str, Fingerprint | None],
) -> ParsedBatch:
    """Worker-thread helper: parse changed canvas files into staged UnknownFieldBuffers."""
    batch = ParsedBatch()
    for rel, fp in files.items():
        # Stat before reading so any edit during read shows as a new fingerprint.
        cur_fp = file_fingerprint(repo_root / rel) if fp is None else fp
        file_buf = UnknownFieldBuffer()
        try:
            entities = read_canvas_file(
                repo_root / rel, repo_root, unknown_buffer=file_buf
            )
        except ForeignCanvasFile:
            batch.foreign_files.add(rel)
        except CanvasParseError as exc:
            batch.parse_errors[rel] = str(exc)
        else:
            batch.parsed[rel] = ParsedCanvasFile(
                fingerprint=cur_fp, entities=entities, unknown_fields=file_buf
            )
    return batch


class CanvasReconciler:
    """Reconciles ``FolderDiff`` batches into ``PametInMemoryStore``."""

    def __init__(
        self,
        repo_root: Path,
        store: PametInMemoryStore,
        disk_index: dict[str, DiskEntry],
        unknown_fields: UnknownFieldBuffer,
        problems: dict[str, ProjectProblem],
    ):
        self.repo_root = repo_root
        self.store = store
        self.disk_index = disk_index
        self.unknown_fields = unknown_fields
        self.problems = problems

    def record_root_missing(self) -> bool:
        problems_before = dict(self.problems)
        self.problems[""] = {
            "kind": "unlisted_folder",
            "path": "",
            "reason": "Project folder not found",
        }
        return self.problems != problems_before

    def duplicate_paths(self) -> set[str]:
        return {
            rel
            for rel, entry in self.disk_index.items()
            if entry.role == "duplicate"
            or self.problems.get(rel, {}).get("kind") == "duplicate_id"
        }

    def _update_folder_problems(self, diff: FolderDiff) -> None:
        if self.problems.get("", {}).get("kind") == "unlisted_folder":
            self.problems.pop("", None)
        for rel_dir, reason in diff.incomplete_dirs.items():
            self.problems[rel_dir] = {
                "kind": "unlisted_folder",
                "path": rel_dir,
                "reason": reason,
            }
        for rel_dir in diff.complete_dirs:
            prob = self.problems.get(rel_dir)
            if prob and prob["kind"] == "unlisted_folder":
                self.problems.pop(rel_dir, None)

        # Clear stale unlisted_folder problems for folders that were deleted.
        for prob_path in list(self.problems):
            prob = self.problems[prob_path]
            if prob["kind"] != "unlisted_folder" or not prob_path:
                continue
            if prob_path in diff.incomplete_dirs or prob_path in diff.complete_dirs:
                continue
            parent = Path(prob_path).parent.as_posix()
            parent = "" if parent == "." else parent
            if parent in diff.complete_dirs and prob_path not in diff.seen_dirs:
                self.problems.pop(prob_path, None)

    def _diff_entity_changes(
        self,
        old_ids: tuple[str, ...],
        new_entities: dict[str, Entity],
        changes: list[Change],
    ) -> None:
        for eid in old_ids:
            if eid not in new_entities:
                existing = self.store.find_one(id=eid)
                if existing is not None:
                    changes.append(Change.delete(existing))
                self.unknown_fields.drop(eid)
        for eid, new_ent in new_entities.items():
            existing = self.store.find_one(id=eid)
            if existing is None:
                changes.append(Change.create(new_ent))
            else:
                upd = existing.change_from(new_ent)
                if not upd.is_empty():
                    changes.append(upd)

    def _apply_parsed_file(
        self,
        rel: str,
        parsed_file: ParsedCanvasFile,
        owners: dict[str, str],
        gone_owners_by_page: dict[str, tuple[str, DiskEntry]],
        matched_gone_paths: set[str],
        changes: list[Change],
        affected_pages: set[str],
    ) -> bool:
        """Apply one parsed canvas file. Returns True if any owned id was released."""
        entities = parsed_file.entities
        page_ent = next((e for e in entities.values() if isinstance(e, Page)), None)
        if page_ent is None:
            return False
        page_id = page_ent.id
        ids = (page_id, *(eid for eid in entities if eid != page_id))
        prev = self.disk_index.get(rel)

        # 1. Existing owner updated in place
        if prev is not None and prev.role == "owner":
            if (
                prev.read_error is None
                and prev.fingerprint is not None
                and prev.fingerprint == parsed_file.fingerprint
            ):
                # Already indexed with this exact fingerprint (e.g. concurrent PFM.save).
                return False
            conflict_id = next(
                (eid for eid in entities if eid in owners and owners[eid] != rel),
                None,
            )
            if conflict_id is not None:
                reason = (
                    f"Id {conflict_id} is already loaded from {owners[conflict_id]}"
                )
                self.disk_index[rel] = DiskEntry(
                    parsed_file.fingerprint,
                    role="owner",
                    read_error=reason,
                    ids=prev.ids,
                )
                self.problems[rel] = {
                    "kind": "duplicate_id",
                    "path": rel,
                    "reason": reason,
                }
                return False

            released = set(prev.ids) - set(ids)
            for eid in released:
                if owners.get(eid) == rel:
                    owners.pop(eid, None)
            for eid in ids:
                owners[eid] = rel

            self._diff_entity_changes(prev.ids, entities, changes)
            self.unknown_fields.merge_from(parsed_file.unknown_fields)
            self.disk_index[rel] = DiskEntry(parsed_file.fingerprint, "owner", ids=ids)
            self.problems.pop(rel, None)
            affected_pages.add(page_id)
            return bool(released)

        # 2. New path (or former duplicate/unreadable) matching a moved owner
        if page_id in gone_owners_by_page:
            old_rel, old_entry = gone_owners_by_page[page_id]
            if not any(eid in owners for eid in entities):
                gone_owners_by_page.pop(page_id)
                matched_gone_paths.add(old_rel)
                self.disk_index.pop(old_rel, None)
                self.problems.pop(old_rel, None)

                released = set(old_entry.ids) - set(ids)
                for eid in ids:
                    owners[eid] = rel
                self._diff_entity_changes(old_entry.ids, entities, changes)
                self.unknown_fields.merge_from(parsed_file.unknown_fields)
                self.disk_index[rel] = DiskEntry(
                    parsed_file.fingerprint, "owner", ids=ids
                )
                self.problems.pop(rel, None)
                affected_pages.add(page_id)
                return bool(released)

        # 3. Brand-new file: check for duplicate ids against active owners
        taken_id = next((eid for eid in entities if eid in owners), None)
        if taken_id is not None:
            self.disk_index[rel] = DiskEntry(
                parsed_file.fingerprint, "duplicate", ids=ids
            )
            self.problems[rel] = {
                "kind": "duplicate_id",
                "path": rel,
                "reason": f"Id {taken_id} is already loaded from {owners[taken_id]}",
            }
            return False

        for eid in ids:
            owners[eid] = rel
        self._diff_entity_changes((), entities, changes)
        self.unknown_fields.merge_from(parsed_file.unknown_fields)
        self.disk_index[rel] = DiskEntry(parsed_file.fingerprint, "owner", ids=ids)
        self.problems.pop(rel, None)
        affected_pages.add(page_id)
        return False

    def reconcile(
        self,
        diff: FolderDiff,
        batch: ParsedBatch,
        skipped_paths: set[str] | None = None,
    ) -> tuple[Delta, set[str], set[str], bool]:
        """Reconcile a FolderDiff + parsed batch. Must be called under ``mutation_lock``.

        Returns ``(applied_delta, affected_pages, retry_paths, problems_changed)``.
        """
        skipped = skipped_paths or set()
        problems_before = dict(self.problems)

        self._update_folder_problems(diff)

        gone_paths = {
            rel for rel in diff.deleted if rel not in skipped and rel in self.disk_index
        }
        # An existing owner overwritten by a foreign canvas file is no longer a Pamet page.
        for rel in batch.foreign_files:
            if rel in skipped:
                continue
            prev = self.disk_index.get(rel)
            if prev is not None and prev.role == "owner":
                gone_paths.add(rel)
            elif prev is not None:
                self.disk_index.pop(rel, None)
                self.problems.pop(rel, None)

        # Build active ownership map (excluding gone paths so moves can match)
        owners: dict[str, str] = {}
        gone_owners_by_page: dict[str, tuple[str, DiskEntry]] = {}
        for rel, entry in self.disk_index.items():
            if entry.role != "owner" or not entry.ids:
                continue
            if rel in gone_paths:
                gone_owners_by_page[entry.ids[0]] = (rel, entry)
            else:
                for eid in entry.ids:
                    owners[eid] = rel

        # Record parse errors (existing owners keep their entities in the store)
        for rel, reason in batch.parse_errors.items():
            if rel in skipped:
                continue
            prev = self.disk_index.get(rel)
            self.disk_index[rel] = DiskEntry(
                diff.changed.get(rel, prev.fingerprint if prev else None),
                role=prev.role if prev else None,
                read_error=reason,
                ids=prev.ids if prev else (),
            )
            self.problems[rel] = {
                "kind": "unreadable_file",
                "path": rel,
                "reason": reason,
            }

        changes: list[Change] = []
        affected_pages: set[str] = set()
        needs_conflict_recheck = False
        matched_gone_paths: set[str] = set()

        for rel in sorted(batch.parsed):
            if rel in skipped:
                continue
            if self._apply_parsed_file(
                rel,
                batch.parsed[rel],
                owners,
                gone_owners_by_page,
                matched_gone_paths,
                changes,
                affected_pages,
            ):
                needs_conflict_recheck = True

        # Delete remaining gone paths (not matched as moves)
        for rel in sorted(gone_paths - matched_gone_paths):
            entry = self.disk_index.pop(rel, None)
            self.problems.pop(rel, None)
            if entry is not None and entry.role == "owner":
                for eid in entry.ids:
                    if eid in owners and owners[eid] != rel:
                        # Entity was transferred to another parsed page in this same batch.
                        continue
                    existing = self.store.find_one(id=eid)
                    if existing is not None:
                        changes.append(Change.delete(existing))
                    self.unknown_fields.drop(eid)
                    if owners.get(eid) == rel:
                        owners.pop(eid, None)
                needs_conflict_recheck = True

        delta = Delta.from_changes(changes)
        applied = self.store.apply_delta(delta) if not delta.is_empty() else Delta()
        problems_changed = self.problems != problems_before
        retry_paths = self.duplicate_paths() if needs_conflict_recheck else set()
        return applied, affected_pages, retry_paths, problems_changed
