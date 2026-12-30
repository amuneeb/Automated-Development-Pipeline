import { describe, expect, it } from "vitest";
import {
  decide,
  formatComment,
  isInstructions,
  parseReview,
  passes,
  reviewedCommits,
  reviewerFor,
} from "./ai-review-lib.mjs";

const head = "a".repeat(40);
const other = (digit) => String(digit).repeat(40);
const finding = {
  severity: "major",
  file: "src/a.ts",
  line: 3,
  problem: "Wrong total",
  fix: "Add tax",
};
const ready = { ready: true, draft: false, head, reviewed: [], manual: false };

describe("decide", () => {
  it("reviews a new commit", () => {
    expect(decide(ready).action).toBe("review");
  });
  it("skips without a reviewer, for drafts, and for reviewed commits", () => {
    expect(decide({ ...ready, ready: false }).action).toBe("skip");
    expect(decide({ ...ready, draft: true }).action).toBe("skip");
    expect(decide({ ...ready, reviewed: [head] }).action).toBe("skip");
  });
  it("reviews every fix that is allowed, then hands over to the owner", () => {
    // The first version, three automatic fixes, and two the owner asked for.
    const earlier = [1, 2, 3, 4, 5].map(other);
    expect(decide({ ...ready, reviewed: earlier }).action).toBe("review");
    const reviewed = [...earlier, other(6)];
    expect(decide({ ...ready, reviewed }).action).toBe("limit");
    expect(decide({ ...ready, reviewed, manual: true }).action).toBe("review");
  });
});

describe("reviewerFor", () => {
  it("never picks the AI that wrote the pull request", () => {
    const pull = { branch: "claude/issue-1", labels: ["author:claude"] };
    expect(reviewerFor(pull)).toBe("Codex");
    expect(reviewerFor({ branch: "codex/add-x", labels: [] })).toBe("Claude");
    expect(reviewerFor({ branch: "x", labels: ["author:codex"] })).toBe(
      "Claude",
    );
    expect(reviewerFor({ branch: "pipeline/codex/", labels: [] })).toBe(
      "Codex",
    );
  });
});

describe("isInstructions", () => {
  it("finds files Claude Code would obey, at any depth", () => {
    for (const path of [
      "CLAUDE.md",
      "src/claude.local.md",
      ".mcp.json",
      "a/.claude/settings.json",
    ]) {
      expect(isInstructions(path)).toBe(true);
    }
    for (const path of ["src/CLAUDE.md.ts", "AGENTS.md", "src/claude.ts"]) {
      expect(isInstructions(path)).toBe(false);
    }
  });
});

describe("reviewedCommits", () => {
  it("counts only comments this workflow posted", () => {
    const body = formatComment({
      review: { summary: "Fine", requirements: [], findings: [] },
      reviewer: "Codex",
      head,
      number: 1,
    });
    expect(
      reviewedCommits([
        { author: "github-actions[bot]", body },
        { author: "someone", body },
        { author: "github-actions[bot]", body: "Unrelated" },
      ]),
    ).toEqual([head]);
  });
});

const met = { id: "R1", status: "met", evidence: "src/a.ts" };

describe("parseReview", () => {
  it("rejects anything outside the agreed format", () => {
    expect(() => parseReview("")).toThrow();
    expect(() => parseReview("Looks good!")).toThrow();
    expect(() =>
      parseReview(
        JSON.stringify({
          summary: "x",
          findings: [{ ...finding, severity: "huge" }],
        }),
      ),
    ).toThrow();
  });
  it("accepts a valid review", () => {
    const review = {
      summary: "One bug",
      requirements: [met],
      findings: [finding],
    };
    expect(parseReview(JSON.stringify(review))).toEqual(review);
  });
});

describe("passes", () => {
  it("fails only on critical and major findings", () => {
    const withSeverity = (severity) => ({
      summary: "",
      requirements: [],
      findings: [{ ...finding, severity }],
    });
    expect(passes({ summary: "", requirements: [met], findings: [] })).toBe(
      true,
    );
    expect(passes(withSeverity("minor"))).toBe(true);
    expect(passes(withSeverity("major"))).toBe(false);
    expect(passes(withSeverity("critical"))).toBe(false);
  });
});

describe("formatComment", () => {
  it("puts the worst finding first and defuses mentions, HTML, and images", () => {
    const comment = formatComment({
      review: {
        summary: "Hi @someone <b>x</b> ![i](https://example.com/i.png)",
        requirements: [],
        findings: [finding, { ...finding, severity: "critical", line: 0 }],
      },
      reviewer: "Codex",
      head,
      number: 2,
    });
    expect(comment).toContain("changes needed");
    expect(comment.indexOf("**Critical**")).toBeLessThan(
      comment.indexOf("**Major**"),
    );
    expect(comment).toContain("`src/a.ts:3`");
    expect(comment).not.toContain("@someone");
    expect(comment).not.toContain("<b>");
    expect(comment).not.toContain("![");
  });
});

describe("requirements", () => {
  const review = {
    summary: "Not finished",
    requirements: [
      met,
      { id: "R2", status: "not_met", evidence: "Nothing\ndoes <b>this</b>" },
    ],
    findings: [],
  };

  it("fails the review when one is not met, even without a finding", () => {
    expect(passes(review)).toBe(false);
    const [first] = review.requirements;
    const unclear = { ...first, id: "R2", status: "unclear" };
    expect(passes({ ...review, requirements: [first, unclear] })).toBe(true);
  });

  it("refuses an unknown result", () => {
    const wrong = [{ ...met, status: "toString" }];
    expect(() =>
      parseReview(JSON.stringify({ ...review, requirements: wrong })),
    ).toThrow();
    expect(() =>
      parseReview(JSON.stringify({ summary: "", findings: [] })),
    ).toThrow();
  });

  it("shows each result", () => {
    const comment = formatComment({
      ...{ review, reviewer: "Codex", head: "a".repeat(40), number: 1 },
    });
    expect(comment).toContain("changes needed");
    expect(comment).toContain("**Requirements: 1 of 2 met**");
    expect(comment).toContain("- **R1: Met.** src/a.ts");
    expect(comment).toContain("- **R2: Not met.** Nothing does &lt;b>this");
  });
});
