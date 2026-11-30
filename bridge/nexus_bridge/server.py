"""Citation Nexus — bridge server.

Endpoints:
    GET  /health
    GET  /patterns
    POST /scan
    POST /import
    POST /download          (new: fetch + write a paper to vault/papers/)
    GET  /papers            (new: list downloaded files)
    POST /batch-download    (new: download many in one call)
"""

from __future__ import annotations

import argparse
import ipaddress
import logging
import mimetypes
import os
import socket
import time
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

logger = logging.getLogger("nexus_bridge")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

DEFAULT_VAULT_ROOT = Path("~/.local/share/nexus/vault").expanduser()
# Papers go under vault/papers/<category>/<id>.<format>. Mirrors
# agent/native_host.py's PAPERS_ROOT.
PAPERS_ROOT = DEFAULT_VAULT_ROOT / "papers"

# Built-in catalog of pattern sets, mirrored from src/patterns/sets/*.ts.
# Kept in sync manually; tests verify the TS side matches.
PATTERN_SETS: list[dict[str, Any]] = [
    {
        "id": "citations",
        "name": "Citations",
        "patterns": [
            "arxiv.id",
            "arxiv.abs",
            "arxiv.bare",
            "arxiv.oldstyle",
            "acl.anthology",
            "citation.authoryear",
            "doi",
            "doi.url",
            "pmid",
            "pmcid",
            "github",
            "biorxiv",
            "medrxiv",
        ],
    },
    {
        "id": "science",
        "name": "Science (English)",
        "patterns": [
            "math.theorem",
            "math.definition",
            "math.equation",
            "math.bigO",
            "physics.particle",
            "physics.detector",
            "physics.units",
            "bio.gene",
            "bio.protein",
            "bio.technique",
            "bio.taxonomy",
            "cs.venue",
            "cs.model",
            "cs.dataset",
            "chem.formula",
        ],
    },
]

# The bridge is versioned independently of the Chrome extension.
# The extension has its own 4-digit semver (currently 0.2.0.0,
# see /VERSION and package.json). The bridge bumps on its own
# cadence, driven by API changes here, not by extension releases.
# The /health endpoint exposes the bridge version — it's not a
# proxy for the extension version, and the two are allowed to
# diverge. Sync them only when this bridge ships a behavior that
# callers need to gate on.
VERSION = "0.1.0"

app = FastAPI(title="Citation Nexus Bridge", version=VERSION)


class Source(BaseModel):
    url: str | None = None
    title: str | None = None


class ImportRequest(BaseModel):
    category: str
    pattern_id: str = Field(alias="patternId")
    text: str
    source: Source | None = None

    model_config = {"populate_by_name": True}


class ImportResponse(BaseModel):
    ok: bool
    stored: dict[str, str] | None = None
    error: str | None = None


class ScanRequest(BaseModel):
    text: str
    sets: list[str] | None = None


class Finding(BaseModel):
    pattern_id: str = Field(alias="patternId")
    category: str
    text: str
    start: int
    end: int

    model_config = {"populate_by_name": True}


class ScanResponse(BaseModel):
    findings: list[Finding]


class DownloadRequest(BaseModel):
    """Single-file download request. Mirrors DownloadInfo from the
    TS downloader module so the agent and the extension share
    the same payload shape."""
    url: str
    category: str
    filename: str
    format: str  # "pdf" | "html"


class DownloadResponse(BaseModel):
    ok: bool
    path: str | None = None
    size: int | None = None
    content_type: str | None = None
    skipped: str | None = None
    error: str | None = None


class BatchDownloadRequest(BaseModel):
    """Batch download — a list of DownloadRequest bodies, processed
    in order. The response mirrors the per-file status so the
    caller knows which ones succeeded and which were skipped."""
    items: list[DownloadRequest]


class BatchDownloadResponse(BaseModel):
    ok: bool
    results: list[DownloadResponse]


# ── Request hardening ─────────────────────────────────────────

# Host names a legitimate local client uses. A web page that rebinds
# its own domain to 127.0.0.1 (DNS rebinding) reaches the bridge with
# its own domain in the Host header — refuse those, or the page could
# drive the bridge as if it were same-origin.
ALLOWED_HOSTS = {"127.0.0.1", "localhost", "::1"}


@app.middleware("http")
async def _reject_foreign_host(request: Request, call_next):
    host = (request.headers.get("host") or "").strip().lower()
    if host.startswith("["):
        hostname = host[1 : host.find("]")] if "]" in host else host
    else:
        hostname = host.rsplit(":", 1)[0] if host.count(":") == 1 else host
    if hostname not in ALLOWED_HOSTS:
        return JSONResponse({"ok": False, "error": "forbidden host"}, status_code=403)
    return await call_next(request)


