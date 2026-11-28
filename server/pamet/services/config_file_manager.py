"""Persists config entities to files based on entity ID routing.

This is an ``on_changes`` subscriber for a config store.  The DSS wires it
to ``store.on_changes`` so that every entity mutation is automatically
persisted to the appropriate JSON file on disk.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Callable
from pathlib import Path

from sivkit.libs.model import UnknownFieldBuffer, dump_to_dict, load_from_dict
from sivkit.storage.delta import Delta
from sivkit.storage.fs.ops import Conflict
from sivkit.storage.in_memory_store import InMemoryStore
from sivkit.storage.origin import Origin

from pamet.desktop_app.config import (
    PAMET_CONFIG_DIR,
    USER_SETTINGS_DIR,
    config_bytes,
    get_repo_settings,
    write_config_file,
)
from pamet.model.config import DeviceState, ProjectProperties, UserSettings
from pamet.model.service_state import is_service_state_id

log = logging.getLogger(__name__)

DEVICE_STATE_PATH = PAMET_CONFIG_DIR / "device-state.json"
USER_SETTINGS_PATH = USER_SETTINGS_DIR / "settings.json"


class ConfigFileManager:
    """Routes config entities to their on-disk JSON files.

    Entity routing:
    - id == ``user-settings``       → ``{CONFIG}/user/settings.json``
    - id == ``device-state``        → ``{CONFIG}/device-state.json``
    - id starts with ``project-props-`` → ``{repo_root}/.pamet/properties.json``
    """

    def __init__(
        self,
        store: InMemoryStore,
        resolve_project_path: Callable[[str], Path | None] | None = None,
        on_state_changed: Callable[[], None] | None = None,
    ) -> None:
        self._store = store
        self._resolve_project_path = resolve_project_path
        self.errors: dict[str, str] = {}
        self._on_state_changed = on_state_changed
        self._lock = asyncio.Lock()
        self._pending: dict[asyncio.Task[None], str] = {}
        self._unknown_fields = UnknownFieldBuffer()
        self._closed = False

    def on_changes(self, delta: Delta, origin: Origin | None = None) -> None:
        """Called by the config store whenever entities change.

        Resolve paths and serialize on the loop. File operations run in submission
        order in a worker. I/O errors go to status; the store keeps the change.
        """
        for change in delta.changes():
            entity_id = change.entity_id
            path = self._resolve_path(entity_id)
            if path is None:
                continue
            if self._closed:
                raise RuntimeError("Config file manager is closed")
            if change.is_delete():
                self._unknown_fields.drop(entity_id)
                data = None
            else:
                entity = self._store.find_one(id=entity_id)
                if entity is None:
                    raise RuntimeError(
                        f"Entity {entity_id} not found in store after on_changes fired"
                    )
                data = config_bytes(entity, unknown_buffer=self._unknown_fields)
            task = asyncio.create_task(self._write_file(entity_id, path, data))
            self._pending[task] = entity_id
            task.add_done_callback(self._write_finished)

    async def _write_file(self, entity_id: str, path: Path, data: bytes | None) -> None:
        async with self._lock:
            try:
                await asyncio.to_thread(write_config_file, path, data)
                self.errors.pop(entity_id, None)
            except (OSError, Conflict) as exc:
                msg = f"Failed to write {entity_id}: {exc}"
                log.error("ConfigFileManager: %s", msg)
                self.errors[entity_id] = msg
            finally:
                if self._on_state_changed is not None:
                    self._on_state_changed()

    def _write_finished(self, task: asyncio.Task[None]) -> None:
        self._pending.pop(task)
        if not task.cancelled():
            task.exception()

    async def flush(self, entity_id: str | None = None) -> None:
        """Wait for accepted write attempts; waiter cancellation leaves them running."""
        pending = [
            task
            for task, owner in self._pending.items()
            if entity_id is None or owner == entity_id
        ]
        if pending:
            await asyncio.shield(asyncio.gather(*pending))

    async def release_project(self, project_id: str) -> None:
        """Finish accepted project writes before its runtime is released."""
        await self.flush(ProjectProperties.id_for_project(project_id))

    async def close(self) -> None:
        """Stop accepting writes and finish all accepted file operations."""
        self._closed = True
        await self.flush()

    def load_app_config(self, store: InMemoryStore) -> None:
        """Read app-level config files from disk and populate the store."""
        for path, entity_id in self._app_config_files():
            if not path.exists():
                continue
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError(
                    f"Expected dict in config file {path}, got {type(data).__name__}"
                )
            entity = _normalize_config_entity(
                data, entity_id, unknown_buffer=self._unknown_fields
            )
            if store.find_one(id=entity.id):
                store.update_one(entity)
            else:
                store.insert_one(entity)

    def _app_config_files(self) -> list[tuple[Path, str]]:
        """Return (path, entity_id) pairs for app-level config files."""
        files: list[tuple[Path, str]] = [
            (USER_SETTINGS_PATH, "user-settings"),
            (DEVICE_STATE_PATH, "device-state"),
        ]
        # We don't enumerate project files here — they're loaded on demand
        # when projects are tracked.  DSS can call load_project_properties()
        # for each tracked project.
        return files

    def load_project_properties(self, store: InMemoryStore, project_id: str) -> None:
        """Load a single project's properties from disk into the store."""
        path = self._resolve_path(f"project-props-{project_id}")
        if path is None or not path.exists():
            return
        entity = get_repo_settings(
            path.parent.parent, project_id, unknown_buffer=self._unknown_fields
        )
        if store.find_one(id=entity.id):
            store.update_one(entity)
        else:
            store.insert_one(entity)

    def _resolve_path(self, entity_id: str) -> Path | None:
        if is_service_state_id(entity_id):
            return None
        if entity_id == "user-settings":
            return USER_SETTINGS_PATH
        elif entity_id == "device-state":
            return DEVICE_STATE_PATH
        elif entity_id.startswith("project-props-"):
            if self._resolve_project_path is None:
                log.warning(
                    "ConfigFileManager: no resolve_project_path callback for %s",
                    entity_id,
                )
                return None
            project_id = entity_id.removeprefix("project-props-")
            repo_root = self._resolve_project_path(project_id)
            if repo_root is None:
                log.warning(
                    "ConfigFileManager: could not resolve repo root for project %s",
                    project_id,
                )
                return None
            return repo_root / ".pamet" / "properties.json"
        else:
            raise ValueError(
                f"ConfigFileManager: unknown entity id pattern: {entity_id}"
            )


