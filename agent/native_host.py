#!/usr/bin/env python3
"""Citation Nexus — Native Messaging Host.

A small command-line binary that Chrome invokes when the extension calls
``chrome.runtime.sendNativeMessage``. It speaks Chrome's Native Messaging
framing (4-byte little-endian length prefix + UTF-8 JSON message) over
stdin/stdout and forwards requests to the local HTTP bridge.

Why this exists:
- Lets a CLI agent (Hermes, Claude, plain `cat | nexus`) trigger
  extension actions without the bridge being network-reachable from outside.
- The extension owns the message format; we are a transparent forwarder.

Setup (informative — actual install instructions in docs/AGENT.md):
- Build a single-file binary with `pyinstaller` or run with the system
  Python (`#!/usr/bin/env python3`).
- Register the path in a Native Messaging manifest installed at
  `~/.config/google-chrome/NativeMessagingHosts/com.nexus.host.json`.

Protocol (request):
    {"action": "import", "request": ImportRequest}
    {"action": "scan", "text": "..."}
    {"action": "patterns"}

Protocol (response):
    {"ok": true, "data": ...}  on success
    {"ok": false, "error": "..."}  on failure
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import socket
import struct
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx

BRIDGE_URL = os.environ.get("NEXUS_BRIDGE_URL", "http://127.0.0.1:3002")
LOG_PATH = Path(os.environ.get("NEXUS_HOST_LOG", Path.home() / ".local/log/nexus-host.log"))

# Default vault root for downloaded papers. Mirrors the bridge's
# `DEFAULT_VAULT_ROOT` in bridge/nexus_bridge/server.py but adds
# a `papers/` subdirectory so the actual paper files live next
# to (but distinct from) the import metadata files.
DEFAULT_VAULT_ROOT = Path(
    os.environ.get("NEXUS_VAULT_ROOT", Path.home() / ".local/share/nexus/vault")
).expanduser()
PAPERS_ROOT = DEFAULT_VAULT_ROOT / "papers"

# Study-log notes root. Defaults to the user's Obsidian vault research
# folder so Graphium / Obsidian graph pick the notes up; override with
# NEXUS_STUDY_ROOT for a different vault or a plain directory.
STUDY_ROOT = Path(
    os.environ.get(
        "NEXUS_STUDY_ROOT", Path.home() / "OBSIDIAN/VAULT/03-Research"
    )
).expanduser()


# The log is rotated once it passes this size (one backup is kept).
LOG_MAX_BYTES = 1_000_000

# Chrome caps messages sent TO a native host at 64 MiB.
MAX_MESSAGE_BYTES = 64 * 1024 * 1024

# Downloads: hard limits so a hostile or broken server cannot fill the
# disk or hold the host forever. `timeout=` in httpx is per operation
# (connect, each read), not for the whole transfer.
MAX_DOWNLOAD_BYTES = int(os.environ.get("NEXUS_MAX_DOWNLOAD_BYTES", 100 * 1024 * 1024))
MAX_DOWNLOAD_SECONDS = 120.0
MAX_REDIRECTS = 5


def log(msg: str) -> None:
    """Append a line to the host log, rotating it when it grows large.

    Never log message bodies: study-log entries carry AI answers and
    page titles, and downloads carry URLs from the pages the user
    read. Callers log actions and counts only."""
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        try:
            if LOG_PATH.stat().st_size > LOG_MAX_BYTES:
                os.replace(LOG_PATH, LOG_PATH.with_name(LOG_PATH.name + ".1"))
        except FileNotFoundError:
            pass
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(msg + "\n")
    except OSError:
        pass


def send_message(payload: dict[str, Any]) -> None:
    body = json.dumps(payload).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(body)))
    sys.stdout.buffer.write(body)
    sys.stdout.buffer.flush()


class FramingError(ValueError):
    """A native-messaging frame that cannot be decoded."""


def _read_exactly(n: int) -> bytes | None:
    """Read n bytes from stdin; None on EOF before all n arrived."""
    buf = bytearray()
    while len(buf) < n:
        chunk = sys.stdin.buffer.read(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return bytes(buf)


def recv_message() -> dict[str, Any]:
    """Read one frame. Exits cleanly on EOF (Chrome closed the port);
    raises FramingError for a frame that cannot be decoded, so the main
    loop can answer with an error instead of crashing."""
    raw_len = _read_exactly(4)
    if raw_len is None:
        sys.exit(0)
    (length,) = struct.unpack("<I", raw_len)
    if length > MAX_MESSAGE_BYTES:
        raise FramingError(f"message too large: {length} bytes")
    body = _read_exactly(length)
    if body is None:
        sys.exit(0)
    try:
        msg = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise FramingError(f"bad message: {e}") from e
    if not isinstance(msg, dict):
        raise FramingError("message is not a JSON object")
    return msg


def dispatch(msg: dict[str, Any]) -> dict[str, Any]:
    action = msg.get("action")
    if action == "patterns":
        try:
            r = httpx.get(f"{BRIDGE_URL}/patterns", timeout=5.0)
            return {"ok": r.status_code == 200, "data": r.json()}
        except httpx.HTTPError as e:
            return {"ok": False, "error": f"bridge: {e}"}
    if action == "import":
        try:
            r = httpx.post(f"{BRIDGE_URL}/import", json=msg.get("request", {}), timeout=10.0)
            return {"ok": r.status_code == 200, "data": r.json()}
        except httpx.HTTPError as e:
            return {"ok": False, "error": f"bridge: {e}"}
    if action == "health":
        try:
            r = httpx.get(f"{BRIDGE_URL}/health", timeout=5.0)
            return {"ok": r.status_code == 200, "data": r.json()}
        except httpx.HTTPError as e:
            return {"ok": False, "error": f"bridge: {e}"}
    if action == "scan":
        # Bridge /scan is intentionally 501 ("scan runs in the
        # extension"); the native host is just a forwarder. We pass
        # the bridge's detail through as the error string so the
        # caller learns the real reason, instead of getting the
        # misleading "unknown action: scan" we used to return when
        # this branch was missing.
        try:
            r = httpx.post(f"{BRIDGE_URL}/scan", json=msg.get("request", {}), timeout=10.0)
            if r.status_code == 200:
                return {"ok": True, "data": r.json()}
            detail = r.json().get("detail", f"HTTP {r.status_code}")
            return {"ok": False, "error": f"bridge: {detail}"}
        except httpx.HTTPError as e:
            return {"ok": False, "error": f"bridge: {e}"}
    if action == "download":
        # New: fetch the URL and write to the local vault under
        # papers/<category>/<filename>.<format>. Returns the absolute
        # path of the saved file plus size, so the popup can show
        # "Saved to ~/.local/share/nexus/vault/papers/arxiv/2401.01234.pdf".
        return _do_download(msg.get("request", {}))
    if action == "log_study":
        # Write study-log entries as Markdown notes: one daily log
        # (Logs/YYYY-MM-DD.md) plus one note per resolved paper
        # (Papers/<arxivId> - <title>.md). Wikilinks make the pages
        # and papers graph nodes for Obsidian/Graphium. Entries are
        # deduplicated by an <!-- nx:<id> --> marker so re-sending
        # the whole log is cheap and idempotent.
        return _do_log_study(msg.get("request", {}))
    return {"ok": False, "error": f"unknown action: {action}"}


def _do_download(req: dict[str, Any]) -> dict[str, Any]:
    """Fetch a URL and save the response body to the vault.

    Request shape (matches DownloadInfo from the TS downloader):
        { url, category, filename, format }
    where `format` is the expected extension (the response's
    Content-Type may differ; we keep the caller's format and let
    the user rename later if needed).

    Returns:
        { ok: true, path, size, format, contentType }  on success
        { ok: false, error }                           on failure
    """
    url = req.get("url")
    category = req.get("category")
    filename = req.get("filename")
    fmt = req.get("format")
    if not (url and category and filename and fmt):
        return {"ok": False, "error": "missing required field (url/category/filename/format)"}
    # Coerce before validating: a non-string field must produce an
    # error, not a TypeError that kills the host process.
    url, category, filename, fmt = str(url), str(category), str(filename), str(fmt)
    if fmt not in ("pdf", "html"):
        return {"ok": False, "error": f"unsupported format: {fmt}"}

    # The filename comes from getDownloadInfo in the TS module,
    # which has already sanitized it. Defensive check here: refuse
    # anything with a path separator or NUL.
    if any(c in filename for c in ("/", "\\", "\x00")) or filename.startswith("."):
        return {"ok": False, "error": f"unsafe filename: {filename!r}"}

    # The category becomes a directory under the vault root. It is
    # always a fixed literal ("citation") on the extension side, but
    # the host is a separate process boundary — refuse anything that
    # could climb out of the vault.
    if (
        any(c in category for c in ("/", "\\", "\x00"))
        or category.startswith(".")
        or category in ("", "..")
    ):
        return {"ok": False, "error": f"unsafe category: {category!r}"}

    target_dir = PAPERS_ROOT / category
    # Belt and braces: even if the checks above are bypassed, the
    # resolved target must still live under the papers root.
    try:
        root_resolved = PAPERS_ROOT.resolve()
        dir_resolved = target_dir.resolve()
    except OSError:
        return {"ok": False, "error": "cannot resolve vault path"}
    if dir_resolved != root_resolved and root_resolved not in dir_resolved.parents:
        return {"ok": False, "error": "category escapes the vault"}
    target = target_dir / f"{filename}.{fmt}"

    # Don't overwrite an existing file unless it's tiny (a stub left by
    # builds that wrote downloads in place). Downloads now land under a
    # temporary name and are renamed only once complete, so a file at
    # the target path is a finished download.
    if target.exists() and target.stat().st_size > 1024:
        return {
            "ok": True,
            "path": str(target),
            "size": target.stat().st_size,
            "format": fmt,
            "skipped": "already exists",
        }

    try:
        target_dir.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        return {"ok": False, "error": f"write: {e}"}

    tmp = target_dir / f".{filename}.{fmt}.part"
    try:
        result = _fetch_to(url, tmp)
        if not result.get("ok"):
            return result
        content_type = result["contentType"]
        actual_format = fmt
        # Publisher links often answer a "PDF" URL with an HTML landing
        # page. Save it under the extension of what was received, so
        # the vault never holds HTML named .pdf.
        if fmt == "pdf" and "html" in content_type.lower():
            actual_format = "html"
            target = target_dir / f"{filename}.html"
        os.replace(tmp, target)
        size = target.stat().st_size
    except OSError as e:
        return {"ok": False, "error": f"write: {e}"}
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass

    log(f"download: {size} bytes -> {target.name}")
    return {
        "ok": True,
        "path": str(target),
        "size": size,
        "format": actual_format,
        "contentType": content_type,
    }


def _resolve_ips(host: str) -> list[str]:
    """All addresses `host` resolves to (separate for tests)."""
    infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    return [info[4][0] for info in infos]


def _check_public_url(url: str) -> str | None:
    """None if `url` is an http(s) URL whose host resolves only to
    public addresses; otherwise the reason it is refused.

    The URL comes from the page (`citation_pdf_url` meta tag, links),
    so without this a page could make the host — which runs outside
    the browser sandbox — fetch from the user's LAN, the router, cloud
    metadata endpoints or services on localhost. Residual risk: DNS
    can change between this check and the connection (rebinding)."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        return f"refusing non-http(s) URL scheme: {parts.scheme or '(none)'}"
    host = parts.hostname
    if not host:
        return "URL has no host"
    try:
        ips = _resolve_ips(host)
    except (OSError, UnicodeError) as e:
        return f"cannot resolve {host}: {e}"
    if not ips:
        return f"cannot resolve {host}"
    for ip in ips:
        try:
            addr = ipaddress.ip_address(ip.split("%", 1)[0])
        except ValueError:
            return f"unexpected address for {host}: {ip}"
        if not addr.is_global:
            return f"refusing to fetch from a non-public address ({host} -> {ip})"
    return None


