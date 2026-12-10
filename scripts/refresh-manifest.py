#!/usr/bin/env python3
"""Refresh integration/manifest.json checksums from integration/server/."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
INTEGRATION_ROOT = REPO_ROOT / "integration" / "server"
MANIFEST_PATH = REPO_ROOT / "integration" / "manifest.json"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def guess_subsystem(relative: str) -> str:
    if "/services/playerbots/" in relative or relative.startswith("server/src/services/playerbots/"):
        return "playerbots"
    if "/fittings/" in relative:
        return "fittings"
    return "platform"


def main() -> int:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    files: dict[str, dict] = manifest.get("files", {})

    actual_files = {
        p.relative_to(INTEGRATION_ROOT).as_posix(): p
        for p in sorted(INTEGRATION_ROOT.rglob("*"))
        if p.is_file()
    }

    updated = 0
    added = 0
    removed = 0

    for rel in list(files.keys()):
        if rel not in actual_files:
            del files[rel]
            removed += 1

    for rel, path in actual_files.items():
        digest = sha256(path)
        if rel in files:
            rec = files[rel]
            if rec.get("sourceSha256") != digest or rec.get("overlaySha256") != digest:
                rec["sourceSha256"] = digest
                rec["overlaySha256"] = digest
                updated += 1
        else:
            files[rel] = {
                "baseSha256": None,
                "sourceSha256": digest,
                "overlaySha256": digest,
                "subsystem": guess_subsystem(rel),
            }
            added += 1

    manifest["files"] = dict(sorted(files.items()))
    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"Manifest refreshed: {len(files)} files (updated={updated}, added={added}, removed={removed})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