# -- Standalone helpers (no store required) --------------------------------


def _normalize_config_entity(
    data: dict,
    entity_id: str,
    *,
    unknown_buffer: UnknownFieldBuffer | None = None,
):
    """Merge partial/older on-disk config JSON onto canonical model defaults."""
    if entity_id == "user-settings":
        defaults = dump_to_dict(UserSettings(id=entity_id))
    elif entity_id == "device-state":
        defaults = dump_to_dict(DeviceState(id=entity_id))
    else:
        defaults = None
    if defaults is not None:
        if unknown_buffer is not None:
            merged = {**defaults, **data}
        else:
            merged = {**defaults, **{k: v for k, v in data.items() if k in defaults}}
        merged["id"] = entity_id
        merged["parent_id"] = ""
        merged["type_name"] = defaults["type_name"]
        return (
            unknown_buffer.load(merged)
            if unknown_buffer is not None
            else load_from_dict(merged)
        )
    normalized = dict(data)
    normalized["id"] = entity_id
    normalized.setdefault("parent_id", "")
    return (
        unknown_buffer.load(normalized)
        if unknown_buffer is not None
        else load_from_dict(normalized)
    )


def _read_config_entity(path: Path, entity_id: str):
    """Read a config entity from a JSON file. Returns None if missing."""
    if not path.exists():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        return None
    return _normalize_config_entity(data, entity_id)


def _write_config_entity(path: Path, entity) -> None:
    """Write a config entity to a JSON file."""
    write_config_file(path, config_bytes(entity))


def load_user_settings():
    """Load UserSettings from disk without requiring a store or DSS."""
    return _read_config_entity(USER_SETTINGS_PATH, "user-settings")


def save_user_settings(settings) -> None:
    """Save UserSettings to disk without requiring a store or DSS."""
    _write_config_entity(USER_SETTINGS_PATH, settings)
