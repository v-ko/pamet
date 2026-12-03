from __future__ import annotations

import json
import os
from pathlib import Path

from PySide6.QtCore import QCoreApplication, QStandardPaths
from sivkit.libs.model import Entity, UnknownFieldBuffer, dump_to_dict, load_from_dict
from sivkit.storage.fs.ops import atomic_replace, delete, make_folder
from sivkit.util import get_new_id

from pamet.model.config import ProjectProperties

QCoreApplication.setApplicationName("pamet")


def _path_from_env_or_standard(
    env_var_name: str, standard_location: QStandardPaths.StandardLocation
) -> Path:
    env_path = os.environ.get(env_var_name)
    if env_path:
        return Path(env_path).expanduser()
    return Path(QStandardPaths.writableLocation(standard_location))


PAMET_CONFIG_DIR = _path_from_env_or_standard(
    "PAMET_CONFIG_DIR", QStandardPaths.StandardLocation.AppConfigLocation
)
PAMET_APP_DATA_DIR = _path_from_env_or_standard(
    "PAMET_APP_DATA_DIR", QStandardPaths.StandardLocation.AppLocalDataLocation
)
PROJECTS_DIR = PAMET_APP_DATA_DIR / "projects"
USER_SETTINGS_DIR = PAMET_CONFIG_DIR / "user"
REPO_PROPERTIES_JSON = "properties.json"


# Bundled web-app build directory (vite outDir for BUILD_MODE=desktop).
# Lives inside the package so it ships with the wheel.
_BUNDLED_WEB_APP_DIST = Path(__file__).resolve().parent / "_web_app_dist"
_BUNDLED_PHONE_LINK_DIST = Path(__file__).resolve().parent / "_phone_link_dist"


def phone_link_static_build_path() -> Path | None:
    """Locate the built desktop phone-link bundle (optional)."""
    env_override = os.environ.get("PAMET_PHONE_LINK_DIST")
    candidate = (
        Path(env_override).expanduser() if env_override else _BUNDLED_PHONE_LINK_DIST
    )
    if (candidate / "index.html").exists():
        return candidate
    return None


def web_app_static_build_path() -> Path:
    """Locate the built desktop web-app to be served by DesktopServer.

    Resolution order:
      1. ``$PAMET_WEB_APP_DIST`` if set (escape hatch for ad-hoc builds).
      2. The package-bundled ``_web_app_dist`` directory populated by
         ``npm run build:desktop``.

    Raises:
        RuntimeError: if the resolved directory does not contain an
            ``index.html`` (no build, partial build, or wrong path).
    """
    env_override = os.environ.get("PAMET_WEB_APP_DIST")
    candidate = (
        Path(env_override).expanduser() if env_override else _BUNDLED_WEB_APP_DIST
    )

    if not (candidate / "index.html").exists():
        source = (
            f"PAMET_WEB_APP_DIST={env_override}"
            if env_override
            else f"bundled path {candidate}"
        )
        raise RuntimeError(
            f"No web-app build found at {source}. Run `npm run build:desktop` "
            "in the pamet repo, or set PAMET_FRONTEND_DEV_SERVER / "
            "--use-frontend-server to use a dev server instead."
        )

    return candidate


def user_settings_path() -> Path:
    return USER_SETTINGS_DIR / "settings.json"


def repo_settings_path(repo_path: Path) -> Path:
    return Path(repo_path) / ".pamet" / REPO_PROPERTIES_JSON


def config_bytes(
    entity: Entity, *, unknown_buffer: UnknownFieldBuffer | None = None
) -> bytes:
    data = (
        unknown_buffer.dump(entity)
        if unknown_buffer is not None
        else dump_to_dict(entity)
    )
    # parent_id is internal store structure, not a persisted setting.
    data.pop("parent_id", None)
    return json.dumps(data, indent=4, ensure_ascii=False).encode("utf-8")


def write_config_file(path: Path, data: bytes | None) -> None:
    """Blocking: atomically replace a config file, or durably delete it."""
    if data is None:
        delete(path)
        return
    missing = []
    parent = path.parent
    while not parent.exists():
        missing.append(parent)
        parent = parent.parent
    for folder in reversed(missing):
        make_folder(folder)
    atomic_replace(path, data)


def get_repo_settings(
    repo_path: Path,
    project_id: str | None = None,
    *,
    unknown_buffer: UnknownFieldBuffer | None = None,
) -> ProjectProperties:
    """Read the project settings entity; missing fields use model defaults."""
    path = repo_settings_path(repo_path)
    data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if not isinstance(data, dict):
        raise ValueError(f"Expected dict settings in {path}")
    # Always use the canonical project_id when supplied by DSS, not whatever
    # "id" the on-disk V4 file might contain. Otherwise use the stored project_id.
    project_id = project_id if project_id is not None else data.get("project_id", "")
    # Start from canonical model defaults so missing/partial on-disk properties.json
    # files load cleanly under strict load_from_dict.
    defaults = dump_to_dict(
        ProjectProperties(
            id=ProjectProperties.id_for_project(project_id),
            project_id=project_id,
        )
    )
    if unknown_buffer is not None:
        merged = {**defaults, **data}
    else:
        merged = {**defaults, **{k: v for k, v in data.items() if k in defaults}}
    merged.update(
        type_name="ProjectProperties",
        parent_id="",
        id=ProjectProperties.id_for_project(project_id),
        project_id=project_id,
    )
    if unknown_buffer is not None:
        return unknown_buffer.load(merged)
    return load_from_dict(merged)


def create_repo_settings(
    repo_path: Path,
    *,
    repo_id: str | None = None,
    title: str | None = None,
) -> ProjectProperties:
    path = repo_settings_path(repo_path)
    if path.exists():
        return get_repo_settings(repo_path, repo_id)
    project_id = repo_id or get_new_id()
    settings = ProjectProperties(
        id=ProjectProperties.id_for_project(project_id),
        project_id=project_id,
        title=title or Path(repo_path).name,
    )
    write_config_file(path, config_bytes(settings))
    return settings
