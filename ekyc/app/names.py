from __future__ import annotations

import unicodedata


def normalise_name(name: str) -> str:
    """`Nguyễn Văn  Đức` -> `NGUYEN VAN DUC`: no diacritics, upper case, single spaces."""
    name = name.replace("Đ", "D").replace("đ", "d")
    stripped = "".join(c for c in unicodedata.normalize("NFD", name) if unicodedata.category(c) != "Mn")
    return " ".join(stripped.upper().split())