def _fetch_to(url: str, dest: Path) -> dict[str, Any]:
    """Download `url` into `dest`, following up to MAX_REDIRECTS
    redirects and validating every hop, within the size and time
    limits. Returns {ok, contentType} or {ok: False, error}."""
    deadline = time.monotonic() + MAX_DOWNLOAD_SECONDS
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        refused = _check_public_url(current)
        if refused:
            return {"ok": False, "error": refused}
        try:
            with httpx.stream("GET", current, timeout=30.0, follow_redirects=False) as r:
                location = r.headers.get("location")
                if 300 <= r.status_code < 400 and location:
                    current = urljoin(current, location)
                    continue
                if r.status_code >= 400:
                    return {"ok": False, "error": f"HTTP {r.status_code} from {current}"}
                declared = r.headers.get("content-length")
                if declared and declared.isdigit() and int(declared) > MAX_DOWNLOAD_BYTES:
                    return {"ok": False, "error": f"file too large ({declared} bytes)"}
                written = 0
                with dest.open("wb") as f:
                    for chunk in r.iter_bytes():
                        written += len(chunk)
                        if written > MAX_DOWNLOAD_BYTES:
                            return {
                                "ok": False,
                                "error": f"file too large (over {MAX_DOWNLOAD_BYTES} bytes)",
                            }
                        if time.monotonic() > deadline:
                            return {"ok": False, "error": "download timed out"}
                        f.write(chunk)
                return {"ok": True, "contentType": r.headers.get("content-type", "")}
        except httpx.HTTPError as e:
            return {"ok": False, "error": f"fetch: {e}"}
    return {"ok": False, "error": "too many redirects"}


