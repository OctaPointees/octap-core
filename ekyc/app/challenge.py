"""Active liveness challenges: a random list of actions, signed so the service stays stateless.

A token is `<payload>.<signature>`, both base64url; the payload is `{"id", "actions", "exp"}` and
the signature an HMAC-SHA256 with a key derived from EKYC_SERVICE_KEY. Any task can check a token
another one issued. A token can be presented again until it expires: the caller (Core) records
each challenge id it accepted and refuses one it has seen, which makes it single use.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time

# `eyes_closed` is no longer asked (2026-12-20): people found it awkward with a phone. A photo of it is
# still checked, so a challenge issued before the change still verifies until it expires.
ACTIONS = ("turn_left", "turn_right", "smile")
NEUTRAL = "neutral"


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _key(service_key: str) -> bytes:
    return hmac.new(service_key.encode(), b"ekyc-liveness-challenge", hashlib.sha256).digest()


class ChallengeError(ValueError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def issue(service_key: str, ttl_seconds: int, action_count: int, now: float | None = None) -> dict:
    rng = secrets.SystemRandom()
    count = max(1, min(action_count, len(ACTIONS)))
    actions = [NEUTRAL, *rng.sample(ACTIONS, count)]
    expires = int((now or time.time()) + ttl_seconds)
    payload = {"id": secrets.token_hex(16), "actions": actions, "exp": expires}
    body = _b64(json.dumps(payload, separators=(",", ":")).encode())
    signature = _b64(hmac.new(_key(service_key), body.encode(), hashlib.sha256).digest())
    return {"challengeId": payload["id"], "actions": actions, "expiresAt": expires, "token": f"{body}.{signature}"}


def verify(service_key: str, token: str, now: float | None = None) -> dict:
    body, _, signature = token.partition(".")
    if not body or not signature:
        raise ChallengeError("challenge_invalid")
    expected = _b64(hmac.new(_key(service_key), body.encode(), hashlib.sha256).digest())
    if not hmac.compare_digest(expected, signature):
        raise ChallengeError("challenge_invalid")
    try:
        payload = json.loads(_unb64(body))
    except (ValueError, json.JSONDecodeError) as exc:
        raise ChallengeError("challenge_invalid") from exc
    if payload.get("exp", 0) < (now or time.time()):
        raise ChallengeError("challenge_expired")
    actions = payload.get("actions")
    if not isinstance(actions, list) or not actions or actions[0] != NEUTRAL:
        raise ChallengeError("challenge_invalid")
    return payload
