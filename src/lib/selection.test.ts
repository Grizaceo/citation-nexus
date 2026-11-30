import { describe, it, expect } from "vitest";
import {
  SELECTION_MAX_CHARS,
  SELECTION_MIN_CHARS,
  SELECTION_TTL_MS,
  isValidSelectionPayload,
  normalizeSelection,
} from "./selection";

describe("normalizeSelection", () => {
  it("returns empty for null, undefined and non-strings", () => {
    expect(normalizeSelection(null)).toBe("");
    expect(normalizeSelection(undefined)).toBe("");
    // @ts-expect-error — runtime guard for untyped callers
    expect(normalizeSelection(42)).toBe("");
  });

  it("returns empty for selections below the minimum length", () => {
    expect(normalizeSelection("arXiv:2401.01234")).toBe("");
    expect(normalizeSelection("x".repeat(SELECTION_MIN_CHARS - 1))).toBe("");
  });

  it("accepts a selection at the minimum length", () => {
    const text = "x".repeat(SELECTION_MIN_CHARS);
    expect(normalizeSelection(text)).toBe(text);
  });

  it("collapses whitespace runs and trims", () => {
    const raw =
      "  The   quick\n\nbrown\t fox  jumps over the lazy dog repeatedly  ";
    expect(normalizeSelection(raw)).toBe(
      "The quick brown fox jumps over the lazy dog repeatedly"
    );
  });

  it("caps the result at SELECTION_MAX_CHARS", () => {
    const raw = "x".repeat(SELECTION_MAX_CHARS + 500);
    expect(normalizeSelection(raw)).toHaveLength(SELECTION_MAX_CHARS);
  });

  it("returns empty for whitespace-only selections", () => {
    expect(normalizeSelection("   \n\t  ")).toBe("");
  });
});

describe("isValidSelectionPayload", () => {
  it("accepts a well-formed payload", () => {
    expect(
      isValidSelectionPayload({
        text: "x".repeat(SELECTION_MIN_CHARS),
        pageTitle: "A paper",
        url: "https://example.com",
      })
    ).toBe(true);
  });

  it("rejects missing, short or mistyped text", () => {
    expect(isValidSelectionPayload(null)).toBe(false);
    expect(isValidSelectionPayload({})).toBe(false);
    expect(isValidSelectionPayload({ text: "short" })).toBe(false);
    expect(isValidSelectionPayload({ text: 42 })).toBe(false);
  });

  it("accepts a payload captured just now", () => {
    expect(
      isValidSelectionPayload({
        text: "x".repeat(SELECTION_MIN_CHARS),
        createdAt: Date.now(),
      })
    ).toBe(true);
  });

  it("rejects a payload older than the TTL", () => {
    // chrome.storage.session survives service-worker suspension for
    // the whole browser session, so a selection made hours ago would
    // otherwise reappear in the popup unannounced.
    expect(
      isValidSelectionPayload({
        text: "x".repeat(SELECTION_MIN_CHARS),
        createdAt: Date.now() - SELECTION_TTL_MS - 1_000,
      })
    ).toBe(false);
  });

  it("rejects a payload with a non-finite timestamp", () => {
    expect(
      isValidSelectionPayload({
        text: "x".repeat(SELECTION_MIN_CHARS),
        createdAt: Number.POSITIVE_INFINITY,
      })
    ).toBe(false);
    expect(
      isValidSelectionPayload({
        text: "x".repeat(SELECTION_MIN_CHARS),
        createdAt: Number.NaN,
      })
    ).toBe(false);
  });

  it("accepts a payload with no timestamp (older build)", () => {
    expect(
      isValidSelectionPayload({ text: "x".repeat(SELECTION_MIN_CHARS) })
    ).toBe(true);
  });
});
