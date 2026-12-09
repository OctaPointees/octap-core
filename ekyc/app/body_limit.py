"""A cap on the size of a request body, for the whole service.

The multipart parser spools every part to a temporary file before the route sees it, so without a cap
one request could fill the task's disk however small the per-image limit is. A declared
Content-Length over the cap is refused before anything is read. A body sent without one (chunked) is
counted as it arrives: once it passes the cap the 413 is sent, and the app is told the client went
away, so it stops reading and whatever it answers is dropped.
"""

from __future__ import annotations

import json

from starlette.types import ASGIApp, Message, Receive, Scope, Send

DISCONNECT: Message = {"type": "http.disconnect"}


class BodyLimit:
    def __init__(self, app: ASGIApp, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        declared = dict(scope.get("headers") or []).get(b"content-length")
        if declared is not None and (not declared.isdigit() or int(declared) > self.max_bytes):
            await self._refuse(send)
            return

        received = 0
        started = False  # the app has begun its response
        cut = False  # the body passed the cap: the app only sees a disconnect from here on
        refused = False  # the 413 went out in place of the app's response

        async def counted_receive() -> Message:
            nonlocal received, cut, refused
            if cut:
                return DISCONNECT
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_bytes:
                    cut = True
                    if not started:
                        await self._refuse(send)
                        refused = True
                    return DISCONNECT
            return message

        async def guarded_send(message: Message) -> None:
            nonlocal started
            if refused:
                return
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, counted_receive, guarded_send)
        except Exception:
            # The app failing on the disconnect it was handed is expected; the 413 is already out.
            if not refused:
                raise

    async def _refuse(self, send: Send) -> None:
        body = json.dumps(
            {"error": "request_too_large", "message": f"The request body is larger than {self.max_bytes} bytes."}
        ).encode()
        await send(
            {
                "type": "http.response.start",
                "status": 413,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
            }
        )
        await send({"type": "http.response.body", "body": body})
