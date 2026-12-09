from __future__ import annotations


class ApiError(Exception):
    """An error answered as `{ "error": code, "message": message }` with `status`."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
