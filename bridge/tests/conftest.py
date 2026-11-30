"""Shared fixtures for the bridge tests."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


@pytest.fixture(autouse=True)
def _no_real_dns(monkeypatch):
    """The download SSRF guard resolves the URL's host. Tests must not
    depend on the network, so every host resolves to a public address
    unless a test says otherwise."""
    import nexus_bridge.server as server

    monkeypatch.setattr(server, "_resolve_ips", lambda host: ["93.184.216.34"])