# Control characters (including CR/LF/TAB) and DEL. Page titles,
# subjects and answers all come from the web page the user was
# reading, so they are untrusted text as far as the vault is
# concerned.
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


def _flatten(text: Any) -> str:
    """Coerce arbitrary JSON to text and neutralise control characters.

    A page title of "Legit\\n![[secret]]\\n[x](https://evil)" used to
    land verbatim inside the `[[...]]` of the note, breaking its
    Markdown structure and letting the page inject Obsidian
    embed/link syntax into the user's vault. Collapsing every control
    character to a space keeps the note on one line and removes the
    injection vector.
    """
    if text is None:
        return ""
    if not isinstance(text, str):
        text = str(text)
    return _CONTROL_CHARS.sub(" ", text)


# Characters that carry meaning in Obsidian-flavoured Markdown. Page
# text and AI answers are untrusted (an answer can be steered by a
# prompt-injected page), so each of these is backslash-escaped before
# it is written into a note:
#   [ ] !   links, images, wikilinks and embeds — `![](https://…)`
#           makes Obsidian fetch a remote URL when the note is opened,
#           `![[Private/Note]]` transcludes another note
#   `       code spans — Dataview runs `= …` / `$= …` inline queries
#   $       MathJax
#   #       tags (and headings at line start)
#   %       `%%comments%%` that hide the rest of the line
#   * _ ~ = emphasis / strike / highlight
#   |       table cells
#   \       so an existing backslash cannot cancel our escapes
# `<` and `>` become HTML entities instead: Obsidian renders inline
# HTML (`<img src=…>`, `<iframe>`), and an HTML comment could also fake
# the `<!-- nx:… -->` dedup marker of a later entry.
_MARKDOWN_SPECIAL = re.compile(r"([\\`*_~=\[\]!#$%|])")


