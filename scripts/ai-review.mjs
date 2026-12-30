// Runs the AI review steps that talk to GitHub. Usage: node ai-review.mjs prepare|collect|report
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import {
  decide,
  formatComment,
  parseReview,
  passes,
  reviewedCommits,
} from "./ai-review-lib.mjs";
import { writeReviewInput } from "./review-input.mjs";
import { MAX_REVIEWS } from "./limits.mjs";
import { getSettings, trustedCommit } from "./project.mjs";
import {
  authorOf,
  isCovered,
  requestedIn,
  reviewerFor,
} from "./project-lib.mjs";

const { env } = process;
const repo = env.GH_REPO;

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}
const gh = (...args) => run("gh", args);
const pages = (path) =>
  JSON.parse(gh("api", "--paginate", "--slurp", path)).flat();

function output(values) {
  for (const [name, value] of Object.entries(values)) {
    appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

function setStatus(head, state, description) {
  gh(
    "api",
    `repos/${repo}/statuses/${head}`,
    ...["-f", "context=AI review"],
    ...["-f", `state=${state}`],
    ...["-f", `description=${description}`],
    ...["-f", `target_url=${env.RUN_URL}`],
  );
}

/** Finds the pull request and decides whether to review it. */
function prepare() {
  const manual = Boolean(env.PR_INPUT);
  if (manual && !/^\d+$/.test(env.PR_INPUT)) {
    throw new Error("Enter the pull request's number.");
  }
  const settings = getSettings(gh, repo);
  const open = pages(`repos/${repo}/pulls?state=open&per_page=100`).filter(
    (candidate) => isCovered(candidate, settings),
  );
  const pull = open.find((candidate) =>
    manual
      ? candidate.number === Number(env.PR_INPUT)
      : candidate.head.sha === env.HEAD_SHA,
  );
  if (!pull || pull.head.repo?.full_name !== repo) {
    console.log("No open pull request from this repository to review.");
    output({ action: "skip" });
    return;
  }

  const comments = pages(
    `repos/${repo}/issues/${pull.number}/comments?per_page=100`,
  ).map(({ user, body }) => ({ author: user?.login, body: body ?? "" }));
  const reviewed = reviewedCommits(comments);
  const author = authorOf({
    byBot: Boolean(env.APP_SLUG) && pull.user.login === `${env.APP_SLUG}[bot]`,
    commits: pages(
      `repos/${repo}/pulls/${pull.number}/commits?per_page=100`,
    ).map(({ commit }) => commit.message),
    branch: pull.head.ref,
    labels: pull.labels.map(({ name }) => name),
  });
  const { reviewer, sameAi } = reviewerFor({ author, settings });
  const { action, reason } = decide({
    ready: (reviewer === "Claude" ? env.HAS_CLAUDE : env.HAS_CODEX) === "true",
    draft: pull.draft,
    head: pull.head.sha,
    reviewed,
    manual,
  });
  console.log(
    `Pull request ${pull.number}: ${action} by ${reviewer} (${reason}).`,
  );
  output({
    action,
    reviewer,
    same_ai: sameAi,
    pr: pull.number,
    head: pull.head.sha,
    // Its rules count as approved, so nobody may be able to push to it unreviewed.
    base:
      action === "review"
        ? trustedCommit(gh, repo, pull.base.ref, settings)
        : pull.base.sha,
    number: reviewed.length + 1,
  });
}

/** Gathers what the reviewer reads. */
function collect() {
  const pull = JSON.parse(
    gh("pr", "view", env.PR, "--json", "title,body,closingIssuesReferences"),
  );
  const issues = requestedIn(pull).map((number) =>
    JSON.parse(gh("issue", "view", String(number), "--json", "title,body")),
  );
  writeReviewInput({
    ...{ pull, issues, base: env.BASE, head: env.HEAD },
    folder: ".",
    git: (...args) => run("git", args),
  });
  const prompts = new URL("../prompts/", import.meta.url);
  const schema = readFileSync(new URL("review.schema.json", prompts), "utf8");
  mkdirSync(".pipeline", { recursive: true });
  writeFileSync(
    ".pipeline/prompt.md",
    readFileSync(new URL("review.md", prompts)),
  );
  writeFileSync(".pipeline/result.schema.json", schema);
  output({ schema: JSON.stringify(JSON.parse(schema)) });
}

/** Posts the result, or says why there is none. */
function report() {
  const { PR: pr, HEAD: head } = env;
  if (env.ACTION === "limit") {
    gh("pr", "edit", pr, "--add-label", "needs-owner");
    setStatus(head, "failure", `${MAX_REVIEWS} reviews done; owner decides`);
    return;
  }
  let review;
  try {
    review = parseReview(env.REVIEW);
  } catch (error) {
    setStatus(head, "error", "The review did not finish; see the run");
    throw error;
  }
  const comment = formatComment({
    review,
    reviewer: env.REVIEWER,
    sameAi: env.SAME_AI === "true",
    head,
    number: Number(env.NUMBER),
  });
  writeFileSync("comment.md", comment);
  gh("pr", "comment", pr, "--body-file", "comment.md");
  const count = review.findings.length;
  const unmet = review.requirements.filter(
    ({ status }) => status === "not_met",
  ).length;
  setStatus(
    head,
    passes(review) ? "success" : "failure",
    count + unmet === 0
      ? "No problems found"
      : `${count} finding(s), ${unmet} unmet requirement(s); see the comment`,
  );
}

const steps = { prepare, collect, report };
steps[process.argv[2]]();