def _safe_segment(value: str) -> bool:
    """A single, non-hidden path segment: no separators, no NUL, no
    "." / "..", no leading dot."""
    return bool(value) and not (
        any(c in value for c in ("/", "\\", "\x00"))
        or value.startswith(".")
    )


def _inside(path: Path, root: Path) -> bool:
    """`path` resolves to `root` or somewhere below it. Compares path
    components, not string prefixes ("vault-evil" is not inside
    "vault")."""
    try:
        return path.resolve().is_relative_to(root.resolve())
    except OSError:
        return False


MAX_DOWNLOAD_BYTES = int(os.environ.get("NEXUS_MAX_DOWNLOAD_BYTES", 100 * 1024 * 1024))
MAX_DOWNLOAD_SECONDS = 120.0
MAX_REDIRECTS = 5


def _resolve_ips(host: str) -> list[str]:
    return [info[4][0] for info in socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)]


def _check_public_url(url: str) -> str | None:
    """None if `url` is http(s) and its host resolves only to public
    addresses; otherwise the reason it is refused (SSRF guard — the
    URL may come from a web page). Mirrors agent/native_host.py."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        return f"refusing non-http(s) URL scheme: {parts.scheme or '(none)'}"
    if not parts.hostname:
        return "URL has no host"
    try:
        ips = _resolve_ips(parts.hostname)
    except (OSError, UnicodeError) as e:
        return f"cannot resolve {parts.hostname}: {e}"
    for ip in ips or ["invalid"]:
        try:
            addr = ipaddress.ip_address(ip.split("%", 1)[0])
        except ValueError:
            return f"unexpected address for {parts.hostname}: {ip}"
        if not addr.is_global:
            return f"refusing to fetch from a non-public address ({parts.hostname} -> {ip})"
    return None


@app.get("/health")
def health() -> dict[str, Any]:
    return {"ok": True, "version": VERSION}


@app.get("/patterns")
def patterns() -> dict[str, Any]:
    return {"sets": PATTERN_SETS}


@app.post("/scan", response_model=ScanResponse)
def scan(req: ScanRequest) -> ScanResponse:
    # The bridge is intentionally thin for scan — the agent or extension
    # already has the compiled pattern set. We just re-export the request
    # shape so an external agent without the extension can hit the same
    # endpoint contract.
    raise HTTPException(
        status_code=501,
        detail="Scan runs in the extension. Use the bridge for /import and /patterns only.",
    )


@app.post("/import", response_model=ImportResponse)
def import_finding(req: ImportRequest) -> ImportResponse:
    # Validate BEFORE touching the filesystem: the category becomes a
    # directory, and mkdir used to run before the traversal check.
    if not _safe_segment(req.category):
        return ImportResponse(ok=False, error="path traversal blocked")
    out_dir = DEFAULT_VAULT_ROOT / "imports" / req.category
    # Filename: alphanumeric + dash + underscore. Drop dots, slashes,
    # spaces, and any other shell-unfriendly character entirely.
    safe = "".join(c if (c.isalnum() or c in "-_") else "_" for c in req.text)[:80]
    target = out_dir / f"{safe}.md"
    # Defence in depth: refuse any path that escapes the vault.
    if not _inside(target, DEFAULT_VAULT_ROOT):
        return ImportResponse(ok=False, error="path traversal blocked")
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        target.write_text(_render(req), encoding="utf-8")
        return ImportResponse(ok=True, stored={"path": str(target)})
    except Exception as e:  # noqa: BLE001
        logger.exception("import failed")
        return ImportResponse(ok=False, error=str(e))


def _render(req: ImportRequest) -> str:
    src = req.source or Source()
    return (
        f"# {req.text}\n\n"
        f"- category: {req.category}\n"
        f"- pattern: {req.pattern_id}\n"
        f"- source_url: {src.url or ''}\n"
        f"- source_title: {src.title or ''}\n"
        f"- imported_by: citation-nexus-bridge/{VERSION}\n"
    )


def _do_download(req: DownloadRequest) -> DownloadResponse:
    """Fetch `url` and write the body to PAPERS_ROOT/<category>/<filename>.<format>.

    Mirrors the logic in agent/native_host.py — same gating
    (skip if file exists and is >1 KB), same path safety
    (refuse path separators), same shape of response.
    """
    if not (req.url and req.category and req.filename and req.format):
        return DownloadResponse(ok=False, error="missing required field")
    if req.format not in ("pdf", "html"):
        return DownloadResponse(ok=False, error=f"unsupported format: {req.format}")
    if not _safe_segment(req.filename):
        return DownloadResponse(ok=False, error=f"unsafe filename: {req.filename!r}")
    if not _safe_segment(req.category):
        return DownloadResponse(ok=False, error=f"unsafe category: {req.category!r}")

    target_dir = PAPERS_ROOT / req.category
    if not _inside(target_dir, PAPERS_ROOT):
        return DownloadResponse(ok=False, error="category escapes the vault")
    target = target_dir / f"{req.filename}.{req.format}"

    if target.exists() and target.stat().st_size > 1024:
        return DownloadResponse(
            ok=True,
            path=str(target),
            size=target.stat().st_size,
            content_type=mimetypes.guess_type(str(target))[0] or "",
            skipped="already exists",
        )

    try:
        target_dir.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        return DownloadResponse(ok=False, error=f"write: {e}")
    # Written under a temporary name and renamed when complete, so an
    # interrupted transfer never looks like a finished download.
    tmp = target_dir / f".{req.filename}.{req.format}.part"
    try:
        deadline = time.monotonic() + MAX_DOWNLOAD_SECONDS
        current = req.url
        content_type = ""
        for _ in range(MAX_REDIRECTS + 1):
            refused = _check_public_url(current)
            if refused:
                return DownloadResponse(ok=False, error=refused)
            with httpx.stream("GET", current, timeout=30.0, follow_redirects=False) as r:
                location = r.headers.get("location")
                if 300 <= r.status_code < 400 and location:
                    current = urljoin(current, location)
                    continue
                if r.status_code >= 400:
                    return DownloadResponse(
                        ok=False, error=f"HTTP {r.status_code} from {current}"
                    )
                content_type = r.headers.get("content-type", "")
                written = 0
                with tmp.open("wb") as f:
                    for chunk in r.iter_bytes():
                        written += len(chunk)
                        if written > MAX_DOWNLOAD_BYTES:
                            return DownloadResponse(ok=False, error="file too large")
                        if time.monotonic() > deadline:
                            return DownloadResponse(ok=False, error="download timed out")
                        f.write(chunk)
                break
        else:
            return DownloadResponse(ok=False, error="too many redirects")
        os.replace(tmp, target)
        size = target.stat().st_size
    except httpx.HTTPError as e:
        return DownloadResponse(ok=False, error=f"fetch: {e}")
    except OSError as e:
        return DownloadResponse(ok=False, error=f"write: {e}")
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass

    return DownloadResponse(
        ok=True,
        path=str(target),
        size=size,
        content_type=content_type,
    )


@app.post("/download", response_model=DownloadResponse)
def download(req: DownloadRequest) -> DownloadResponse:
    """Single-file download. The agent can use this to fetch a
    paper the extension surfaced."""
    return _do_download(req)


@app.post("/batch-download", response_model=BatchDownloadResponse)
def batch_download(req: BatchDownloadRequest) -> BatchDownloadResponse:
    """Many downloads in one call. Items are processed sequentially;
    a failure on one does not abort the others. The response lists
    per-item status so the caller can present a summary."""
    results = [_do_download(item) for item in req.items]
    return BatchDownloadResponse(ok=all(r.ok for r in results), results=results)


@app.get("/papers")
def list_papers(category: str | None = None) -> dict[str, Any]:
    """List downloaded papers. Optional `?category=...` filter.
    Returns paths + sizes so the agent can summarize what's
    on disk before asking the user what to do with it."""
    if category is not None and not _safe_segment(category):
        raise HTTPException(status_code=400, detail="invalid category")
    base = PAPERS_ROOT if category is None else PAPERS_ROOT / category
    if not base.exists():
        return {"count": 0, "items": [], "category": category}
    items: list[dict[str, Any]] = []
    for path in sorted(base.rglob("*")):
        if not path.is_file():
            continue
        if path.stat().st_size == 0:
            continue
        # path is e.g. <PAPERS_ROOT>/<category>/<filename>.<format>
        rel = path.relative_to(PAPERS_ROOT)
        parts = rel.parts
        cat = parts[0] if len(parts) > 1 else ""
        items.append(
            {
                "category": cat,
                "filename": path.name,
                "path": str(path),
                "size": path.stat().st_size,
            }
        )
    return {"count": len(items), "items": items, "category": category}


def run() -> None:  # pragma: no cover (entry point)
    parser = argparse.ArgumentParser(description="Citation Nexus bridge")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=3002)
    args = parser.parse_args()
    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":  # pragma: no cover
    run()