def _inline_text(text: Any) -> str:
    """Untrusted text made safe to place in a Markdown note body.

    Flattened to one line (see `_flatten`) and escaped so it renders as
    the literal characters — no links, embeds, HTML, code or queries.
    """
    flat = _flatten(text)
    escaped = _MARKDOWN_SPECIAL.sub(r"\\\1", flat)
    return escaped.replace("<", "&lt;").replace(">", "&gt;")


def _autolink(url: Any) -> str:
    """` (<https://…>)` for an http(s) URL, or "" for anything else.

    Only web URLs become links (no `javascript:`, `file:` or
    `obsidian:` schemes), and characters that could end the angle-
    bracket autolink early are percent-encoded.
    """
    flat = _flatten(url).strip()
    if not re.match(r"^https?://", flat, re.IGNORECASE):
        return ""
    safe = (
        flat.replace(" ", "%20")
        .replace("<", "%3C")
        .replace(">", "%3E")
    )
    return f" (<{safe}>)"


# New-style (2007+) and old-style arXiv identifiers, optional version.
_ARXIV_ID = re.compile(
    r"^(?:\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[A-Z]{2})?/\d{7})(?:v\d+)?$"
)


def _arxiv_id(value: Any) -> str:
    """The value if it is a well-formed arXiv identifier, else ""."""
    flat = _flatten(value).strip()
    return flat if _ARXIV_ID.match(flat) else ""


def _safe_name(text: Any, max_len: int = 120) -> str:
    """Reduce arbitrary text to a safe single-path-component filename.

    Keeps letters, digits, spaces, dash, underscore and dot; everything
    else becomes '-'. Refuses leading dots (hidden files) and empty
    results. Path separators can never survive this.

    Names longer than `max_len` get a short digest of the original
    appended, so two different papers whose titles share a long prefix
    do not collapse into the same note.
    """
    raw = _flatten(text)
    out = []
    for ch in raw:
        out.append(ch if (ch.isalnum() or ch in " -_.") else "-")
    cleaned = "".join(out).strip(" .")
    if len(cleaned) > max_len:
        digest = hashlib.sha1(raw.encode("utf-8", "replace")).hexdigest()[:8]
        keep = max(1, max_len - len(digest) - 1)
        cleaned = cleaned[:keep].strip(" .") + "-" + digest
    return cleaned or "untitled"


