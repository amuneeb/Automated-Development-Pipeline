// Runs the AI test steps that talk to GitHub. Usage: node ai-test.mjs prepare|collect|report
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import {
  decide,
  formatComment,
  parseResult,
  statusFor,
  testedCommits,
} from "./ai-test-lib.mjs";
import { MAX_TESTS } from "./limits.mjs";
import { getSettings } from "./project.mjs";
import { isCovered, requestedIn } from "./project-lib.mjs";

const { env } = process;
const repo = env.GH_REPO;

const gh = (...args) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const pages = (path) =>
  JSON.parse(gh("api", "--paginate", "--slurp", path)).flat();

function output(values) {
  for (const [name, value] of Object.entries(values)) {
    appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

function setStatus(head, state, description) {
  gh(
    ...["api", `repos/${repo}/statuses/${head}`, "-f", "context=AI test"],
    ...["-f", `state=${state}`, "-f", `description=${description}`],
    ...["-f", `target_url=${env.RUN_URL}`],
  );
}

/** Finds the pull request and decides whether to test it. */
function prepare() {
  const manual = Boolean(env.PR_INPUT);
  if (manual && !/^\d+$/.test(env.PR_INPUT)) {
    throw new Error("Enter the pull request's number.");
  }
  const settings = getSettings(gh, repo);
  const pull = pages(`repos/${repo}/pulls?state=open&per_page=100`)
    .filter((candidate) => isCovered(candidate, settings))
    .find((candidate) =>
      manual
        ? candidate.number === Number(env.PR_INPUT)
        : candidate.head.sha === env.HEAD_SHA,
    );
  if (!pull || pull.head.repo?.full_name !== repo) {
    console.log("No open pull request from this repository to test.");
    output({ action: "skip" });
    return;
  }
  const comments = pages(
    `repos/${repo}/issues/${pull.number}/comments?per_page=100`,
  ).map(({ user, body }) => ({ author: user?.login, body: body ?? "" }));
  const files = pages(
    `repos/${repo}/pulls/${pull.number}/files?per_page=100`,
  ).flatMap(({ filename, previous_filename: old }) =>
    old ? [filename, old] : [filename],
  );
  const tested = testedCommits(comments);
  const { action, reason } = decide({
    ready: env.READY === "true",
    draft: pull.draft,
    head: pull.head.sha,
    ...{ tested, files, manual },
  });
  console.log(`Pull request ${pull.number}: ${action} (${reason}).`);
  output({
    action,
    pr: pull.number,
    head: pull.head.sha,
    number: tested.length + 1,
  });
}

/** Writes down what was asked for. The author's own account of the change is
 * left out when there is an issue, so that it cannot sway the tester. */
function collect() {
  const pull = JSON.parse(
    gh("pr", "view", env.PR, "--json", "title,body,closingIssuesReferences"),
  );
  const issues = requestedIn(pull).map((number) =>
    JSON.parse(gh("issue", "view", String(number), "--json", "title,body")),
  );
  const requests = issues.length > 0 ? issues : [pull];
  mkdirSync("test-input", { recursive: true });
  mkdirSync("evidence", { recursive: true });
  writeFileSync(
    "test-input/request.md",
    requests.map(({ title, body }) => `# ${title}\n\n${body}`).join("\n\n"),
  );
  const prompts = new URL("../prompts/", import.meta.url);
  const script = fileURLToPath(new URL("try-site.mjs", import.meta.url));
  writeFileSync(
    "test-input/prompt.md",
    readFileSync(new URL("test.md", prompts), "utf8").replaceAll(
      "TRY_SITE",
      `node ${script}`,
    ),
  );
  const schema = readFileSync(new URL("test.schema.json", prompts), "utf8");
  output({ schema: JSON.stringify(JSON.parse(schema)) });
}

/** Posts the result, or says why there is none. */
function report() {
  const { ACTION: action, PR: pr, HEAD: head } = env;
  if (action === "nothing") {
    setStatus(head, "success", "Nothing to test: no visible change");
    return;
  }
  if (action === "limit") {
    gh("pr", "edit", pr, "--add-label", "needs-owner");
    setStatus(head, "failure", `${MAX_TESTS} tests done; owner decides`);
    return;
  }
  const screenshots = Number(env.SCREENSHOTS);
  let result;
  try {
    result = parseResult(env.RESULT);
  } catch (error) {
    setStatus(head, "error", "The test did not finish; see the run");
    throw error;
  }
  const comment = formatComment({
    ...{ result, head, screenshots },
    number: Number(env.NUMBER),
    runUrl: env.RUN_URL,
  });
  writeFileSync("comment.md", comment);
  gh("pr", "comment", pr, "--body-file", "comment.md");
  const { state, description } = statusFor(result, screenshots);
  setStatus(head, state, description);
}

const steps = { prepare, collect, report };
steps[process.argv[2]]();
