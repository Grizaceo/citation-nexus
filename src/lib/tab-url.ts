// Citation Nexus — tab URL identity
//
// The background worker keeps per-tab scan state (findings, title, a
// page-text excerpt) keyed by tab id. A tab id survives navigation, so
// the state has to be tied to the document it was captured from too —
// otherwise the popup can show, or worse send to the cloud, the text
// of the PREVIOUS page in that tab (e.g. after navigating to a PDF or
// a chrome:// page, where no content script runs to overwrite it).

/**
 * Do two URLs point at the same document?
 *
 * The fragment is ignored: jumping to `#section-2` does not change the
 * page text. Anything unparseable or empty never matches — when the
 * identity of the page can't be established, callers must treat the
 * state as not belonging to it.
 */
export function sameDocumentUrl(
  a: string | undefined | null,
  b: string | undefined | null
): boolean {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    ua.hash = "";
    ub.hash = "";
    return ua.href === ub.href;
  } catch {
    return false;
  }
}
