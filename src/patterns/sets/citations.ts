// Citation Nexus — Citation Pattern Set
// Detects academic citations: arXiv, DOI, PubMed, GitHub, PMC, bioRxiv, medRxiv.

import type { PatternSet } from "../core";

// ── Author–year citation building blocks ─────────────────────────
//
// The author–year pattern is the lowest-precision one in the set, so
// it is built from named parts rather than one unreadable literal.
//
// Two properties matter:
//
// 1. It must require a *citation cue*. The old shape matched any
//    capitalised word next to a year, so "Build 2024", "Windows
//    2020" and "React 2020" all became citations. A citation is now
//    only recognised when one of these holds:
//      A. the author is delimited — "(Smith, 2020)", "[Smith 2020]",
//         ", Smith 2020" (the opening delimiter is matched by a
//         zero-width lookbehind so it stays out of the finding text);
//      B. a connector is present — "et al.", "and Jones", "& Jones";
//      C. the year is parenthesised — "Smith (2020)".
//    A bare "Word 2024" is no longer a citation.
//
// 2. It must not backtrack catastrophically. The old regex nested
//    unbounded quantifiers inside a bounded repetition
//    (`(?=[a-zA-Z'’.\-]*[a-z])` inside `(?:…){0,2}`), so every start
//    position rescanned the whole remaining string: a 120 000-char
//    text node took 27.5 s and froze the tab. The name is now a
//    bounded, non-ambiguous shape with no lookahead.
//
//    Every quantifier that can follow a name is BOUNDED as well. An
//    unbounded connector chain (`(?:and Jones)*`) still made each
//    start position walk to the end of a long "Smith and Jones and
//    Jones …" run — quadratic: 200 KB froze the tab for ~18 s. So did
//    the adjacent whitespace runs in `[\s,]*\(?\s*` after "(Smith"
//    followed by a long run of spaces. With at most 3 connectors and
//    a handful of separator characters, each attempt does a constant
//    amount of work and a scan is linear in the text length. Real
//    citations never need more: "Smith, Jones and Lee (2020)" still
//    matches from "Jones".

/** A capitalised surname: an upper-case letter followed by a
 *  lower-case one, then up to 24 more name characters. */
const AUTHOR_NAME = "[A-Z](?:[a-z]|'[a-z])[a-zA-Z'’.\\-]{0,24}";

/** "et al." / "and Smith" / "& Smith" — the multi-author cues. */
const AUTHOR_CONNECTOR =
  "[\\s,]{1,6}(?:et\\s{1,3}al\\.?|and\\s{1,3}" +
  AUTHOR_NAME +
  "|&\\s{0,3}" +
  AUTHOR_NAME +
  ")";

/** At most this many connectors after the first author. */
const MAX_CONNECTORS = 3;

/** Separator between the author list and the year: a few spaces or
 *  commas and an optional opening parenthesis. Bounded — see (2). */
const AUTHOR_YEAR_GAP = "[\\s,]{0,6}\\(?\\s{0,3}";

/** Words that are capitalised but are never an author. */
const NOT_AN_AUTHOR =
  "January|February|March|April|May|June|July|August|September|October|November|December|" +
  "Fig(?:ure)?|Table|Eq(?:uation)?|Section|Chapter|Algorithm|Appendix|" +
  "The|This|These|Those|It|Its|We|Our|Their|They|He|She|" +
  "In|On|For|As|At|By|To|From|With|Without|After|Before|During|Since|Until|" +
  "Between|Among|Within|Across|Per|Via|vs|etc|e\\.g|i\\.e|" +
  "No|Vol|Issue|Part|Step|Phase|Stage|Round|Version|Release|Copyright|All|Rights|Reserved";

const AUTHOR_YEAR_REGEX =
  // The capture group spans the citation body (including the year)
  // but not the opening delimiter, which the lookbehind consumes.
  "((?:" +
  // A. delimited citation: "(Smith, 2020)", "[Smith 2020]".
  "(?<=[(\\[,]\\s{0,12})\\b(?!" +
  NOT_AN_AUTHOR +
  ")" +
  AUTHOR_NAME +
  "(?:" +
  AUTHOR_CONNECTOR +
  `){0,${MAX_CONNECTORS}}` +
  AUTHOR_YEAR_GAP +
  "|" +
  // B. connector citation: "Smith et al. 2020", "Smith and Jones 2019".
  "\\b(?!" +
  NOT_AN_AUTHOR +
  ")" +
  AUTHOR_NAME +
  "(?:" +
  AUTHOR_CONNECTOR +
  `){1,${MAX_CONNECTORS}}` +
  AUTHOR_YEAR_GAP +
  "|" +
  // C. parenthesised year: "Smith (2020)".
  "\\b(?!" +
  NOT_AN_AUTHOR +
  ")" +
  AUTHOR_NAME +
  "(?:" +
  AUTHOR_CONNECTOR +
  `){0,${MAX_CONNECTORS}}` +
  "[\\s,]{0,6}\\(\\s{0,3}" +
  // close the non-capturing alternation group
  ")" +
  // the year, still inside the capture group
  "(?:19|20)\\d{2}[a-z]?" +
  // close the capture group
  ")";

