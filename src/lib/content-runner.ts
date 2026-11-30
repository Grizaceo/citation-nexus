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

/** How much of the sentence around a match we ship as the finding's
 *  `context`.
 *
 *  The context is what the AI feature feeds to the model, so it is
 *  the one piece of page prose that can leave the device (when the
 *  on-device model is unavailable and the SDK falls back to the
 *  cloud). Bounding it here — rather than trusting every sentence
 *  to be short — means a page with a single 10,000-character
 *  "sentence" (minified markup, a runaway caption, a table dumped
 *  into a <p>) cannot turn an [Explain] click into a full-page
 *  upload. 500 characters is enough to carry the meaning of a
 *  citation in context and short enough to stay comfortably inside
 *  the on-device model's single-turn input. */
export const AI_CONTEXT_MAX_CHARS = 500;

/** Tags whose text is never readable prose. Script and style bodies
 *  are code and CSS — sending them to a model is noise at best and
 *  a source of leaked tokens/paths at worst. `noscript` holds
 *  fallback markup that the reader never sees, and `template` holds
 *  inert markup the browser does not render. */
const EXCLUDED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

/** Collapse whitespace runs and trim. Page text is full of
 *  newlines and indentation; the model doesn't need them and the
 *  message stays much smaller. */
export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Collect the readable text of a node, skipping script/style/etc.
 *
 * `textContent` would happily concatenate a <script> body into the
 * excerpt — the first 8k of a page whose <head> carries an inline
 * analytics bundle would be JavaScript, not prose. We walk the tree
 * instead and prune the excluded subtrees as we go.
 *
 * The node-type constants are hard-coded rather than read from the
 * global `Node`: this module is imported by the content script, by
 * the unit tests, and by the CLI, and it must not assume a DOM
 * global exists.
 */
function collectReadableText(node: Node, out: string[]): void {
  const type = node.nodeType;
  if (type === 3) {
    // TEXT_NODE
    out.push(node.nodeValue ?? "");
    return;
  }
  if (type !== 1 && type !== 9 && type !== 11) {
    // ELEMENT_NODE, DOCUMENT_NODE, DOCUMENT_FRAGMENT_NODE
    return;
  }
  const tag = (node as Element).tagName;
  if (tag && EXCLUDED_TAGS.has(tag.toUpperCase())) return;
  for (const child of Array.from(node.childNodes)) {
    collectReadableText(child, out);
  }
}

/** Build the page excerpt for the cloud digest. */
export function buildPageExcerpt(root: Node): string {
  const parts: string[] = [];
  collectReadableText(root, parts);
  const collapsed = collapseWhitespace(parts.join(" "));
  return collapsed.length > PAGE_EXCERPT_MAX_CHARS
    ? collapsed.slice(0, PAGE_EXCERPT_MAX_CHARS)
    : collapsed;
}

/**
 * Cut a sentence down to `maxChars`, keeping the window centred on
 * the match.
 *
 * The match is what the reader is asking about, so it must always
 * survive the cut: we centre the window on it and mark the trimmed
 * ends with an ellipsis. Word boundaries are respected so the model
 * doesn't receive half a word.
 */
export function truncateContextAround(
  sentence: string,
  matchText: string,
  maxChars: number = AI_CONTEXT_MAX_CHARS
): string {
  if (sentence.length <= maxChars) return sentence;

  const idx = matchText ? sentence.indexOf(matchText) : -1;
  const center =
    idx >= 0
      ? idx + Math.floor(matchText.length / 2)
      : Math.floor(sentence.length / 2);

  let from = Math.max(0, center - Math.floor(maxChars / 2));
  let to = Math.min(sentence.length, from + maxChars);
  // Re-anchor if the first slice ran past the end of the sentence.
  from = Math.max(0, to - maxChars);

  // Prefer word boundaries: drop a partial word at the start and
  // back off a partial word at the end.
  if (from > 0) {
    const space = sentence.indexOf(" ", from);
    if (space !== -1 && space < to) from = space + 1;
  }
  if (to < sentence.length) {
    const space = sentence.lastIndexOf(" ", to);
    if (space > from) to = space;
  }

  const window = sentence.slice(from, to).trim();
  const prefix = from > 0 ? "… " : "";
  const suffix = to < sentence.length ? " …" : "";
  return prefix + window + suffix;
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
  // and we want the original prose around the match. The sentence
  // is then cut down to a window around the match: the context is
  // the one piece of page prose the AI feature can hand to the
  // cloud, so it is bounded here rather than at the other end.
  const contexts = new Map<Finding, string>();
  for (const f of findings) {
    const value = f.node?.nodeValue ?? "";
    if (!value) continue;
    const sentence = findContainingSentence(value, f.start, f.end);
    if (sentence) contexts.set(f, truncateContextAround(sentence, f.text));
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
