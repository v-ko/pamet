"""Persistent desktop-only storage for Pamet Phone Link credentials and pairing state.

Kept separate from UserSettings so XMPP credentials are never broadcast over
the synced config store.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

from sivkit.storage.fs.ops import atomic_replace, make_folder

log = logging.getLogger(__name__)

PHONE_CONFIG_FILENAME = "phone.json"


def default_phone_config() -> dict[str, Any]:
    return {
        "service": "",
        "account": "",
        "password": "",
        "new_password": None,
        "device": None,
        "enabled": False,
    }


def phone_config_path(config_dir: Path) -> Path:
    return Path(config_dir) / PHONE_CONFIG_FILENAME


def load_phone_config(config_dir: Path) -> dict[str, Any]:
    path = phone_config_path(config_dir)
    base = default_phone_config()
    if not path.exists():
        return base
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        log.exception("Failed to read %s; using defaults", path)
        return base
    if not isinstance(raw, dict):
        return base
    for key in base:
        if key in raw:
            base[key] = raw[key]
    return base


def save_phone_config(config_dir: Path, config: dict[str, Any]) -> None:
    path = phone_config_path(config_dir)
    missing: list[Path] = []
    parent = path.parent
    while not parent.exists():
        missing.append(parent)
        parent = parent.parent
    for folder in reversed(missing):
        make_folder(folder)

    payload = default_phone_config()
    for key in payload:
        if key in config:
            payload[key] = config[key]

    data = json.dumps(payload, indent=2, ensure_ascii=False).encode("utf-8")
    atomic_replace(path, data)
    if os.name == "posix":
        try:
            os.chmod(path, 0o600)
        except OSError:
            log.warning("Could not restrict permissions on %s", path)
