// Decisions and wording for manual tests. No network access, so it can be tested.

export const LABEL = "needs-manual-test";

const BOT = "github-actions[bot]";
const REQUEST = /^<!-- manual-test:request commit=([0-9a-f]{40}) -->/;
const REMINDER = "<!-- manual-test:reminder -->";
const REMIND_AFTER = 3 * 24 * 60 * 60 * 1000;

/**
 * Whether a pull request or issue asks for a test. The label still counts after
 * anyone but the owner removes it. Removals are oldest first. "truncated" means some
 * earlier ones are missing, so a test is needed unless the owner's removal is there.
 */
export function asksForTest({ labels, removals, truncated, owner }) {
  const removal = removals.findLast(({ label }) => label === LABEL);
  if (labels.includes(LABEL)) return true;
  return removal ? removal.actor !== owner : Boolean(truncated);
}

/**
 * Reads "/tested pass WHO" or "/tested fail WHO: what went wrong". Undefined means
 * the comment is not about a test; no outcome means it is not clear enough.
 */
export function parseResult(body) {
  const command = /^\/tested(?!\S)([\s\S]*)$/i.exec(body.trim());
  if (!command) return undefined;
  const [, word, rest] =
    /^\s*(pass|fail)(?:ed)?(?![\p{L}\p{N}])([\s\S]*)$/iu.exec(command[1]) ?? [];
  if (!word) return {};
  const outcome = word.toLowerCase();
  const who = rest
    .replace(/^[\s:,-]+/, "")
    .split(/[:\n]/)[0]
    .trim();
  // A failure always counts. A pass must say who tested it.
  if (outcome === "pass" && !/\p{L}/u.test(who)) return {};
  return { outcome, who };
}

/**
 * The latest request for a test of this commit, and the owner's latest answer to it.
 * Comments are oldest first. An answer belongs to the request just before it, so one
 * written before a new commit was ready never counts for that commit.
 */
export function testOf({ comments, head, owner }) {
  const start = comments.findLastIndex(
    ({ author, body }) => author === BOT && REQUEST.test(body),
  );
  if (start < 0 || REQUEST.exec(comments[start].body)[1] !== head) return {};
  const later = comments.slice(start + 1);
  const answer = later.findLast(
    ({ author, body }) => author === owner && parseResult(body),
  );
  return {
    request: comments[start],
    answer: answer && { ...answer, ...parseResult(answer.body) },
    reminded: later.some(
      ({ author, body }) => author === BOT && body.startsWith(REMINDER),
    ),
  };
}

const text = (value) => value.replace(/\s+/g, " ").slice(0, 100);

/** The status the pull request should have, and what to post, if anything. */
export function decide({ needed, checksPassed, now, ...pull }) {
  const status = (state, description, more) => ({
    status: { state, description },
    ...more,
  });
  if (!needed) return status("success", "Not needed");
  const { request, answer, reminded } = testOf(pull);
  if (!request) {
    return checksPassed
      ? status("pending", "Waiting for a tester", { post: "request" })
      : status("pending", "The checks must pass first");
  }
  if (answer?.outcome) {
    const { outcome, who } = answer;
    const by = who ? ` (${text(who)})` : "";
    return outcome === "pass"
      ? status("success", `Passed${by}`)
      : status("failure", `Failed${by}`);
  }
  const waiting = answer
    ? "Unclear result: write /tested pass or fail, then who tested it"
    : "Waiting for a tester";
  const late = now - Date.parse(request.createdAt) >= REMIND_AFTER;
  return status("pending", waiting, late && !reminded && { post: "reminder" });
}

const STRICTEST = ["error", "failure", "pending", "success"];

/**
 * The status for a commit. GitHub shows it on every pull request with that commit,
 * so one that needs no test must not cover up another that does.
 */
export const strictest = (statuses) =>
  STRICTEST.flatMap((state) =>
    statuses.filter((status) => status.state === state),
  )[0];

export function formatRequest({ head, owner, testSite }) {
  return [
    `<!-- manual-test:request commit=${head} -->`,
    "### Ready for a manual test",
    `@${owner} A person must test this before it can merge.`,
    [
      "1. Wait for the AI review and the AI test. A fix after the test means testing again.",
      `2. Send the tester ${testSite ? `${testSite} and ` : ""}the steps under "Manual test" in the description above. If Claude has updated this pull request since, use the steps in its latest comment.`,
      "3. Add a new comment with the result, in one of these forms:",
    ].join("\n"),
    "```text\n/tested pass WHO\n```",
    "```text\n/tested fail WHO: what went wrong\n```",
    "WHO can be a role instead of a name. Everyone who can see this pull request can read it. Test with made-up people only.",
    `<sub>This is for commit ${head.slice(0, 7)}. A new commit needs a new test.</sub>`,
  ].join("\n\n");
}

export function formatReminder({ owner, request }) {
  return [
    REMINDER,
    `@${owner} This is still waiting for a manual test. [What to do](${request.url})`,
  ].join("\n\n");
}
