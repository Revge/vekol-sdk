"""A tiny local stub of the Vekol API (standard library only). Nothing here talks to the internet."""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qsl, urlsplit

import pytest

import vekol

KEY = "vk_test_abcdefghijklmnopqrstuvwxyz0123456789ABCD"


class Req:
    def __init__(self, method: str, path: str, query: Dict[str, str], headers: Dict[str, str], body: bytes) -> None:
        self.method = method
        self.path = path
        self.query = query
        self.headers = headers
        self.body = body

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))


def ok(data: Any, status: int = 200, headers: Optional[Dict[str, str]] = None, message: str = "OK"):
    return status, headers or {}, {"success": True, "message": message, "data": data, "meta": {"timestamp": "t"}}


def fail(status: int, message: str = "Nope", code: Optional[str] = None, headers: Optional[Dict[str, str]] = None, **extra: Any):
    body: Dict[str, Any] = {"success": False, "message": message}
    if code:
        body["errorCode"] = code
    body.update(extra)
    return status, headers or {}, body


class Stub:
    """Routes: ``stub.on("POST", "/v1/tts", handler)``; a handler is a callable(Req) or a list of answers.

    An answer is ``(status, headers, body)`` where body is a dict (JSON), bytes, or a
    list/generator of byte pieces (sent chunked). The strings ``"drop"`` (close without
    answering) and, inside a piece list, ``"cut"`` (stop mid-stream) simulate failures.
    """

    def __init__(self) -> None:
        self.routes: Dict[Any, Any] = {}
        self.requests: List[Req] = []
        self.lock = threading.Lock()
        stub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: Any) -> None:  # silence
                pass

            def _handle(self) -> None:
                parts = urlsplit(self.path)
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else b""
                req = Req(
                    self.command,
                    parts.path,
                    dict(parse_qsl(parts.query, keep_blank_values=True)),
                    {k.lower(): v for k, v in self.headers.items()},
                    body,
                )
                with stub.lock:
                    stub.requests.append(req)
                    route = stub.routes.get((self.command, parts.path))
                    if isinstance(route, list):
                        route = route.pop(0) if len(route) > 1 else route[0]
                answer = route(req) if callable(route) else route
                if answer is None:
                    answer = fail(404, "Route not found", "NOT_FOUND")
                if answer == "drop":
                    self.close_connection = True
                    self.connection.close()
                    return
                status, headers, payload = answer
                self.send_response(status)
                if isinstance(payload, dict):
                    payload = json.dumps(payload).encode("utf-8")
                    headers = {"Content-Type": "application/json", **headers}
                if isinstance(payload, (bytes, bytearray)):
                    for k, v in headers.items():
                        self.send_header(k, v)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for piece in payload:
                    if piece == "cut":
                        self.wfile.flush()
                        self.close_connection = True
                        self.connection.close()
                        return
                    self.wfile.write(b"%x\r\n" % len(piece) + piece + b"\r\n")
                    self.wfile.flush()
                    time.sleep(0.005)
                self.wfile.write(b"0\r\n\r\n")

            do_GET = do_POST = do_PUT = do_DELETE = _handle

        class Quiet(ThreadingHTTPServer):
            def handle_error(self, request: Any, client_address: Any) -> None:  # dropped connections are expected
                pass

        self.server = Quiet(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()

    def on(self, method: str, path: str, answer: Any) -> None:
        self.routes[(method, path)] = answer

    def hits(self, method: str, path: str) -> List[Req]:
        return [r for r in self.requests if r.method == method and r.path == path]

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture()
def stub():
    s = Stub()
    yield s
    s.close()


@pytest.fixture()
def stub2():
    s = Stub()
    yield s
    s.close()


def make_client(stub: Stub, **kwargs: Any) -> vekol.Vekol:
    kwargs.setdefault("warming_interval", 0.01)
    c = vekol.Vekol(KEY, base_url=stub.url, **kwargs)
    c._backoff_base = 0.001
    return c


def make_async_client(stub: Stub, **kwargs: Any) -> vekol.AsyncVekol:
    kwargs.setdefault("warming_interval", 0.01)
    c = vekol.AsyncVekol(KEY, base_url=stub.url, **kwargs)
    c._backoff_base = 0.001
    return c


@pytest.fixture()
def client(stub: Stub):
    c = make_client(stub)
    yield c
    c.close()
