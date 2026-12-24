// Decisions and formatting for the AI review. No network access, so it can be tested.

/** The first review plus two rounds of fixes; after that the owner decides. */
export const MAX_REVIEWS = 3;

const BLOCKING = new Set(["critical", "major"]);
const SEVERITIES = ["critical", "major", "minor"];
const MARKER = /^<!-- ai-review commit=([0-9a-f]{40}) -->/;

/** Commits already reviewed, from the comments this workflow posted. */
export function reviewedCommits(comments) {
  return comments
    .filter((comment) => comment.author === "github-actions[bot]")
    .map((comment) => MARKER.exec(comment.body)?.[1])
    .filter(Boolean);
}

/** The AI that did not write the pull request. Codex names its branches codex/. */
export function reviewerFor({ branch, labels }) {
  const byCodex =
    labels.includes("author:codex") || branch.startsWith("codex/");
  return byCodex ? "Claude" : "Codex";
}

/** Whether to review now. A run the owner starts by hand always reviews. */
export function decide({ ready, draft, head, reviewed, manual }) {
  if (!ready) return { action: "skip", reason: "the reviewer is not set up" };
  if (!manual) {
    if (draft) return { action: "skip", reason: "the pull request is a draft" };
    if (reviewed.includes(head)) {
      return { action: "skip", reason: "this commit was already reviewed" };
    }
    if (reviewed.length >= MAX_REVIEWS) {
      return { action: "limit", reason: `${MAX_REVIEWS} reviews are done` };
    }
  }
  return { action: "review", reason: `review ${reviewed.length + 1}` };
}

/** Files that Claude Code would follow as instructions if it met them. */
export function isInstructions(path) {
  return /(^|\/)(CLAUDE(\.local)?\.md|\.mcp\.json|\.claude\/.*)$/i.test(path);
}

/** Checks the reviewer's answer. Throws if it is not in the agreed format. */
export function parseReview(text) {
  const review = JSON.parse(text);
  const valid =
    typeof review?.summary === "string" &&
    Array.isArray(review.findings) &&
    review.findings.every(
      (finding) =>
        SEVERITIES.includes(finding.severity) &&
        Number.isInteger(finding.line) &&
        [finding.file, finding.problem, finding.fix].every(
          (value) => typeof value === "string",
        ),
    );
  if (!valid) throw new Error("The review is not in the agreed format.");
  return review;
}

export function passes(review) {
  return !review.findings.some((finding) => BLOCKING.has(finding.severity));
}

/** Makes AI-written text safe to post: no mentions, HTML, or remote images. */
export function clean(text) {
  return text
    .replaceAll("@", "@\u200b")
    .replaceAll("<", "&lt;")
    .replaceAll("![", "!\\[")
    .trim();
}

export function formatComment({ review, reviewer, head, number }) {
  const findings = [...review.findings].sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
  );
  const lines = [
    `<!-- ai-review commit=${head} -->`,
    `### AI review by ${reviewer}: ${passes(review) ? "passed" : "changes needed"}`,
    "",
    clean(review.summary),
    "",
  ];
  for (const { severity, file, line, problem, fix } of findings) {
    const place = `${file.replace(/[`\s]+/g, " ").trim()}${line > 0 ? `:${line}` : ""}`;
    lines.push(
      `- **${severity[0].toUpperCase()}${severity.slice(1)}**, \`${place}\`: ${clean(problem)}`,
      `  **Fix:** ${clean(fix)}`,
    );
  }
  if (findings.length > 0) lines.push("");
  lines.push(
    `<sub>Review ${number} of commit ${head.slice(0, 7)}. AI reviews can be wrong; the owner decides.</sub>`,
  );
  return lines.join("\n").slice(0, 60_000);
}