export const citationsSet: PatternSet = {
  id: "citations",
  name: "Citations",
  description: "Academic and code citations: arXiv, DOI, PMID, GitHub, PMC, preprints.",
  patterns: [
    {
      id: "arxiv.id",
      label: "arXiv ID",
      category: "citation",
      priority: 1,
      // Strict: require `arXiv:` prefix. Bare id matching (without prefix)
      // would collide with phone numbers, version strings, and dates —
      // precision loss outweighs the small recall gain. Use the URL pattern
      // (`arxiv.abs`) for in-the-wild citations.
      regex: "arXiv:\\s*(\\d{4}\\.\\d{4,5}(?:v\\d+)?)",
      flags: "gi",
      tooltip: "arXiv preprint",
      // Falsifiers: drop matches that are clearly not real
      // citations. Inherited from the dogfooding pass.
      falsifiers: [
        // arXiv IDs inside <code> or <pre> are usually pasted
        // example payloads, configuration snippets, or test
        // fixtures, not a citation of an actual paper.
        { parent: { tag: "CODE" } },
        { parent: { tag: "PRE" } },
      ],
    },
    {
      id: "arxiv.abs",
      label: "arXiv abstract URL",
      category: "citation",
      regex: "arxiv\\.org/(?:abs|pdf)/(\\d{4}\\.\\d{4,5}(?:v\\d+)?)",
      flags: "gi",
      tooltip: "arXiv link",
    },
    {
      id: "doi",
      label: "DOI",
      category: "citation",
      regex: "\\b10\\.\\d{4,9}/[-._;()/:A-Z0-9]+\\b",
      flags: "gi",
      tooltip: "Digital Object Identifier",
      falsifiers: [
        // DOI in a list (followed by `, 10.` or `; 10.`) — the
        // comma/semicolon + space + DOI prefix pattern. The FIRST
        // DOI in a comma-separated list is dropped; subsequent
        // DOIs survive (their preceding text is not a DOI).
        { after: /^[;,]\s*10\./ },
      ],
    },
    {
      id: "arxiv.bare",
      label: "arXiv ID",
      category: "citation",
      priority: 0,
      // Bare new-style arXiv IDs ("1706.03762") with no prefix. The
      // strict `arxiv.id` pattern above requires "arXiv:" because
      // bare \d{4}.\d{4,5} shapes can collide with version strings
      // and other dotted numbers — but on scholarly pages the vast
      // majority of these ARE arXiv IDs, and missing them was the
      // biggest recall gap. Overlap resolution keeps `arxiv.id` and
      // `arxiv.abs` winning inside "arXiv:…" and URLs (same start,
      // longer originalLength), so this only fires on truly bare
      // identifiers. Falsifiers kill the remaining obvious FPs.
      //
      // The shape is validated, not just \d{4}.\d{4,5}: the first
      // four digits are YYMM (April 2007 onwards, month 01–12), and
      // the sequence number has 4 digits up to 2014 and 5 digits
      // from 2015. That rejects prices and measurements such as
      // "1299.9900" or "4096.1024", which the Explain prompt would
      // otherwise present to the model as an arXiv paper.
      regex:
        "\\b(?:(?:0[7-9]|1[0-4])(?:0[1-9]|1[0-2])\\.\\d{4}|(?:1[5-9]|[2-9]\\d)(?:0[1-9]|1[0-2])\\.\\d{5})(?:v\\d+)?\\b",
      flags: "g",
      tooltip: "arXiv preprint (bare ID)",
      falsifiers: [
        { parent: { tag: "CODE" } },
        { parent: { tag: "PRE" } },
        // Version-ish contexts: "version 2024.1130", "release
        // 2024.1234" are CalVer/build numbers, not papers.
        { before: /(?:version|ver|release|build|revision|rev)\s*$/i },
        // Money: "$1706.0376", "€2101.12345".
        { before: /[$€£¥]\s*$/ },
      ],
    },
    {
      id: "arxiv.oldstyle",
      label: "arXiv ID (old style)",
      category: "citation",
      // Pre-2007 arXiv identifiers: "hep-th/9901001",
      // "math.GT/0309136", "cond-mat/0501001". Archive prefix is
      // lowercase/dotted, ID is exactly 7 digits (YYMMNNN).
      //
      // The archive prefix must come from the known arXiv archive
      // list. The previous shape (`[a-zA-Z][a-zA-Z.-]{1,20}/\d{7}`)
      // matched ANY word followed by a slash and seven digits, so
      // "example.com/1234567", "docs/1234567", "src/main/1234567"
      // and "USD/1234567" all became arXiv findings with an
      // arxiv.org/pdf link.
      regex:
        "\\b(?:(?:math|cond-mat|physics|q-bio|q-fin)(?:\\.[A-Za-z][A-Za-z-]{0,11})?|" +
        "hep-th|hep-ph|hep-ex|hep-lat|hep-an|hep-qc|hep-phi|hep-ef|" +
        "astro-ph|gr-qc|quant-ph|nucl-th|nucl-ex|nucl-an|cs|nlin|" +
        "chao-dyn|solv-int|patt-sol|adap-org|comp-gas|alg-geom|dg-ga|" +
        "funct-an|q-alg|mtrl-th|supr-con|chem-ph|acc-phys|ao-sci|" +
        "bayes-an|plasm-ph|atom-ph|cmp-lg)/\\d{7}\\b",
      flags: "g",
      tooltip: "arXiv preprint (legacy ID)",
      falsifiers: [
        { parent: { tag: "CODE" } },
        { parent: { tag: "PRE" } },
      ],
    },
    {
      id: "acl.anthology",
      label: "ACL Anthology paper",
      category: "citation",
      // ACL Anthology IDs: "2020.acl-main.1", "2023.findings-emnlp.123",
      // "2019.naacl-main.5". Shape: YYYY.<venue>.<number>.
      regex: "\\b(?:19|20)\\d{2}\\.[a-z][a-z-]*\\.\\d+\\b",
      flags: "g",
      tooltip: "ACL Anthology paper",
      falsifiers: [
        { parent: { tag: "CODE" } },
        { parent: { tag: "PRE" } },
      ],
    },
    {
      id: "citation.authoryear",
      label: "Author–year citation",
      category: "citation",
      priority: -1,
      // "Smith et al. (2020)", "(Smith et al., 2020)", "Smith and
      // Jones 2019". Inherently lower precision than identifier
      // patterns — it sits at negative priority (loses every
      // overlap) and only fires when an explicit citation cue is
      // present (delimiter, connector, or parenthesised year). See
      // the building blocks above for the full rationale.
      regex: AUTHOR_YEAR_REGEX,
      flags: "g",
      tooltip: "Author–year citation",
      falsifiers: [
        { parent: { tag: "CODE" } },
        { parent: { tag: "PRE" } },
        { parent: { tag: "H1" } },
        { parent: { tag: "H2" } },
        { parent: { tag: "H3" } },
      ],
    },
    {
      id: "doi.url",
      label: "doi.org URL",
      category: "citation",
      regex: "doi\\.org/(10\\.\\d{4,9}/[^\\s\"'<>]+)",
      flags: "gi",
      tooltip: "DOI link",
    },
    {
      id: "pmid",
      label: "PubMed ID",
      category: "citation",
      // Case-sensitive: PMID is an acronym, never written lowercase.
      regex: "(?:PMID:?\\s*|pubmed\\.ncbi\\.nlm\\.nih\\.gov/)(\\d{6,9})(?!\\d)",
      flags: "g",
      tooltip: "PubMed reference",
    },
    {
      id: "pmcid",
      label: "PMC ID",
      category: "citation",
      regex: "(?:\\b|(?:pmc\\.ncbi\\.nlm\\.nih\\.gov/articles/))(PMC\\d{4,8})(?!\\d)",
      flags: "g",
      tooltip: "PubMed Central",
    },
    {
      id: "github",
      label: "GitHub repo",
      category: "citation",
      regex: "(https?://github\\.com/[A-Za-z0-9][A-Za-z0-9._-]+/[A-Za-z0-9._-]+?)(?:\\.git)?(?=\\s|[#/?]|$)",
      flags: "gi",
      tooltip: "GitHub repository",
    },
    {
      id: "biorxiv",
      label: "bioRxiv",
      category: "citation",
      regex: "(?:(?:www\\.)?biorxiv\\.org/content/)(10\\.\\d{4,9}/[-._;()/:A-Z0-9]+)",
      flags: "gi",
      tooltip: "bioRxiv preprint",
    },
    {
      id: "medrxiv",
      label: "medRxiv",
      category: "citation",
      regex: "(?:(?:www\\.)?medrxiv\\.org/content/)(10\\.\\d{4,9}/[-._;()/:A-Z0-9]+)",
      flags: "gi",
      tooltip: "medRxiv preprint",
    },
  ],
};
