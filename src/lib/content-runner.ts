// Citation Nexus — Content-script scan runner
// Pure function that performs one scan-and-render cycle. Extracted
// from content.ts so the scan logic can be unit-tested without a
// real DOM MutationObserver / setTimeout environment.

import { applyPatterns, PatternRegistry } from "@/patterns/registry";
import { findContainingSentence, renderHighlights } from "@/patterns/highlight";
import type { Finding } from "@/patterns/core";

export interface PageInfo {
  url: string;
  title: string;
}

export interface ScanMessage {
  type: "CITATIONS_UPDATE";
  payload: {
    url: string;
    title: string;
    findings: Array<{
      patternId: string;
      category: string;
      label: string;
      text: string;
      start: number;
      end: number;
      /** The sentence the match was found in. Empty for metadata
       *  findings (meta tags, JSON-LD), which have no prose around
       *  them. This is what the AI feature feeds to the model so it
       *  can explain the reference *in context*. */
      context: string;
    }>;
    /** First slice of the page's readable text, whitespace-collapsed.
     *  Used by the cloud-side "page digest" feature. It is captured
     *  locally and only leaves the device when the user explicitly
     *  asks for the digest. */
    pageExcerpt: string;
  };
}

export interface ScanOptions {
  /**
   * When false (default), only the sentence wrapper renders. Keyword
   * highlight spans are not emitted at all — the page stays quiet
   * for diagonal reading. When true, the bright per-category
   * keyword highlights are rendered too.
   */
  showKeywords: boolean;
}

/** How much page text we keep for the cloud-side digest. The Gemini
 *  cloud models take far more, but a bounded excerpt keeps the
 *  message we send to the service worker small and the amount of
 *  page text we are willing to hand to the cloud explicit. */
export const PAGE_EXCERPT_MAX_CHARS = 8_000;

/** Collapse whitespace runs and trim. Page text is full of
 *  newlines and indentation; the model doesn't need them and the
 *  message stays much smaller. */
export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Build the page excerpt for the cloud digest. */
export function buildPageExcerpt(root: Node): string {
  const raw = root.textContent ?? "";
  const collapsed = collapseWhitespace(raw);
  return collapsed.length > PAGE_EXCERPT_MAX_CHARS
    ? collapsed.slice(0, PAGE_EXCERPT_MAX_CHARS)
    : collapsed;
}

export function runScanCycle(
  root: Node,
  registry: PatternRegistry,
  page: PageInfo,
  send: (msg: ScanMessage) => void,
  options: ScanOptions = { showKeywords: false }
): number {
  const findings = applyPatterns(root, registry);

  // Sentence context for each finding — computed BEFORE rendering,
  // because renderHighlights() replaces the text nodes in the DOM
  // and we want the original prose around the match.
  const contexts = new Map<Finding, string>();
  for (const f of findings) {
    const value = f.node?.nodeValue ?? "";
    if (!value) continue;
    const sentence = findContainingSentence(value, f.start, f.end);
    if (sentence) contexts.set(f, sentence);
  }

  // Only text-body findings are highlightable. Meta-tag and
  // JSON-LD findings are metadata; they appear in the popup but
  // the visual highlighter skips them.
  renderHighlights(findings, { showKeywords: options.showKeywords });
  send({
    type: "CITATIONS_UPDATE",
    payload: {
      url: page.url,
      title: page.title,
      findings: findings.map((f) => ({
        patternId: f.patternId,
        category: f.category,
        label: f.label,
        text: f.text,
        start: f.start,
        end: f.end,
        context: contexts.get(f) ?? "",
      })),
      pageExcerpt: buildPageExcerpt(root),
    },
  });
  return findings.length;
}
