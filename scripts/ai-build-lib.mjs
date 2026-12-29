// Decisions and formatting for the AI builder. No network access, so it can be tested.
import { clean } from "./ai-review-lib.mjs";
import { CODEX, MAX_ROUNDS } from "./fix-loop-lib.mjs";
import { testOf } from "./manual-test-lib.mjs";

/** Labels that start a build with Claude. */
export const BUILD_LABELS = ["build", "build:claude"];

/** Files the builder may never change, whatever the issue says. */
const PROTECTED =
  /^(\.github|\.claude)\/|^\.mcp\.json$|(^|\/)(AGENTS|CLAUDE)(\.local)?\.md$/i;

/** Files that decide which packages are installed. */
const PACKAGES = /(^|\/)(package(-lock)?\.json|\.npmrc)$/i;

/** How many fixes the owner may ask for on one pull request. The loop has its own limit. */
export const MAX_FIXES = 2;

/** Marks the bot's comment after each fix the owner asked for, to count them. */
const FIXED_MARK = "<!-- pipeline:fixed -->";
const AUTO_FIXED_MARK = "<!-- pipeline:fixed-automatically -->";

const OUTCOMES = ["built", "question", "proposal"];
const TEXT_FIELDS = ["title", "message", "manual_test", "risks"];

export const branchFor = (issue) => `claude/issue-${issue}`;

/** The issue a pipeline branch belongs to, or undefined for any other branch. */
export const issueFor = (branch) =>
  Number(/^claude\/issue-(\d+)$/.exec(branch)?.[1]) || undefined;

/** What follows "/fix" in a comment, or undefined if the comment is not a request. */
export function fixRequest(body) {
  const match = /^\/fix(?:\s+([\s\S]*))?$/.exec(body.trim());
  return match ? (match[1] ?? "") : undefined;
}

/** Whether to build now, and if not, why. */
export function decideBuild({ ready, ownIssue, issueOpen, openPullRequest }) {
  if (!ready) return { build: false, reason: "the builder is not set up yet" };
  // Someone else's text could hide instructions from the owner.
  if (!ownIssue) {
    return { build: false, reason: "the owner did not write the issue" };
  }
  if (!issueOpen) return { build: false, reason: "the issue is closed" };
  if (openPullRequest) {
    return {
      build: false,
      reason: `pull request ${openPullRequest} already covers this issue`,
    };
  }
  return { build: true, reason: "ready" };
}

/**
 * What a fix should deal with: review threads that are neither resolved nor
 * outdated, with the owner's and Codex's comments, and this repository's own AI
 * review, AI test, and manual test of the current commit, if they found problems.
 */
export function openFindings({ threads, comments, head, owner }) {
  const fromThreads = threads
    .filter(({ isResolved, isOutdated }) => !isResolved && !isOutdated)
    .flatMap(({ path, line, comments: { nodes } }) =>
      nodes
        // GitHub leaves "[bot]" off here, unlike in the rest of its answers.
        .map(({ author, body }) => ({
          author:
            author?.__typename === "Bot"
              ? `${author.login}[bot]`
              : author?.login,
          path,
          line,
          body,
        }))
        .filter(({ author }) => [owner, CODEX].includes(author)),
    );
  const fromReviews = comments
    .filter(
      ({ author, body }) =>
        author === "github-actions[bot]" &&
        body.startsWith(`<!-- ai-review commit=${head} -->`) &&
        /^### AI review by .*: changes needed$/m.test(body),
    )
    .map(({ author, body }) => ({ author, path: "AI review", body }));
  const aiTest = comments.findLast(
    ({ author, body }) =>
      author === "github-actions[bot]" &&
      body.startsWith(`<!-- ai-test commit=${head} -->`),
  );
  const fromAiTest = /^### AI test by .*: failed$/m.test(aiTest?.body ?? "")
    ? [{ ...aiTest, path: "AI test" }]
    : [];
  const { answer } = testOf({ comments, head, owner });
  const fromTest =
    answer?.outcome === "fail"
      ? [{ author: owner, path: "Manual test", body: answer.body }]
      : [];
  return [...fromThreads, ...fromReviews, ...fromAiTest, ...fromTest];
}

export const countFixes = (comments, bot) =>
  comments.filter(
    ({ author, body }) => author === bot && body.includes(FIXED_MARK),
  ).length;

/** Whether to fix a pull request now, and if not, what to tell the owner. */
export function decideFix({
  pull,
  repo,
  bot,
  files,
  fixes,
  rounds,
  automatic,
  request,
  findings,
}) {
  const refuse = (reason) => ({ build: false, reason });
  if (pull.state !== "open") return refuse("This pull request is closed.");
  if (
    pull.user.login !== bot ||
    pull.head.repo?.full_name !== repo ||
    !issueFor(pull.head.ref)
  ) {
    return refuse("Claude can only fix pull requests the pipeline opened.");
  }
  // Installing them would run their code next to Claude's token.
  if (files.some((file) => PACKAGES.test(file))) {
    return refuse(
      "This pull request changes which packages are installed, so Claude cannot fix it here.",
    );
  }
  // The comment asking for this round is already counted.
  if (automatic && rounds > MAX_ROUNDS) {
    return refuse(`The pipeline stops after ${MAX_ROUNDS} automatic fixes.`);
  }
  if (!automatic && fixes >= MAX_FIXES) {
    return refuse(
      `Claude has already fixed this pull request ${MAX_FIXES} times at your request. Merge it, change it by hand, or close it and make the issue clearer before building again.`,
    );
  }
  if (!request && findings.length === 0) {
    return refuse(
      "There are no open review comments, so say what to change after `/fix`.",
    );
  }
  return { build: true, reason: "ready" };
}

