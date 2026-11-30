import { describe, it, expect } from "vitest";
import { citationsSet } from "../sets/citations";
import { PatternRegistry, applyPatterns } from "../registry";

function reg(): PatternRegistry {
  const r = new PatternRegistry();
  r.register(citationsSet);
  return r;
}

function findingsIn(text: string): string[] {
  document.body.innerHTML = `<div id="t">${text.replace(/\n/g, "<br>")}</div>`;
  const root = document.getElementById("t")!;
  const findings = applyPatterns(root, reg());
  return findings.map((f) => f.text);
}

describe("citationsSet — arXiv", () => {
  it("detects arXiv prefix and id", () => {
    const got = findingsIn("We use arXiv:2401.01234 in our work.");
    expect(got.some((s) => s.includes("2401.01234"))).toBe(true);
  });

  it("detects arxiv.org/abs URL", () => {
    const got = findingsIn("See https://arxiv.org/abs/2310.06825 for details.");
    expect(got.some((s) => s.includes("2310.06825"))).toBe(true);
  });

  it("detects arxiv versioned id", () => {
    const got = findingsIn("Results from arXiv:2401.01234v2 confirm this.");
    expect(got.some((s) => s.includes("2401.01234v2"))).toBe(true);
  });
});

describe("citationsSet — bare arXiv ID", () => {
  it("detects a bare new-style arXiv id", () => {
    const got = findingsIn("Building on 1706.03762, we propose a variant.");
    expect(got).toContain("1706.03762");
  });

  it("detects a bare versioned arXiv id", () => {
    const got = findingsIn("The result in 2401.01234v3 still holds.");
    expect(got).toContain("2401.01234v3");
  });

  it("accepts the 4-digit (2007–2014) and 5-digit (2015+) eras", () => {
    for (const id of ["0704.0001", "1412.6980", "1501.00001", "2312.11805"]) {
      expect(findingsIn(`See ${id} for details.`)).toContain(id);
    }
  });

  it("rejects numbers that are not a valid YYMM.NNNN(N) identifier", () => {
    for (const text of [
      "The laptop costs 1299.9900 pesos.", // month 99
      "Buffer of 4096.1024 bytes.", // month 96
      "Measured 0612.1234 mm.", // before April 2007
      "Old 1412.69801 sequence.", // 5 digits before 2015
      "New 2101.1234 sequence.", // 4 digits after 2014
      "Paid $1706.0376 today.", // money
    ]) {
      expect(findingsIn(text).filter((s) => /\d{4}\.\d/.test(s))).toEqual([]);
    }
  });

  it("does not double-report inside arXiv: prefix", () => {
    const got = findingsIn("We cite arXiv:1706.03762 here.");
    expect(got.filter((s) => s.includes("1706.03762"))).toHaveLength(1);
  });

  it("does not double-report inside arxiv.org URLs", () => {
    const got = findingsIn("See https://arxiv.org/abs/1706.03762 for details.");
    expect(got.filter((s) => s.includes("1706.03762"))).toHaveLength(1);
  });

  it("ignores version-string contexts", () => {
    const got = findingsIn("Built with version 2024.1130 of the toolchain.");
    expect(got).not.toContain("2024.1130");
  });
});

describe("citationsSet — old-style arXiv", () => {
  it("detects hep-th style id", () => {
    const got = findingsIn("The classic result hep-th/9901001 is still cited.");
    expect(got).toContain("hep-th/9901001");
  });

  it("detects dotted archive prefix", () => {
    const got = findingsIn("See math.GT/0309136 for the proof.");
    expect(got).toContain("math.GT/0309136");
  });

  it("detects a sub-archive prefix", () => {
    const got = findingsIn("See cond-mat.stat-mech/0501001 for the proof.");
    expect(got).toContain("cond-mat.stat-mech/0501001");
  });

  it("does not treat any word/1234567 as an arXiv id", () => {
    // The old shape matched any word followed by a slash and seven
    // digits, so these all became arXiv findings with an
    // arxiv.org/pdf link.
    for (const text of [
      "See example.com/1234567 for details",
      "Open docs/1234567 in the repo",
      "The path src/main/1234567 was removed",
      "USD/1234567 exchange rate",
      "See notes/1234567 for details",
    ]) {
      const got = findingsIn(text);
      expect(got.filter((s) => s.includes("/1234567"))).toEqual([]);
    }
  });
});

describe("citationsSet — ACL Anthology", () => {
  it("detects acl-main id", () => {
    const got = findingsIn("As shown in 2020.acl-main.1, attention helps.");
    expect(got).toContain("2020.acl-main.1");
  });

  it("detects findings-venue id", () => {
    const got = findingsIn("Reported in 2023.findings-emnlp.123 recently.");
    expect(got).toContain("2023.findings-emnlp.123");
  });
});