def _wikilink(text: Any) -> str:
    """Sanitize a string for use inside [[ ]]."""
    flat = _flatten(text)
    return (
        flat.replace("[", "(")
        .replace("]", ")")
        .replace("|", "-")
        .replace("#", " ")
        .strip()
        or "untitled"
    )


def _entry_marker(entry: dict[str, Any]) -> str:
    """Stable dedup marker for an entry. Prefers the IndexedDB id;
    falls back to a content hash so id-less entries still dedupe."""
    eid = entry.get("id")
    if eid is not None:
        # The id is echoed into an HTML comment in the note. Strip
        # anything that could close the comment early, so a crafted
        # id cannot inject Markdown into the vault.
        safe = "".join(ch for ch in str(eid) if ch.isalnum() or ch in "._:-")[:64]
        if safe:
            return f"nx:{safe}"
    raw = json.dumps(entry, sort_keys=True, default=str)
    return f"nx:h{hashlib.sha1(raw.encode('utf-8')).hexdigest()[:12]}"


def _entry_date(entry: dict[str, Any]):
    from datetime import datetime

    ts = entry.get("ts")
    try:
        return datetime.fromtimestamp(float(ts))
    except (TypeError, ValueError, OSError, ArithmeticError):
        # ArithmeticError covers OverflowError, which
        # datetime.fromtimestamp raises for an out-of-range float
        # (e.g. ts=1e308). One malformed record must not kill the
        # host process.
        return datetime.now()


def _daily_block(entry: dict[str, Any]) -> str:
    """One study-log entry rendered as a Markdown section for the
    daily log. Wikilinks link the page and (when resolved) the paper
    so Obsidian/Graphium see the edges.

    Every page- or model-derived field goes through `_inline_text`,
    `_wikilink` or `_autolink`: nothing untrusted reaches the note as
    live Markdown."""
    dt = _entry_date(entry)
    kind = entry.get("kind", "explain")
    subject = _inline_text(entry.get("subject") or entry.get("term") or "(no subject)")
    page_title = entry.get("pageTitle") or entry.get("pageUrl") or "unknown page"
    source = _inline_text(entry.get("source") or "unknown")
    answer = _inline_text(entry.get("answer") or "").strip()
    paper_title = _flatten(entry.get("paperTitle")).strip()
    paper_arxiv = _arxiv_id(entry.get("paperArxivId"))

    lines = [
        f"### {dt:%H:%M} — {'Explain' if kind == 'explain' else 'Selection explained'}: “{subject}”",
        "",
        f"- Page: [[{_wikilink(page_title)}]]" + _autolink(entry.get("pageUrl")),
        f"- Source: {source}",
    ]
    if paper_title or paper_arxiv:
        paper_label = paper_title or paper_arxiv
        arxiv_bit = f" · arXiv:{paper_arxiv}" if paper_arxiv else ""
        lines.append(f"- Paper: [[{_wikilink(paper_label)}]]{arxiv_bit}")
    if answer:
        lines += ["", "> " + answer]
    lines += ["", f"<!-- {_entry_marker(entry)} -->", ""]
    return "\n".join(lines)


def _paper_block(entry: dict[str, Any]) -> str:
    """One mention rendered inside a per-paper note."""
    dt = _entry_date(entry)
    subject = _flatten(entry.get("subject") or entry.get("term") or "")
    page_title = entry.get("pageTitle") or entry.get("pageUrl") or "unknown page"
    answer = _flatten(entry.get("answer") or "").strip()
    # Truncate BEFORE escaping so an escape sequence is never cut in half.
    excerpt = answer[:280]
    excerpt = _inline_text(excerpt) + ("…" if len(answer) > 280 else "")

    subj = f" — “{_inline_text(subject[:120])}”" if subject else ""
    lines = [
        f"- {dt:%Y-%m-%d} on [[{_wikilink(page_title)}]]" + _autolink(entry.get("pageUrl")) + subj,
    ]
    if excerpt:
        lines.append(f"  > {excerpt}")
    lines.append(f"  <!-- {_entry_marker(entry)} -->")
    return "\n".join(lines)


