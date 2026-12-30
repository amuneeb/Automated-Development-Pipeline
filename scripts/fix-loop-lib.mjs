// Decisions and wording for the automatic fix loop. No network access, so it can be tested.
import { clean } from "./ai-review-lib.mjs";
import { MAX_ROUNDS } from "./limits.mjs";
import { linkedIssue } from "./project-lib.mjs";

export const CODEX = "chatgpt-codex-connector[bot]";

/** On the bot's own "/fix" comments. One commit gets at most one of these. */
const ROUND = /^\/fix\s+<!-- pipeline:auto-fix commit=([0-9a-f]{40}) -->/;
const STOPPED = /^<!-- pipeline:auto-fix-stopped commit=([0-9a-f]{40}) -->/;

/** Whether a comment is the loop asking for a fix. Only the bot can ask. */
export const isAutomatic = ({ author, body }, bot) =>
  author === bot && ROUND.test(body);

/** Commits the loop already asked to fix, or gave up on. */
const handled = (comments, bot, pattern) =>
  comments
    .filter(({ author }) => author === bot)
    .map(({ body }) => pattern.exec(body)?.[1])
    .filter(Boolean);

export const countRounds = (comments, bot) =>
  handled(comments, bot, ROUND).length;

/** The comment where Codex's GitHub connection keeps the state of its reviews. */
const codexComment = (comments) =>
  comments.findLast(
    ({ author, body }) =>
      author === CODEX && body.includes("<!-- codex-review-state:v1 "),
  )?.body;

/**
 * Whether Codex has finished every review of this commit that it was asked for.
 */
export function codexIsDone(comments, head) {
  const body = codexComment(comments);
  let state;
  try {
    state = JSON.parse(/<!-- codex-review-state:v1 (\{.*\}) -->/.exec(body)[1]);
  } catch {
    return false;
  }
  const done = (review) =>
    review?.commit_sha === head && review.status === "completed";
  const { code_review: code, security_review: security } = state;
  // A project may not use security reviews. Then Codex names no commit for one.
  return done(code) && (!security?.commit_sha || done(security));
}

/** This repository's own AI review of the commit, in projects that use one. */
export const ownReview = (comments, head) =>
  comments.findLast(
    ({ author, body }) =>
      author === "github-actions[bot]" &&
      body.startsWith(`<!-- ai-review commit=${head} -->`),
  )?.body;

/** What is wrong according to the checks, this repository's own review, and the AI test. */
export function ownProblems({ checks, review, aiTest }) {
  const steps = checks.failedSteps.map((step) => `"${clean(step)}"`);
  return [
    !checks.passed &&
      `The automatic checks failed${steps.length > 0 ? ` at ${steps.join(", ")}` : ""}.`,
    /^### AI review by .*: changes needed$/m.test(review ?? "") &&
      "The AI review found problems.",
    aiTest?.state === "failure" && "The AI test failed.",
  ].filter(Boolean);
}

/** Codex marks its findings P0 (worst) to P3. An unmarked one counts as serious. */
const isMinor = (body) => /!\[P3 Badge\]/.test(body);

/**
 * What Codex's GitHub reviews found in this commit, in words, or undefined if nothing
 * needs a fix. Findings about earlier commits that are still open were left on purpose,
 * so they are for the owner. Otherwise the loop would never end.
 */
export function codexProblem(threads, head) {
  const fresh = threads.filter(
    ({ isResolved, isOutdated, comments: { nodes } }) =>
      !isResolved &&
      !isOutdated &&
      `${nodes[0]?.author?.login}[bot]` === CODEX &&
      nodes[0].author.__typename === "Bot" &&
      nodes[0].originalCommit?.oid === head,
  );
  return fresh.some(({ comments: { nodes } }) => !isMinor(nodes[0].body))
    ? `Codex found ${fresh.length} ${fresh.length === 1 ? "problem" : "problems"}.`
    : undefined;
}

/**
 * What to do about a pull request now: "wait" for results, ask for a "fix", "stop"
 * and hand over to the owner, or "nothing". It decides only once everything about
 * the current commit is in, so that one fix deals with all of it.
 */
export function decideLoop({
  pull,
  repo,
  bot,
  reviewer,
  comments,
  threads,
  checks,
  aiTest,
  usesAiTest,
}) {
  const nothing = (reason) => ({ action: "nothing", reason });
  const wait = (reason) => ({ action: "wait", reason });
  const head = pull.head.sha;
  if (
    pull.state !== "open" ||
    pull.user.login !== bot ||
    pull.head.repo?.full_name !== repo ||
    !linkedIssue(pull.body)
  ) {
    return nothing("Claude did not build it");
  }
  if (pull.draft) return nothing("it is a draft");
  if (pull.labels.some(({ name }) => name === "needs-owner")) {
    return nothing("it is waiting for the owner");
  }
  if (
    [ROUND, STOPPED].some((kind) => handled(comments, bot, kind).includes(head))
  ) {
    return nothing("this commit was already dealt with");
  }
  if (!checks) return wait("the checks are not done");
  const review = ownReview(comments, head);
  // The pipeline's own review only starts when the checks have passed. Codex's GitHub
  // reviews start anyway, and announce themselves in a comment within seconds.
  const noReviewComes = !checks.passed && !codexComment(comments);
  if (reviewer === "Claude") {
    if (checks.passed && !review) return wait("Claude's review is not done");
  } else if (!review && !noReviewComes && !codexIsDone(comments, head)) {
    return wait("Codex is not done");
  }
  // The AI test only starts when the checks have passed.
  if (checks.passed && usesAiTest && !aiTest) {
    return wait("the AI test is not done");
  }

  const reasons = ownProblems({ checks, review, aiTest });
  // Codex can also review where the project chose Claude. That is only for the owner.
  const found = reviewer !== "Claude" && codexProblem(threads, head);
  if (found) reasons.splice(checks.passed ? 0 : 1, 0, found);
  if (reasons.length === 0) return nothing("nothing needs a fix");

  const rounds = countRounds(comments, bot);
  if (rounds >= MAX_ROUNDS) {
    return { action: "stop", reason: `${MAX_ROUNDS} fixes are done`, reasons };
  }
  return {
    action: "fix",
    reason: "it has problems",
    reasons,
    round: rounds + 1,
  };
}

/** The bot's comment that starts a fix. ai-build reads it like the owner's "/fix". */
export const formatRound = ({ head, round, reasons }) =>
  [
    `/fix <!-- pipeline:auto-fix commit=${head} -->`,
    `**Automatic fix ${round} of ${MAX_ROUNDS}.** ${reasons.join(" ")}`,
    "Fix the cause of every problem listed on this pull request for the current commit. If the checks failed, run them all first to see why.",
    "<sub>To stop automatic fixes here, add the `needs-owner` label.</sub>",
  ].join("\n\n");

export const formatStop = ({ head, reasons, owner }) =>
  [
    `<!-- pipeline:auto-fix-stopped commit=${head} -->`,
    `### Automatic fixes stopped after ${MAX_ROUNDS}`,
    `@${owner} ${reasons.join(" ")}`,
    "**Next:** comment `/fix` and what to change, change it by hand, or close this and make the issue clearer before building again.",
  ].join("\n\n");