describe("citationsSet — author-year", () => {
  it("detects 'et al.' parenthesized", () => {
    const got = findingsIn("Transformers were introduced (Vaswani et al., 2017).");
    expect(got.some((s) => s.includes("2017"))).toBe(true);
  });

  it("detects 'et al.' bare year", () => {
    const got = findingsIn("Vaswani et al. 2017 showed attention suffices.");
    expect(got.some((s) => s.includes("2017"))).toBe(true);
  });

  it("detects 'and' two-author form", () => {
    const got = findingsIn("Smith and Jones (2019) extended the method.");
    expect(got.some((s) => s.includes("2019"))).toBe(true);
  });

  it("does not fire on months", () => {
    const got = findingsIn("The results appeared in March 2020 and April 2021.");
    expect(got).not.toContain("March 2020");
    expect(got).not.toContain("April 2021");
  });

  it("does not fire on bare 'In 2020'", () => {
    const got = findingsIn("In 2020 the field shifted toward transformers.");
    expect(got).not.toContain("In 2020");
  });

  it("does not fire on a product name followed by a year", () => {
    // A bare "Capitalised Word YYYY" is not a citation — the old
    // shape matched every one of these.
    for (const text of [
      "Build 2024 shipped",
      "Windows 2020 was a release",
      "React 2020 conference",
      "Github 2020 changed everything",
      "Python 1999 release",
    ]) {
      const got = findingsIn(text);
      expect(got.filter((s) => /\d{4}/.test(s))).toEqual([]);
    }
  });

  it("does not include a trailing parenthesis in the finding", () => {
    const got = findingsIn("As shown by (Smith et al., 2020) the result holds.");
    const finding = got.find((s) => s.includes("2020"));
    expect(finding).toBeDefined();
    expect(finding).not.toMatch(/\)$/);
  });

  it("scans a long adversarial text node in linear time", () => {
    // The old regex had nested unbounded quantifiers: a 120 000-char
    // node took 27.5 s and froze the tab. This guards the regression.
    const hostile = "A-".repeat(60000);
    const t0 = performance.now();
    findingsIn(hostile);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1000);
  });

  // The "A-" input above never reaches the connector chain or the
  // separator before the year. These do: with unbounded `(?:and X)*`
  // and `[\s,]*\(?\s*`, each start position walked to the end of
  // the run (quadratic — 200 KB froze the tab for ~18 s). The regex is
  // run directly so the timing measures the pattern, not the DOM.
  it.each([
    ["an 'and' connector chain", "Smith" + " and Jones".repeat(20000)],
    ["an '&' connector chain", "Smith" + " & Jones".repeat(20000)],
    ["a ', and' connector chain", "Smith" + ", and Jo".repeat(20000)],
    ["a delimited name followed by a long blank run", "(Smith" + " ".repeat(200000)],
  ])("matches %s in linear time", (_name, hostile) => {
    const p = citationsSet.patterns.find((x) => x.id === "citation.authoryear")!;
    const re = new RegExp(p.regex as string, p.flags);
    const t0 = performance.now();
    for (const _ of hostile.matchAll(re)) {
      /* drain */
    }
    expect(performance.now() - t0).toBeLessThan(250);
  });

  it("still matches multi-author citations within the connector bound", () => {
    for (const [text, expected] of [
      ["see Smith and Jones (2019) for", "Smith and Jones (2019"],
      ["by Smith, Jones and Lee 2020.", "Jones and Lee 2020"],
      ["(Smith & Jones, 2021)", "Smith & Jones, 2021"],
      ["Ng and Lee and Kim et al. 2018 show", "Ng and Lee and Kim et al. 2018"],
    ] as const) {
      const got = findingsIn(text);
      expect(got).toContain(expected);
    }
  });
});

describe("citationsSet — DOI", () => {
  it("detects bare DOI", () => {
    const got = findingsIn("DOI: 10.1038/nature12373 was a breakthrough.");
    expect(got.some((s) => s.includes("10.1038/"))).toBe(true);
  });

  it("detects doi.org URL", () => {
    const got = findingsIn("Available at https://doi.org/10.1109/CVPR.2018.00145");
    expect(got.some((s) => s.includes("10.1109/"))).toBe(true);
  });
});

describe("citationsSet — PubMed", () => {
  it("detects PMID prefix", () => {
    const got = findingsIn("The study (PMID: 35678901) shows a link.");
    expect(got).toContain("35678901");
  });

  it("detects pubmed URL", () => {
    const got = findingsIn("See https://pubmed.ncbi.nlm.nih.gov/33445566 for evidence.");
    expect(got).toContain("33445566");
  });
});

describe("citationsSet — PMC", () => {
  it("detects PMC id", () => {
    const got = findingsIn("Full text at PMC7654321 is open access.");
    expect(got).toContain("PMC7654321");
  });
});

describe("citationsSet — GitHub", () => {
  it("detects github URL", () => {
    const got = findingsIn("Code at https://github.com/octocat/Hello-World");
    expect(got.some((s) => s.includes("github.com/octocat/Hello-World"))).toBe(true);
  });

  it("strips .git suffix", () => {
    const got = findingsIn("Clone https://github.com/owner/repo.git to inspect.");
    expect(got.some((s) => s.includes("github.com/owner/repo"))).toBe(true);
  });
});
