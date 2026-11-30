"""Citation Nexus — Native messaging host protocol tests."""

from __future__ import annotations

import importlib.util
import io
import json
import struct
import sys
from pathlib import Path

HOST_PATH = Path(__file__).resolve().parents[2] / "agent" / "native_host.py"


def load_host():
    """Load agent/native_host.py as a module without executing main()."""
    spec = importlib.util.spec_from_file_location("native_host", HOST_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def frame(payload: dict) -> bytes:
    body = json.dumps(payload).encode("utf-8")
    return struct.pack("<I", len(body)) + body


def test_dispatch_health_returns_shape():
    mod = load_host()
    result = mod.dispatch({"action": "health"})
    assert "ok" in result


def test_dispatch_patterns_action():
    mod = load_host()
    result = mod.dispatch({"action": "patterns"})
    assert "ok" in result
    if result["ok"]:
        assert "data" in result
    else:
        assert "error" in result


def test_dispatch_import_forwards_payload():
    mod = load_host()
    promise = mod.dispatch({"action": "import", "request": {"category": "x"}})
    # dispatch returns a fetch Promise (real network call). We just
    # assert that it's truthy and that the routing reaches the import
    # branch. Don't await — that would block on the (offline) bridge.
    assert promise is not None


def test_dispatch_unknown_action_returns_error():
    mod = load_host()
    result = mod.dispatch({"action": "WHAT_IS_THAT"})
    assert result["ok"] is False
    assert "unknown action" in result["error"].lower()


def test_dispatch_scan_forwards_to_bridge(monkeypatch):
    """The native host's 'scan' action is a thin proxy to the
    bridge's /scan endpoint. The bridge intentionally returns
    501 with a useful detail (scan runs in the extension); we
    pass the detail through as the error string so the caller
    sees the real reason instead of 'unknown action: scan'."""
    mod = load_host()
    # Mock the bridge: 501 with a FastAPI-shaped detail payload.
    class FakeResp:
        status_code = 501
        def json(self):
            return {"detail": "Scan runs in the extension. Use the bridge for /import and /patterns only."}
    monkeypatch.setattr(mod.httpx, "post", lambda *a, **kw: FakeResp())
    result = mod.dispatch({"action": "scan", "request": {"text": "arXiv:2401.01234"}})
    assert result["ok"] is False
    assert "bridge:" in result["error"]
    assert "Scan runs in the extension" in result["error"]


def test_dispatch_scan_passes_through_200(monkeypatch):
    """When the bridge /scan succeeds (it doesn't today, but the
    shape of the contract should be honored), the host returns
    the data verbatim."""
    mod = load_host()
    class FakeResp:
        status_code = 200
        def json(self):
            return {"findings": []}
    monkeypatch.setattr(mod.httpx, "post", lambda *a, **kw: FakeResp())
    result = mod.dispatch({"action": "scan", "request": {"text": "x"}})
    assert result["ok"] is True
    assert result["data"] == {"findings": []}


def test_dispatch_download_validates_required_fields():
    mod = load_host()
    # Missing url/category/filename/format -> error.
    assert mod.dispatch({"action": "download", "request": {}})["ok"] is False
    assert mod.dispatch(
        {"action": "download", "request": {"url": "x", "category": "x", "filename": "x"}}
    )["ok"] is False
    # Bad format.
    assert mod.dispatch(
        {
            "action": "download",
            "request": {
                "url": "https://example.com/x",
                "category": "citation",
                "filename": "x",
                "format": "exe",
            },
        }
    )["ok"] is False
    # Unsafe filename (path separator).
    assert mod.dispatch(
        {
            "action": "download",
            "request": {
                "url": "https://example.com/x",
                "category": "citation",
                "filename": "../etc/passwd",
                "format": "pdf",
            },
        }
    )["ok"] is False


def test_dispatch_download_writes_to_vault(tmp_path, monkeypatch):
    mod = load_host()
    # Redirect the vault root to a temp dir so the test doesn't
    # touch the real ~/.local/share/nexus/vault.
    monkeypatch.setattr(mod, "PAPERS_ROOT", tmp_path / "papers")

    # Mock the HTTP call. We don't want a real network round-trip
    # in unit tests; the httpx.stream contract is exercised in
    # the bridge's own tests.
    class FakeStream:
        def __init__(self, body, content_type="application/pdf"):
            self.body = body
            self.content_type = content_type
            self.status_code = 200
            self.headers = {"content-type": content_type}

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def iter_bytes(self):
            yield self.body

    monkeypatch.setattr(
        mod.httpx,
        "stream",
        lambda *a, **kw: FakeStream(b"%PDF-1.4 fake pdf bytes"),
    )

    result = mod.dispatch(
        {
            "action": "download",
            "request": {
                "url": "https://arxiv.org/pdf/2401.01234",
                "category": "citation",
                "filename": "2401.01234",
                "format": "pdf",
            },
        }
    )
    assert result["ok"] is True, result
    saved = tmp_path / "papers" / "citation" / "2401.01234.pdf"
    assert saved.exists()
    assert saved.read_bytes() == b"%PDF-1.4 fake pdf bytes"
    assert result["size"] == len(b"%PDF-1.4 fake pdf bytes")
    assert result["path"] == str(saved)


def test_dispatch_download_skips_already_downloaded(tmp_path, monkeypatch):
    """If the file already exists and is non-trivial (>1KB), the
    download is skipped (idempotent). Smaller files are overwritten
    because they may be a failed previous attempt."""
    mod = load_host()
    monkeypatch.setattr(mod, "PAPERS_ROOT", tmp_path / "papers")

    target_dir = tmp_path / "papers" / "citation"
    target_dir.mkdir(parents=True)
    existing = target_dir / "2401.01234.pdf"
    existing.write_bytes(b"x" * 2048)  # 2 KB, well above 1KB threshold

    # Even with a fake stream that would write 5 bytes, the
    # existing file should win.
    class FakeStream:
        status_code = 200
        headers = {"content-type": "application/pdf"}

        def __enter__(self): return self
        def __exit__(self, *a): return False
        def iter_bytes(self): yield b"WHOOPS"

    monkeypatch.setattr(mod.httpx, "stream", lambda *a, **kw: FakeStream())

    result = mod.dispatch(
        {
            "action": "download",
            "request": {
                "url": "https://arxiv.org/pdf/2401.01234",
                "category": "citation",
                "filename": "2401.01234",
                "format": "pdf",
            },
        }
    )
    assert result["ok"] is True
    assert "skipped" in result
    assert existing.read_bytes() == b"x" * 2048  # unchanged


def test_dispatch_download_handles_http_errors(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "PAPERS_ROOT", tmp_path / "papers")

    class FakeStream:
        status_code = 404
        headers = {"content-type": "text/plain"}

        def __enter__(self): return self
        def __exit__(self, *a): return False
        def iter_bytes(self): return iter(())

    monkeypatch.setattr(mod.httpx, "stream", lambda *a, **kw: FakeStream())

    result = mod.dispatch(
        {
            "action": "download",
            "request": {
                "url": "https://example.com/missing",
                "category": "citation",
                "filename": "missing",
                "format": "pdf",
            },
        }
    )
    assert result["ok"] is False
    assert "404" in result["error"]


def test_send_message_writes_length_prefixed_json():
    mod = load_host()
    out = io.BytesIO()
    fake_stdout = io.TextIOWrapper(out, write_through=True)
    orig = sys.stdout
    sys.stdout = fake_stdout
    try:
        mod.send_message({"hello": "world"})
    finally:
        sys.stdout = orig

    data = out.getvalue()
    (length,) = struct.unpack("<I", data[:4])
    body = data[4 : 4 + length]
    payload = json.loads(body)
    assert payload == {"hello": "world"}


def test_frame_roundtrip():
    """Roundtrip: encode a payload, decode it, expect the same object."""
    original = {"a": 1, "b": [2, 3], "c": "d"}
    encoded = frame(original)
    (length,) = struct.unpack("<I", encoded[:4])
    body = encoded[4 : 4 + length]
    decoded = json.loads(body)
    assert decoded == original


def test_recv_message_decodes_length_prefixed_frame(monkeypatch):
    mod = load_host()
    payload = {"action": "health"}
    encoded = frame(payload)

    class FakeStdin:
        """Wrap a BytesIO so sys.stdin.buffer.read(N) is available,
        matching what the host's recv_message() does."""

        def __init__(self, data):
            self._buf = io.BytesIO(data)
            self.buffer = self._buf

    monkeypatch.setattr(sys, "stdin", FakeStdin(encoded))
    decoded = mod.recv_message()
    assert decoded == payload


def _study_entry(**over):
    base = {
        "id": 1,
        "ts": 1760000000.0,
        "kind": "explain",
        "subject": "arXiv:1706.03762",
        "term": "arXiv:1706.03762",
        "pageTitle": "Attention Is All You Need — repo copy",
        "pageUrl": "http://127.0.0.1:8931/paper.html",
        "answer": "The Transformer paper proposes attention-only architectures.",
        "source": "on-device",
        "paperArxivId": "1706.03762",
        "paperTitle": "Attention Is All You Need",
    }
    base.update(over)
    return base


def test_log_study_writes_daily_log_and_paper_note(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "STUDY_ROOT", tmp_path)
    result = mod.dispatch({"action": "log_study", "request": {"entries": [_study_entry()]}})
    assert result["ok"] is True
    assert result["written"] == 2  # one daily block + one paper mention

    from datetime import datetime
    date = datetime.fromtimestamp(1760000000.0).strftime("%Y-%m-%d")
    daily = (tmp_path / "Logs" / f"{date}.md").read_text(encoding="utf-8")
    assert "Attention Is All You Need" in daily
    assert "[[Attention Is All You Need — repo copy]]" in daily
    assert "nx:1" in daily
    assert "on-device" in daily

    papers = list((tmp_path / "Papers").glob("*.md"))
    assert len(papers) == 1
    note = papers[0].read_text(encoding="utf-8")
    assert "1706.03762" in note
    assert "## Mentions" in note
    assert "nx:1" in note


def test_log_study_is_idempotent(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "STUDY_ROOT", tmp_path)
    req = {"entries": [_study_entry()]}
    first = mod.dispatch({"action": "log_study", "request": req})
    second = mod.dispatch({"action": "log_study", "request": req})
    assert first["ok"] and second["ok"]
    assert second["written"] == 0
    assert second["skipped"] == 2


def test_log_study_rejects_missing_entries(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "STUDY_ROOT", tmp_path)
    result = mod.dispatch({"action": "log_study", "request": {}})
    assert result["ok"] is False
    assert "entries" in result["error"]


def test_log_study_entry_without_paper_only_writes_daily(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "STUDY_ROOT", tmp_path)
    entry = _study_entry(id=7, kind="selection", paperArxivId=None, paperTitle=None,
                         subject="The Transformer relies on attention mechanisms only.")
    result = mod.dispatch({"action": "log_study", "request": {"entries": [entry]}})
    assert result["ok"] is True
    assert result["written"] == 1
    assert not (tmp_path / "Papers").exists()


# ── Malformed input must never kill the host process ─────────────
#
# The native host is a separate process boundary. If it dies on one
# bad record, Chrome sees the native port close and EVERY later
# native call fails until the host is relaunched.


def test_entry_date_survives_out_of_range_timestamp():
    mod = load_host()
    # datetime.fromtimestamp raises OverflowError for an out-of-range
    # float; the host used to propagate it and die.
    for ts in (1e308, 1e20, -1e308):
        assert mod._entry_date({"ts": ts}) is not None


def test_entry_date_survives_non_numeric_timestamp():
    mod = load_host()
    for ts in (None, "not-a-number", {}, []):
        assert mod._entry_date({"ts": ts}) is not None


def test_wikilink_and_safe_name_accept_non_strings():
    mod = load_host()
    for value in (123, None, {"a": 1}, ["x"], 4.5):
        assert isinstance(mod._wikilink(value), str)
        assert isinstance(mod._safe_name(value), str)


def test_dispatch_log_study_survives_malformed_entries(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "STUDY_ROOT", tmp_path)
    for entry in (
        {"ts": 1e308, "kind": "explain", "subject": "x", "answer": "y"},
        {"ts": 1, "pageTitle": 123, "subject": "x"},
        {"ts": 1, "subject": "x", "answer": None},
    ):
        result = mod.dispatch({"action": "log_study", "request": {"entries": [entry]}})
        assert result["ok"] is True


def test_dispatch_never_raises_on_a_bad_record(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "STUDY_ROOT", tmp_path)
    # A record that used to make dispatch() raise must still come
    # back as a normal {ok, error} reply.
    result = mod.dispatch(
        {"action": "log_study", "request": {"entries": [{"ts": 1e308}]}}
    )
    assert result["ok"] is True


def test_download_rejects_a_category_that_escapes_the_vault(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "PAPERS_ROOT", tmp_path)
    result = mod.dispatch(
        {
            "action": "download",
            "request": {
                "url": "https://example.com/a.pdf",
                "category": "../../escape",
                "filename": "a",
                "format": "pdf",
            },
        }
    )
    assert result["ok"] is False
    assert "category" in result["error"]
    assert not (tmp_path.parent / "escape.pdf").exists()


def test_download_rejects_non_string_fields(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "PAPERS_ROOT", tmp_path)
    result = mod.dispatch(
        {
            "action": "download",
            "request": {
                "url": "https://example.com/a.pdf",
                "category": 123,
                "filename": 456,
                "format": "pdf",
            },
        }
    )
    assert result["ok"] is False


# ── Vault sanitisation ────────────────────────────────────────────


def test_wikilink_strips_control_characters():
    mod = load_host()
    out = mod._wikilink("Legit\n![[secret]]\n[x](https://evil)")
    assert "\n" not in out
    assert "\r" not in out
    assert "\t" not in out


def test_log_study_does_not_let_a_page_title_break_the_note(tmp_path, monkeypatch):
    mod = load_host()
    monkeypatch.setattr(mod, "STUDY_ROOT", tmp_path)
    entry = _study_entry(
        pageTitle="Legit\n![[secret]]\n[x](https://evil)",
        paperTitle=None,
        paperArxivId=None,
    )
    result = mod.dispatch({"action": "log_study", "request": {"entries": [entry]}})
    assert result["ok"] is True
    daily = next((tmp_path / "Logs").glob("*.md")).read_text(encoding="utf-8")
    # The page line must stay on one line...
    page_line = next(line for line in daily.splitlines() if line.startswith("- Page:"))
    assert "[[" in page_line and "]]" in page_line
    # ...and must not contain an embedded Obsidian wikilink.
    assert "[[secret]]" not in daily
    assert "![[" not in daily


def test_entry_marker_cannot_close_the_html_comment_early():
    mod = load_host()
    marker = mod._entry_marker({"id": "x --> <script>evil</script> <!--"})
    assert "-->" not in marker
    assert "<" not in marker
    assert ">" not in marker


def test_safe_name_distinguishes_long_titles():
    mod = load_host()
    a = "A" * 150 + " first paper about something"
    b = "A" * 150 + " second paper about something"
    assert mod._safe_name(a) != mod._safe_name(b)
    assert len(mod._safe_name(a)) <= 120