/** What the builder reads: the issue as it was when labelled, and the owner's comments. */
export function formatTask({ issue, comments, owner, bot }) {
  const trusted = comments.filter(({ author }) =>
    [owner, bot].includes(author),
  );
  return [
    `# Issue ${issue.number}: ${issue.title}`,
    `Labels: ${issue.labels.join(", ") || "none"}`,
    issue.body ?? "",
    ...trusted.map(
      ({ author, body }) =>
        `## Comment by ${author === owner ? "the owner" : "the pipeline"}\n\n${body}`,
    ),
  ].join("\n\n");
}

/** What Claude reads for a fix: the request, the open review comments, and the issue. */
export function formatFixTask({
  pull,
  base,
  request,
  automatic,
  findings,
  ...task
}) {
  return [
    `# Fix pull request ${pull.number}: ${pull.title}`,
    `The files already have this pull request's changes. \`git diff ${base}\` shows them.`,
    `## What the ${automatic ? "pipeline" : "owner"} asks for now`,
    request || "Fix the review comments below.",
    "## Open review comments",
    findings
      .map(
        ({ author, path, line, body }) =>
          `### ${path}${line ? `, line ${line}` : ""} (${author})\n\n${body}`,
      )
      .join("\n\n") || "None.",
    "# The issue, and earlier comments",
    formatTask(task),
  ].join("\n\n");
}

/** Checks the builder's answer. Throws if it is not in the agreed format. */
export function parseResult(text) {
  const result = JSON.parse(text);
  const valid =
    OUTCOMES.includes(result?.outcome) &&
    TEXT_FIELDS.every((field) => typeof result[field] === "string") &&
    Array.isArray(result.checked) &&
    result.checked.every((item) => typeof item === "string") &&
    result.message.trim() !== "" &&
    (result.outcome !== "built" || result.title.trim() !== "");
  if (!valid)
    throw new Error("The builder's answer is not in the agreed format.");
  return result;
}

export function protectedFiles(files) {
  return files.filter((file) => PROTECTED.test(file));
}

export function formatPullRequest({ result, issue }) {
  const checked = result.checked.map((item) => `- ${clean(item)}`);
  return {
    title: clean(result.title).replace(/\s+/g, " ").slice(0, 100),
    body: [
      `Closes #${issue}`,
      "## What changes",
      clean(result.message),
      '## How each "Done when" item was checked',
      checked.join("\n") || "Not reported.",
      "## Manual test",
      clean(result.manual_test) || "Not needed",
      "## Risks and how to undo it",
      clean(result.risks) || "Not reported.",
      "<sub>Built by Claude Code. It needs the owner's approval before it can merge.</sub>",
    ]
      .join("\n\n")
      .slice(0, 60_000),
  };
}

/** The bot's comment on a pull request after a fix, or when there was none. */
export function formatFixComment({
  result,
  outcome,
  message,
  automatic,
  runUrl,
}) {
  if (outcome === "built") {
    return [
      automatic ? AUTO_FIXED_MARK : FIXED_MARK,
      "### Claude updated this pull request",
      clean(result.message),
      "**How it was checked**",
      result.checked.map((item) => `- ${clean(item)}`).join("\n") ||
        "Not reported.",
      "**Manual test**",
      clean(result.manual_test) || "Not needed",
      `<sub>[Run details](${runUrl})</sub>`,
    ]
      .join("\n\n")
      .slice(0, 60_000);
  }
  const heading = {
    question: "Claude has a question before fixing this",
    proposal: "Claude proposes a design before fixing this",
    refused: "Claude did not start",
    failed: "The fix did not finish",
  }[outcome];
  const next = {
    question: "Comment `/fix` followed by your answer.",
    proposal: "Comment `/fix` followed by your decision.",
    failed: "To try again, comment `/fix` followed by what to change.",
  }[outcome];
  return [
    `### ${heading}`,
    // The refusals are the pipeline's own text, and name the command to use.
    outcome === "refused" ? message : clean(message),
    next && `**Next:** ${next}`,
    `<sub>[Run details](${runUrl})</sub>`,
  ]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 60_000);
}

export function formatIssueComment({ outcome, message, runUrl }) {
  const heading = {
    question: "Claude has a question before building this",
    proposal: "Claude proposes a design before building this",
    failed: "The build did not finish",
  }[outcome];
  const next = {
    question: "Answer in a comment, then add the build label again.",
    proposal:
      "To go ahead, say so in a comment, then add the build label again. To change it, say what should be different.",
    failed: "To try again, add the build label again.",
  }[outcome];
  return `### ${heading}\n\n${clean(message)}\n\n**Next:** ${next}\n\n<sub>[Run details](${runUrl})</sub>`.slice(
    0,
    60_000,
  );
}
