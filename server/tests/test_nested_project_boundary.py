"""Tests for nested Pamet project (.pamet/) boundary enforcement."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from sivkit.libs.model import dump_to_dict
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta

from pamet.model.page import Page
from pamet.services.project_sync.project_folder_manager import (
    ProjectFolderManager,
    scan_project,
)
from pamet.storage.canvas_html import dump_canvas_html
from pamet.storage.canvas_writes import SaveRejected
from pamet.storage.folder_watcher import check_disk
from pamet.storage.project_walk import (
    has_nested_project_ancestor,
    is_nested_project_dir,
    iter_canvas_paths,
    walk_project,
)


def _write_canvas(path: Path, page_id: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = dump_to_dict(Page(id=page_id))
    data.pop("path", None)
    data["notes"] = []
    data["arrows"] = []
    path.write_text(dump_canvas_html(data), encoding="utf-8")


def test_walk_project_stops_at_nested_pamet_dir(tmp_path: Path) -> None:
    # Outer project has its own .pamet/ and normal pages.
    (tmp_path / ".pamet").mkdir()
    _write_canvas(tmp_path / "root.canvas.html", "p-root")
    _write_canvas(tmp_path / "docs" / "guide.canvas.html", "p-guide")

    # Nested project with its own .pamet/ must be skipped completely.
    nested = tmp_path / "tests" / "fixture_repo"
    (nested / ".pamet").mkdir(parents=True)
    _write_canvas(nested / "nested.canvas.html", "p-nested")
    _write_canvas(nested / "sub" / "deep.canvas.html", "p-deep")

    assert is_nested_project_dir(nested)
    assert not is_nested_project_dir(tmp_path / "docs")
    assert has_nested_project_ancestor(tmp_path, "tests/fixture_repo/nested.canvas.html")
    assert has_nested_project_ancestor(
        tmp_path, "tests/fixture_repo/sub/deep.canvas.html"
    )
    assert not has_nested_project_ancestor(tmp_path, "root.canvas.html")
    assert not has_nested_project_ancestor(tmp_path, "docs/guide.canvas.html")

    walked = {p.relative_to(tmp_path).as_posix() for p in walk_project(tmp_path)}
    assert "root.canvas.html" in walked
    assert "docs/guide.canvas.html" in walked
    assert "tests" in walked
    assert "tests/fixture_repo" not in walked
    assert "tests/fixture_repo/nested.canvas.html" not in walked
    assert "tests/fixture_repo/sub/deep.canvas.html" not in walked

    canvases = {
        p.relative_to(tmp_path).as_posix() for p in iter_canvas_paths(tmp_path)
    }
    assert canvases == {"root.canvas.html", "docs/guide.canvas.html"}


def test_scan_project_and_watcher_ignore_nested_project(tmp_path: Path) -> None:
    _write_canvas(tmp_path / "outer.canvas.html", "p-outer")

    nested = tmp_path / "sub" / "nested_proj"
    (nested / ".pamet").mkdir(parents=True)
    _write_canvas(nested / "inner.canvas.html", "p-inner")
    _write_canvas(nested / "deep" / "deep.canvas.html", "p-deep")

    snapshot = scan_project("outer-proj", tmp_path)
    page_ids = {e.id for e in snapshot.entities if isinstance(e, Page)}
    assert page_ids == {"p-outer"}

    pfm = ProjectFolderManager("outer-proj", tmp_path, snapshot)
    try:
        # Both full scan and direct file hints inside the nested project are ignored.
        full_diff = check_disk(
            tmp_path,
            {},
            full=True,
            file_filter=pfm._is_watched_file_allowed,
            dir_filter=pfm._is_dir_allowed,
        )
        assert set(full_diff.changed) == {"outer.canvas.html"}

        hint_diff = check_disk(
            tmp_path,
            {},
            file_paths={
                "sub/nested_proj/inner.canvas.html",
                "sub/nested_proj/deep/deep.canvas.html",
            },
            file_filter=pfm._is_watched_file_allowed,
            dir_filter=pfm._is_dir_allowed,
        )
        assert hint_diff.changed == {}
    finally:
        pfm.close()


def test_save_rejects_page_inside_nested_project(tmp_path: Path) -> None:
    nested = tmp_path / "sub" / "nested_proj"
    (nested / ".pamet").mkdir(parents=True)

    snapshot = scan_project("outer-proj", tmp_path)
    pfm = ProjectFolderManager("outer-proj", tmp_path, snapshot)
    try:
        page = Page(
            id="p-bad",
            path="sub/nested_proj/Bad.canvas.html",
        )
        delta = Delta.from_changes([Change.create(page)])
        with pytest.raises(SaveRejected, match="nested Pamet project"):
            asyncio.run(pfm.save(delta.asdict()))
    finally:
        pfm.close()
