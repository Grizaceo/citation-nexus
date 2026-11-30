// Citation Nexus — Citation Pattern Set
// Detects academic citations: arXiv, DOI, PubMed, GitHub, PMC, bioRxiv, medRxiv.

import type { PatternSet } from "../core";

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
      regex: "\\b\\d{4}\\.\\d{4,5}(?:v\\d+)?\\b",
      flags: "g",
      tooltip: "arXiv preprint (bare ID)",
      falsifiers: [
        { parent: { tag: "CODE" } },
        { parent: { tag: "PRE" } },
        // Version-ish contexts: "version 2024.1130", "release
        // 2024.1234" are CalVer/build numbers, not papers.
        { before: /(?:version|ver|release|build|revision|rev)\s*$/i },
      ],
    },
    {
      id: "arxiv.oldstyle",
      label: "arXiv ID (old style)",
      category: "citation",
      // Pre-2007 arXiv identifiers: "hep-th/9901001",
      // "math.GT/0309136", "cond-mat/0501001". Archive prefix is
      // lowercase/dotted, ID is exactly 7 digits (YYMMNNN).
      regex: "\\b[a-zA-Z][a-zA-Z.-]{1,20}/\\d{7}\\b",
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
      // patterns — it fires on any Capitalized Name adjacent to a
      // year — so it sits at negative priority (loses every
      // overlap) and carries aggressive exclusions for the words
      // that most often precede a year without being authors:
      // months, structural nouns, and common sentence openers.
      regex:
        "\\b(?!January|February|March|April|May|June|July|August|September|October|November|December|Fig(?:ure)?|Table|Eq(?:uation)?|Section|Chapter|Algorithm|Appendix|The|This|These|Those|It|Its|We|Our|Their|They|He|She|In|On|For|As|At|By|To|From|With|Without|After|Before|During|Since|Until|Between|Among|Within|Across|Per|Via|vs|etc|e\\.g|i\\.e|No|Vol|Issue|Part|Step|Phase|Stage|Round|Version|Release|Copyright|All|Rights|Reserved)\\b[A-Z](?=[a-zA-Z'’.\\-]*[a-z])[a-zA-Z'’.\\-]{1,25}(?:\\s+(?:et\\s+al\\.?|and\\s+[A-Z](?=[a-zA-Z'’.\\-]*[a-z])[a-zA-Z'’.\\-]{1,25}|&\\s*[A-Z](?=[a-zA-Z'’.\\-]*[a-z])[a-zA-Z'’.\\-]{1,25})){0,2}\\s*(?:\\(\\s*|\\[\\s*|,\\s*|\\s+)(?:19|20)\\d{2}[a-z]?\\s*\\)?",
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
