"""Downloads every file in models.lock into a folder and checks its sha256. Used by the Dockerfile.

python scripts/fetch_models.py models.lock <folder>
"""

from __future__ import annotations

import hashlib
import sys
import urllib.request
from pathlib import Path


def main(lock: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    for line in lock.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        digest, name, url = line.split()
        target = out / name
        with urllib.request.urlopen(url, timeout=120) as response:
            data = response.read()
        actual = hashlib.sha256(data).hexdigest()
        if actual != digest:
            raise SystemExit(f"{name}: sha256 {actual} does not match models.lock ({digest})")
        target.write_bytes(data)
        print(f"{name}: {len(data)} bytes, checksum ok")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
