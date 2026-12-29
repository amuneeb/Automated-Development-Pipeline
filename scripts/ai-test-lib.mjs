// Decisions and formatting for the AI test. No network access, so it can be tested.
import { MAX_FIXES } from "./ai-build-lib.mjs";
import { clean } from "./ai-review-lib.mjs";
import { MAX_ROUNDS } from "./fix-loop-lib.mjs";

/** The first test, and one after each fix; after that the owner decides. */
export const MAX_TESTS = 1 + MAX_ROUNDS + MAX_FIXES;

const RESULTS = ["fail", "not_tested", "pass"];
const LABELS = { fail: "FAIL", not_tested: "Not tested", pass: "Pass" };
const MARKER = /^<!-- ai-test commit=([0-9a-f]{40}) -->/;

/** Commits already tested, from the comments this workflow posted. */
export function testedCommits(comments) {
  return comments
    .filter((comment) => comment.author === "github-actions[bot]")
    .map((comment) => MARKER.exec(comment.body)?.[1])
    .filter(Boolean);
}

/** Whether a change to this file cannot change what a visitor sees. */
function invisible(path) {
  return /^(\.github|docs)\/|^[^/]+\.md$/i.test(path);
}

/** Whether to test now. A run the owner starts by hand always tests. */
export function decide({ ready, draft, head, tested, files, manual }) {
  if (!ready) return { action: "skip", reason: "the tester is not set up" };
  if (!manual) {
    if (draft) return { action: "skip", reason: "the pull request is a draft" };
    if (tested.includes(head)) {
      return { action: "skip", reason: "this commit was already tested" };
    }
    if (files.length > 0 && files.every(invisible)) {
      return { action: "nothing", reason: "nothing a visitor sees changed" };
    }
    if (tested.length >= MAX_TESTS) {
      return { action: "limit", reason: `${MAX_TESTS} tests are done` };
    }
  }
  return { action: "test", reason: `test ${tested.length + 1}` };
}

/** Checks the tester's answer. Throws if it is not in the agreed format. */
export function parseResult(text) {
  const result = JSON.parse(text);
  const valid =
    typeof result?.summary === "string" &&
    Array.isArray(result.checks) &&
    result.checks.every(
      (check) =>
        RESULTS.includes(check.result) &&
        [check.item, check.where, check.observed].every(
          (value) => typeof value === "string",
        ),
    );
  if (!valid) throw new Error("The test report is not in the agreed format.");
  return result;
}

const count = (result, kind) =>
  result.checks.filter((check) => check.result === kind).length;

/** The commit status for a report. Untested items never count as passed. */
export function statusFor(result, screenshots) {
  const [fail, untested, pass] = RESULTS.map((kind) => count(result, kind));
  if (fail > 0) {
    return { state: "failure", description: `${fail} of the checks failed` };
  }
  // Without a passed check and a picture, nothing shows that the site was used.
  if (pass === 0 || !(screenshots > 0)) {
    return { state: "error", description: "No proof that the site was tested" };
  }
  return {
    state: "success",
    description: `${pass} passed${untested ? `, ${untested} not tested` : ""}`,
  };
}

export function formatComment({ result, head, number, screenshots, runUrl }) {
  const { state } = statusFor(result, screenshots);
  const title = { success: "passed", failure: "failed", error: "unproven" };
  const line = (text) => clean(text).replace(/\s+/g, " ");
  const checks = [...result.checks]
    .sort((a, b) => RESULTS.indexOf(a.result) - RESULTS.indexOf(b.result))
    .map(
      ({ item, where, observed, result: kind }) =>
        `- **${LABELS[kind]}**: ${line(item)} (${line(where)})\n  ${line(observed)}`,
    );
  return [
    `<!-- ai-test commit=${head} -->`,
    `### AI test by Claude: ${title[state]}`,
    "",
    clean(result.summary),
    "",
    ...checks,
    "",
    `[See the ${screenshots} screenshots](${runUrl}#artifacts)`,
    "",
    `<sub>Test ${number} of commit ${head.slice(0, 7)}, in a real browser on a private copy of the site. AI tests can be wrong; the owner decides.</sub>`,
  ]
    .join("\n")
    .slice(0, 60_000);
}
