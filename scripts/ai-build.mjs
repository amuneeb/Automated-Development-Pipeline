// Runs the AI build steps that talk to GitHub. Usage: node ai-build.mjs prepare|task|collect|publish
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  BUILD_LABELS,
  countFixes,
  decideBuild,
  decideFix,
  fixRequest,
  formatFixComment,
  formatFixTask,
  formatIssueComment,
  formatPullRequest,
  formatTask,
  openFindings,
  parseResult,
  protectedFiles,
} from "./ai-build-lib.mjs";
import { countRounds, isAutomatic } from "./fix-loop-lib.mjs";
import { getSettings, latestCommit, trustedCommit } from "./project.mjs";
import {
  branchesFor,
  existingBranch,
  linkedIssue,
  overwriteRule,
  reviewerFor,
  SettingsError,
} from "./project-lib.mjs";
import { getThreads } from "./review-threads.mjs";

const { env } = process;
const repo = env.GH_REPO;
const owner = repo.split("/")[0];
const bot = `${env.APP_SLUG}[bot]`;
const PATCH = "build-output/changes.patch";

function run(command, args) {
  return execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}
const gh = (...args) => run("gh", args);
const git = (...args) => run("git", args);
const readEvent = () => JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));

function output(values) {
  for (const [name, value] of Object.entries(values)) {
    appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

const get = (path) => JSON.parse(gh("api", `repos/${repo}/${path}`));
const getAll = (path) =>
  JSON.parse(
    gh("api", "--paginate", "--slurp", `repos/${repo}/${path}?per_page=100`),
  ).flat();
const getComments = (number) =>
  getAll(`issues/${number}/comments`).map(({ user, body }) => ({
    author: user?.login,
    body: body ?? "",
  }));
function getFindings({ number, head }, comments) {
  return openFindings({
    threads: getThreads(gh, repo, number),
    comments,
    head: head.sha,
    owner,
  });
}

/** Runs Git against GitHub with this job's token. */
const remoteGit = (...args) =>
  git(
    ...["-c", "credential.helper="],
    ...["-c", "credential.helper=!gh auth git-credential"],
    ...args,
  );
const REMOTE = `https://github.com/${repo}.git`;

/** Whether the fix loop asked for this fix, and not the owner. */
const isAutomaticFix = ({ user, body }) =>
  isAutomatic({ author: user.login, body }, bot);

const openPullRequest = (branch) =>
  JSON.parse(
    gh("api", `repos/${repo}/pulls?state=open&head=${owner}:${branch}`),
  )[0]?.number;

/** Decides whether to fix a pull request. "refusal" is for the owner to read. */
function prepareFix({ issue: { number }, comment }) {
  const request = fixRequest(comment.body);
  const automatic = isAutomaticFix(comment);
  // The workflow lets any bot's "/fix" get this far, because it cannot tell which
  // bot is the pipeline's.
  const allowed = automatic || comment.user.login === owner;
  if (env.READY !== "true" || request === undefined || !allowed) {
    return output({ build: false });
  }
  const pull = get(`pulls/${number}`);
  const comments = getComments(number);
  // Its packages are installed next to Claude's token.
  const start = trustedCommit(gh, repo, pull.base.ref, getSettings(gh, repo));
  const { build, reason } = decideFix({
    pull,
    repo,
    bot,
    files: getAll(`pulls/${number}/files`).flatMap((file) => [
      file.filename,
      ...(file.previous_filename ? [file.previous_filename] : []),
    ]),
    fixes: countFixes(comments, bot),
    rounds: countRounds(comments, bot),
    automatic,
    request,
    findings: getFindings(pull, comments),
  });
  console.log(`Pull request ${number}: ${build ? "fix" : "skip"} (${reason})`);
  output({ build, start, head: pull.head.sha, refusal: build ? "" : reason });
}

/** Decides whether to build, and on which branches. */
function prepareBuild({ issue, label }) {
  if (env.READY !== "true") {
    console.log("The builder is not set up yet.");
    return output({ build: false });
  }
  const settings = getSettings(gh, repo);
  if (label.name === "build" && settings.builder !== "claude") {
    console.log("This project's own builder is Codex.");
    return output({ build: false });
  }
  const branches = branchesFor({ settings, issue, builder: "claude" });
  const { build, reason } = decideBuild({
    ready: true,
    ownIssue: issue.user.login === owner,
    issueOpen: issue.state === "open",
    openPullRequest: openPullRequest(branches.work),
  });
  console.log(
    `Issue ${issue.number}: ${build ? "build" : "skip"} (${reason}).`,
  );
  if (!build) return output({ build });
  const start = trustedCommit(gh, repo, branches.from, settings);
  trustedCommit(gh, repo, branches.into, settings);
  if (!branches.reusable && latestCommit(gh, repo, branches.work)) {
    throw new SettingsError(existingBranch(branches.work));
  }
  output({ build, start, work: branches.work, into: branches.into });
}

function prepare() {
  const event = readEvent();
  try {
    if (event.comment) prepareFix(event);
    else prepareBuild(event);
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    console.log(`Refused: ${error.message}`);
    output({ build: false, refusal: error.message });
  }
}

const withLabelNames = (issue) => ({
  ...issue,
  labels: issue.labels.map(({ name }) => name),
});

/** Switches to the pull request's files and describes the fix. */
function fixTask({ issue: { number }, comment }) {
  const pull = get(`pulls/${number}`);
  const issue = get(`issues/${linkedIssue(pull.body)}`);
  if (issue.user.login !== owner) {
    throw new Error("The owner did not write the issue.");
  }
  const comments = getComments(number);
  remoteGit("fetch", "--quiet", REMOTE, env.HEAD_SHA);
  git("switch", "--quiet", "--detach", env.HEAD_SHA);
  return formatFixTask({
    pull,
    base: git("merge-base", env.START_SHA, env.HEAD_SHA).trim(),
    request: fixRequest(comment.body),
    automatic: isAutomaticFix(comment),
    findings: getFindings(pull, comments),
    issue: withLabelNames(issue),
    comments: [...getComments(issue.number), ...comments],
    owner,
    bot,
  });
}

/** Writes the task the builder reads. The body is from the moment the label was added. */
function task() {
  const instructions = new URL("../prompts/", import.meta.url);
  const event = readEvent();
  const text = event.comment
    ? fixTask(event)
    : formatTask({
        issue: withLabelNames(event.issue),
        comments: getComments(event.issue.number),
        owner,
        bot,
      });
  mkdirSync(".pipeline", { recursive: true });
  writeFileSync(".pipeline/issue.md", text);
  writeFileSync(
    ".pipeline/prompt.md",
    readFileSync(new URL("build.md", instructions)),
  );
  const schema = JSON.parse(
    readFileSync(new URL("build.schema.json", instructions), "utf8"),
  );
  output({ schema: JSON.stringify(schema) });
}

/** Staged files that differ from a commit. A moved file counts as both its names. */
const changedFiles = (commit) =>
  git("diff", "--cached", "--name-only", "--no-renames", "-z", commit)
    .split("\0")
    .filter(Boolean);

/** Saves the builder's changes and answer for the publish job. */
function collect() {
  rmSync(".pipeline", { recursive: true, force: true });
  rmSync(".claude-pr", { recursive: true, force: true });
  git("add", "--all");
  if (env.HEAD_SHA) {
    // On a pull request, the Claude action swaps in the target branch's copy of files
    // such as AGENTS.md. That is not part of the fix, so leave those out.
    const sameAsTarget = (file) =>
      git("diff", "--cached", "--name-only", env.START_SHA, "--", file) === "";
    for (const file of protectedFiles(changedFiles(env.HEAD_SHA))) {
      if (sameAsTarget(file)) git("reset", "-q", env.HEAD_SHA, "--", file);
    }
  }
  mkdirSync("build-output", { recursive: true });
  writeFileSync(
    PATCH,
    git(
      ...["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv"],
      env.HEAD_SHA || env.START_SHA,
    ),
  );
  writeFileSync("build-output/result.json", env.RESULT ?? "");
}

function finishIssue(issue, comment) {
  for (const label of [...BUILD_LABELS, "needs-owner"]) {
    try {
      gh("issue", "edit", String(issue), "--remove-label", label);
    } catch {
      // The label may not be on the issue.
    }
  }
  if (!comment) return;
  writeFileSync(
    "comment.md",
    formatIssueComment({ ...comment, runUrl: env.RUN_URL }),
  );
  gh("issue", "comment", String(issue), "--body-file", "comment.md");
  gh("issue", "edit", String(issue), "--add-label", "needs-owner");
}

/** Applies the changes to the clean files checked out now, and commits them. */
function commitChanges(...message) {
  if (!existsSync(PATCH) || readFileSync(PATCH, "utf8").trim() === "") {
    throw new Error("Claude reported a finished build but changed nothing.");
  }
  git("apply", "--index", "--binary", PATCH);
  const refused = protectedFiles(changedFiles("HEAD"));
  if (refused.length > 0) {
    throw new Error(
      `The change touches files only the owner may change: ${refused.join(", ")}.`,
    );
  }
  const { id } = JSON.parse(gh("api", `users/${encodeURIComponent(bot)}`));
  git(
    ...["-c", `user.name=${bot}`],
    ...["-c", `user.email=${id}+${bot}@users.noreply.github.com`],
    ...["commit", "-q", ...message.flatMap((text) => ["-m", text])],
  );
}

const reviewedByCodex = (branch) =>
  reviewerFor({
    branch,
    labels: ["author:claude"],
    settings: getSettings(gh, repo),
  }).reviewer === "Codex";

/** Asks Codex for reviews it does not start by itself. */
function requestReviews(number, ...requests) {
  for (const request of requests) {
    gh("pr", "comment", String(number), "--body", `@codex ${request}`);
  }
}

/** Opens the pull request, from a clean copy of the commit the work started from. */
function openPull(issue, result) {
  const { WORK_BRANCH: branch, INTO_BRANCH: into } = env;
  const { title, body } = formatPullRequest({
    ...{ result, into },
    issue: issue.number,
  });
  remoteGit("fetch", "--quiet", REMOTE, env.START_SHA);
  git("switch", "--quiet", "--detach", env.START_SHA);
  commitChanges(title, `Closes #${issue.number}`);
  remoteGit(
    ...["push", overwriteRule(branch, `claude/issue-${issue.number}`)],
    ...[REMOTE, `HEAD:refs/heads/${branch}`],
  );
  writeFileSync("body.md", body);
  const labels = ["author:claude"];
  if (issue.labels.some(({ name }) => name === "needs-manual-test")) {
    labels.push("needs-manual-test");
  }
  const url = gh(
    ...["pr", "create", "--base", into, "--head", branch],
    ...["--title", title, "--body-file", "body.md"],
    ...labels.flatMap((label) => ["--label", label]),
  );
  console.log(`Opened ${url.trim()}`);
  // Codex reviews the code of a new pull request by itself, but skips the
  // security review when a bot opened it.
  if (reviewedByCodex(branch)) {
    requestReviews(url.trim().split("/").at(-1), "security review");
  }
}

function commentOnPull(number, comment) {
  writeFileSync(
    "comment.md",
    formatFixComment({ ...comment, runUrl: env.RUN_URL }),
  );
  gh("pr", "comment", String(number), "--body-file", "comment.md");
  const labels = `repos/${repo}/issues/${number}/labels`;
  if (comment.outcome !== "built") {
    gh("api", labels, "-f", "labels[]=needs-owner");
    return;
  }
  // The loop never starts while the label is there, so the owner added it since then.
  if (comment.automatic) return;
  try {
    gh("api", "--method", "DELETE", `${labels}/needs-owner`);
  } catch {
    // The label may not be on the pull request.
  }
}

/** Adds the fix to the pull request, or answers there. */
function publishFix({ issue: { number }, comment }) {
  const automatic = isAutomaticFix(comment);
  if (env.REFUSAL) {
    return commentOnPull(number, { outcome: "refused", message: env.REFUSAL });
  }
  try {
    if (env.BUILD_RESULT !== "success") {
      throw new Error("Claude stopped before finishing. The run shows why.");
    }
    const result = parseResult(
      readFileSync("build-output/result.json", "utf8"),
    );
    if (result.outcome !== "built") return commentOnPull(number, result);
    const { state, head } = get(`pulls/${number}`);
    if (state !== "open" || head.sha !== env.HEAD_SHA) {
      throw new Error("The pull request changed while Claude was working.");
    }
    remoteGit("fetch", "--quiet", REMOTE, env.HEAD_SHA);
    git("switch", "--quiet", "--detach", env.HEAD_SHA);
    commitChanges(formatPullRequest({ result }).title);
    // Without --force, Git refuses if the branch moved in the meantime.
    remoteGit("push", REMOTE, `HEAD:refs/heads/${head.ref}`);
    commentOnPull(number, { outcome: "built", result, automatic });
    if (reviewedByCodex(head.ref)) {
      requestReviews(number, "review", "security review");
    }
  } catch (error) {
    commentOnPull(number, { outcome: "failed", message: error.message });
    throw error;
  }
}

function publish() {
  const event = readEvent();
  if (event.comment) return publishFix(event);
  const { issue } = event;
  if (env.REFUSAL) {
    return finishIssue(issue.number, {
      outcome: "refused",
      message: env.REFUSAL,
    });
  }
  try {
    if (env.BUILD_RESULT !== "success") {
      throw new Error("Claude stopped before finishing. The run shows why.");
    }
    const result = parseResult(
      readFileSync("build-output/result.json", "utf8"),
    );
    if (result.outcome === "built") {
      openPull(issue, result);
      finishIssue(issue.number);
    } else {
      finishIssue(issue.number, result);
    }
  } catch (error) {
    finishIssue(issue.number, { outcome: "failed", message: error.message });
    throw error;
  }
}

const steps = { prepare, task, collect, publish };
steps[process.argv[2]]();