def _append_dedup(path: Path, block: str, marker: str) -> str:
    """Append `block` to `path` unless `marker` is already present.
    Returns 'written' or 'skipped'. Creates parent dirs and a file
    header is the caller's job (handled by the callers below).

    The marker is matched as the whole HTML comment the blocks write,
    `<!-- nx:… -->`, not as a bare substring: "nx:1" is a prefix of
    "nx:10", so a bare search would skip entry 1 once entry 10 was
    written. Untrusted text can never contain a literal "<!--" (it is
    escaped by `_inline_text`), so the comment cannot be faked."""
    existing = ""
    if path.exists():
        try:
            existing = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            existing = ""
    if f"<!-- {marker} -->" in existing:
        return "skipped"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as f:
        f.write(block)
    return "written"


def _do_log_study(req: dict[str, Any]) -> dict[str, Any]:
    """Persist study-log entries as Markdown notes in the vault.

    Request shape:
        { entries: [StudyEntry, ...] }   (from the extension's
        IndexedDB study log, serialized over native messaging)

    Writes:
        <STUDY_ROOT>/Logs/YYYY-MM-DD.md     — chronological log
        <STUDY_ROOT>/Papers/<name>.md       — one note per resolved paper

    Returns { ok, written, skipped, root }.
    """
    entries = req.get("entries")
    if not isinstance(entries, list):
        return {"ok": False, "error": "missing 'entries' list"}
    entries = entries[:500]

    written = skipped = 0
    errors: list[str] = []

    # Group by local date for the daily logs.
    daily: dict[str, list[dict[str, Any]]] = {}
    papers: dict[str, list[dict[str, Any]]] = {}
    paper_meta: dict[str, dict[str, Any]] = {}

    for e in entries:
        if not isinstance(e, dict):
            continue
        dt = _entry_date(e)
        daily.setdefault(f"{dt:%Y-%m-%d}", []).append(e)
        label = e.get("paperTitle") or e.get("paperArxivId")
        if label:
            key = _safe_name(
                f"{e.get('paperArxivId') or 'paper'} - {label}"
            )
            papers.setdefault(key, []).append(e)
            paper_meta[key] = e

    try:
        # Daily logs.
        for date, items in daily.items():
            path = STUDY_ROOT / "Logs" / f"{date}.md"
            if not path.exists():
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(f"# Study log — {date}\n\n", encoding="utf-8")
            for e in items:
                result = _append_dedup(path, _daily_block(e), _entry_marker(e))
                written += result == "written"
                skipped += result == "skipped"

        # Per-paper notes.
        for name, items in papers.items():
            meta = paper_meta[name]
            path = STUDY_ROOT / "Papers" / f"{name}.md"
            if not path.exists():
                path.parent.mkdir(parents=True, exist_ok=True)
                title = _inline_text(meta.get("paperTitle") or name)
                arxiv = _arxiv_id(meta.get("paperArxivId"))
                header = [f"# {title}", ""]
                if arxiv:
                    header.append(f"- arXiv: [{arxiv}](https://arxiv.org/abs/{arxiv})")
                header += ["", "## Mentions", ""]
                path.write_text("\n".join(header), encoding="utf-8")
            for e in items:
                result = _append_dedup(path, _paper_block(e) + "\n", _entry_marker(e))
                written += result == "written"
                skipped += result == "skipped"
    except OSError as exc:
        errors.append(str(exc))

    if errors:
        return {"ok": False, "error": "; ".join(errors), "written": written, "skipped": skipped}
    log(f"log_study: {written} written, {skipped} skipped -> {STUDY_ROOT}")
    return {
        "ok": True,
        "written": written,
        "skipped": skipped,
        "root": str(STUDY_ROOT),
    }


def main() -> None:
    log("host started")
    while True:
        try:
            msg = recv_message()
        except FramingError as e:
            send_message({"ok": False, "error": str(e)})
            continue
        log(f"received: action={str(msg.get('action'))[:32]!r}")
        # One malformed record must never kill the host: if dispatch
        # raises, Chrome sees the native port close and EVERY later
        # native call fails until the host is relaunched. Reply with
        # an error instead.
        try:
            result = dispatch(msg)
        except Exception as e:  # noqa: BLE001 — a bad record is not fatal
            result = {"ok": False, "error": f"host: {type(e).__name__}: {e}"}
        send_message(result)


if __name__ == "__main__":
    main()
