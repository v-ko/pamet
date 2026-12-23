#!/usr/bin/env python3
"""Fetch and SHA-256 verify pinned draw.io static viewer assets for offline rendering."""

from __future__ import annotations

import hashlib
import urllib.request
from pathlib import Path

DRAWIO_VERSION = "v33.0.6"
BASE_URL = f"https://raw.githubusercontent.com/jgraph/drawio/{DRAWIO_VERSION}"
DEST_DIR = (
    Path(__file__).resolve().parent.parent
    / "web-app"
    / "public"
    / "assets"
    / "drawio"
    / DRAWIO_VERSION
)

# Pinned upstream files and their expected SHA-256 digests.
ASSETS: dict[str, tuple[str, str]] = {
    "viewer-static.min.js": (
        f"{BASE_URL}/src/main/webapp/js/viewer-static.min.js",
        "8dd349fb22a9f35ce02af231afeb130f014f4fd325b9f2324c090db6892451d5",
    ),
    "stencils.min.js": (
        f"{BASE_URL}/src/main/webapp/js/stencils.min.js",
        "d36f8cd1c7e59f884446fa1d9f65b684b705b926e96210d4555b628c03c6b376",
    ),
    "LICENSE": (
        f"{BASE_URL}/LICENSE",
        "43070e2d4e532684de521b885f385d0841030efa2b1a20bafb76133a5e1379c1",
    ),
}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main() -> None:
    DEST_DIR.mkdir(parents=True, exist_ok=True)
    for filename, (url, expected_sha256) in ASSETS.items():
        target = DEST_DIR / filename
        if target.is_file() and expected_sha256:
            actual = sha256_bytes(target.read_bytes())
            if actual == expected_sha256:
                print(f"OK (cached): {filename} ({actual})")
                continue
        print(f"Fetching {url} ...")
        with urllib.request.urlopen(url, timeout=60) as resp:
            data = resp.read()
        actual = sha256_bytes(data)
        if expected_sha256 and actual != expected_sha256:
            raise SystemExit(
                f"SHA-256 mismatch for {filename}: expected {expected_sha256}, got {actual}"
            )
        target.write_bytes(data)
        print(f"Saved {target} ({len(data)} bytes, sha256={actual})")


if __name__ == "__main__":
    main()
