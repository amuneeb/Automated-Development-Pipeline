// Runs the pipeline for one project on the owner's computer: a fix that is due, or else a
// review, or else the owner's oldest request. For projects on GitHub, that is Codex's part
// of the work. For projects on GitLab, it is everything except the project's own checks.
// Usage: node local.mjs OWNER/REPO [--issue NUMBER]
//        node local.mjs GITLAB-HOST/GROUP/PROJECT [--issue NUMBER]
// The AIs only read and edit files. This program does everything on GitHub or GitLab.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  formatFixComment,
  formatFixTask,
  formatIssueComment,
  formatPullRequest,
  formatTask,
  openFindings,
  parseResult,
  protectedFiles,
} from "./ai-build-lib.mjs";
import { formatComment, parseReview, passes } from "./ai-review-lib.mjs";
import {
  BuildError,
  failureMessage,
  hideHome,
  installArguments,
  LABEL,
  linkedFiles,
  MARK,
  outsidePackages,
  pickIssue,
  safeEnvironment,
  SELF,
  startLabels,
} from "./codex-build-lib.mjs";
import {
  ACTIONS,
  decideCodexFix,
  fixRequestFor,
  formatCodexRound,
  formatCodexStop,
  recordFor,
} from "./codex-fix-lib.mjs";
import * as github from "./hosts/github.mjs";
import * as gitlab from "./hosts/gitlab.mjs";
import { MAX_REVIEWS } from "./limits.mjs";
import { checkCodex, runAi } from "./local-ai.mjs";
import {
  branchesFor,
  existingBranch,
  overwriteRule,
  reviewerFor,
  SettingsError,
} from "./project-lib.mjs";
import { writeReviewInput } from "./review-input.mjs";

const MINUTE = 60_000;
const BUILD_LIMIT = 60 * MINUTE;
const SETUP_LIMIT = 15 * MINUTE;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { issue: { type: "string" } },
});
const [project] = positionals;
// GitHub's names have two parts. A GitLab project comes after its host, and can be in
// several groups.
const [, gitlabHost, gitlabRepo] =
  /^([\w-]+(?:\.[\w-]+)+)\/([\w.-]+(?:\/[\w.-]+)+)$/.exec(project ?? "") ?? [];
if (!gitlabRepo && !/^[\w.-]+\/[\w.-]+$/.test(project ?? "")) {
  throw new Error("Usage: node local.mjs PROJECT [--issue NUMBER]");
}
const repo = gitlabRepo ?? project;

// The AIs can only reach the project and temporary folders in here.
const home = join(
  process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"),
  "software-factory",
  project.replaceAll("/", "_"),
);
const folder = join(home, "project");
const temporary = join(home, "temporary");
const lock = join(home, "running");
/** The commits this program pushed. The AIs cannot reach these files. */
const pushedFile = join(home, "pushed.txt");
/** The pull request of each fix, to count them. Comments there could mislead. */
const fixesFile = join(home, "fixes.txt");
/** The pull requests this program opened, with their issue and branches. */
const pullsFile = join(home, "pulls.txt");
/** This program's own reviews, one line of JSON each. */
const reviewsFile = join(home, "reviews.txt");
const readLines = (file) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];

const safeEnv = safeEnvironment(process.env);
const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
const run = (command, args, env, input) =>
  execFileSync(command, args, { ...options, env, cwd: home, input });
mkdirSync(home, { recursive: true });
const host = gitlabRepo
  ? gitlab.connect({ host: gitlabHost, repo, run, env: safeEnv })
  : github.connect({ repo, run, env: safeEnv });
const { owner } = host;
const CO_AUTHORS = {
  claude: "Claude <noreply@anthropic.com>",
  codex: "Codex <noreply@openai.com>",
};
const NAMES = { claude: "Claude", codex: "Codex" };

/** Git, without the project's or the owner's hooks. */
const git = (args, env = safeEnv) =>
  execFileSync(
    "git",
    [
      ...["-c", "core.hooksPath=/dev/null"],
      ...["-c", "core.fsmonitor=false"],
      ...["-c", "core.autocrlf=input"],
      ...["-c", "credential.helper="],
      ...args,
    ],
    { ...options, env },
  );
const inFolder = (...args) => git(["-C", folder, ...args]);
const REMOTE = host.remote;
const remoteGit = (...args) =>
  git(
    ["-c", `credential.helper=${host.credentialHelper}`, ...args],
    host.gitEnv,
  );

function findGit() {
  const search = process.platform === "win32" ? "where.exe" : "which";
  return execFileSync(search, ["git"], { ...options, cwd: home, env: safeEnv })
    .split(/\r?\n/)[0]
    .trim();
}

function takeLock() {
  mkdirSync(home, { recursive: true });
  const limit = BUILD_LIMIT + 2 * SETUP_LIMIT;
  if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > limit) {
    rmSync(lock, { recursive: true });
  }
  try {
    mkdirSync(lock);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Makes a new copy of a branch, with its packages. For a fix, it is the commit of the
 * target branch that the pull request started from, with the packages from then.
 * Returns that commit.
 */
function copyProject(branch, { head = "HEAD", install = true } = {}) {
  for (const path of [folder, temporary]) {
    rmSync(path, { recursive: true, force: true, maxRetries: 5 });
  }
  mkdirSync(temporary);
  remoteGit("clone", "--quiet", "--branch", branch, REMOTE, folder);
  if (head !== "HEAD") {
    remoteGit("-C", folder, "fetch", "--quiet", REMOTE, head);
  }
  const base = inFolder("merge-base", "HEAD", head).trim();
  inFolder("switch", "--quiet", "--detach", base);
  if (!install || !existsSync(join(folder, "package.json"))) return base;
  // npm would use this file instead of the one checked below.
  if (existsSync(join(folder, "npm-shrinkwrap.json"))) {
    throw new BuildError(
      "Projects with npm-shrinkwrap.json are not supported.",
    );
  }
  if (!existsSync(join(folder, "package-lock.json"))) {
    throw new BuildError("The project has no package-lock.json.");
  }
  // npm ci refuses to run when this file does not match package.json.
  const outside = outsidePackages(
    JSON.parse(readFileSync(join(folder, "package-lock.json"), "utf8")),
  );
  if (outside.length > 0) {
    throw new BuildError(
      `The project installs packages from outside itself: ${outside.slice(0, 5).join(", ")}.`,
    );
  }
  execFileSync(
    process.execPath,
    installArguments({ node: process.execPath, gitPath: findGit() }),
    { ...options, cwd: folder, env: safeEnv, timeout: SETUP_LIMIT },
  );
  return base;
}

/** Has an AI work in the copy of the project. Returns its answer. */
const askAi = (ai, prompts, schema, readOnly) =>
  hideHome(
    runAi({
      ...{ ai, folder, home, prompts, schema, readOnly },
      env: {
        ...safeEnv,
        TEMP: temporary,
        TMP: temporary,
        TMPDIR: temporary,
        // Codex cannot read the owner's own Git settings, and Git stops without them.
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      },
      timeout: BUILD_LIMIT,
      log: (text) => writeFileSync(join(home, `${ai}.log`), text),
    }),
    homedir(),
  );

/** Has the builder do the task in the copy of the project. Returns its answer. */
function build(ai, task) {
  mkdirSync(join(folder, ".pipeline"));
  writeFileSync(join(folder, ".pipeline", "issue.md"), task);
  const extra = ai === "codex" ? "build-local.md" : "build-no-commands.md";
  return parseResult(askAi(ai, ["build.md", extra], "build.schema.json"));
}

/** Commits what the builder changed, if all of it is allowed. Returns the changed files. */
function commitChanges(ai, ...message) {
  rmSync(join(folder, ".pipeline"), { recursive: true, force: true });
  inFolder("add", "--all");
  const files = inFolder(
    ...["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"],
  )
    .split("\0")
    .filter(Boolean);
  if (files.length === 0) {
    throw new BuildError(
      `${NAMES[ai]} reported finished work but changed nothing.`,
    );
  }
  if (files.some((file) => file.split("/").includes("node_modules"))) {
    throw new BuildError("The change includes installed packages.");
  }
  const linked = linkedFiles(folder, files);
  if (linked.length > 0) {
    throw new BuildError(
      `The change has links, which could lead outside the project: ${linked.slice(0, 5).join(", ")}.`,
    );
  }
  const refused = protectedFiles(files);
  if (refused.length > 0) {
    throw new BuildError(
      `The change touches files only the owner may change: ${refused.join(", ")}.`,
    );
  }

  const { name, email } = host.author();
  inFolder(
    ...["-c", `user.name=${name}`],
    ...["-c", `user.email=${email}`],
    ...["commit", "--quiet", ...message.flatMap((text) => ["-m", text])],
    ...["-m", `Co-authored-by: ${CO_AUTHORS[ai]}`],
  );
  // Before the push, so that no pushed commit can be missing here.
  appendFileSync(pushedFile, inFolder("rev-parse", "HEAD"));
  return files;
}

/** Opens the pull request. */
function publish(ai, issue, result, { work: branch, into }) {
  const { title, body } = formatPullRequest({
    ...{ result, into },
    issue: issue.number,
    builder: NAMES[ai],
  });
  const files = commitChanges(ai, title, `Closes #${issue.number}`);
  remoteGit(
    ...["-C", folder, "push", "--quiet"],
    overwriteRule(branch, `${ai}/issue-${issue.number}`),
    ...[REMOTE, `HEAD:refs/heads/${branch}`],
  );

  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, body);
  const labels = [`author:${ai}`];
  if (issue.labels.some(({ name }) => name === "needs-manual-test")) {
    labels.push("needs-manual-test");
  }
  const url = host.openPull({
    ...{ title, body, bodyFile, labels, into },
    work: branch,
  });
  const number = Number(url.split("/").at(-1));
  appendFileSync(
    pullsFile,
    `${JSON.stringify({ number, issue: issue.number, work: branch, into, builder: ai })}\n`,
  );
  console.log(`Opened ${url} (${files.length} files)`);
  return number;
}

function comment(kind, number, body) {
  const file = join(home, "comment.md");
  writeFileSync(file, body);
  host.comment(kind, number, file, body);
}

function askOwner(ai, number, answer) {
  comment(
    "issue",
    number,
    `${MARK}\n${formatIssueComment({ ...answer, builder: NAMES[ai] })}`,
  );
  host.addLabel("issue", number, "needs-owner");
}

/** Answers on a pull request, and leaves it to the owner. */
function handOver(number, body) {
  // The label first: without it, the next run would try again.
  host.addLabel("pr", number, "needs-owner");
  comment("pr", number, body);
}

const formatFix = (ai, answer) =>
  `${MARK}\n${formatFixComment({ ...answer, automatic: true, local: true, builder: NAMES[ai] })}`;

const reviewOf = (builder, branch, settings) =>
  reviewerFor({ branch, labels: [`author:${builder}`], settings });
/** Whether Codex reviews through its own GitHub connection. */
const codexReviews = (...args) =>
  host.reviewsItself && reviewOf(...args).reviewer === "Codex";

/** Asks Codex's GitHub connection for reviews it does not start by itself. */
function requestReviews(number, ...requests) {
  for (const request of requests) {
    comment("pr", number, `${MARK}\n@codex ${request}`);
  }
}

/** Has the project's reviewer look at a pull request, in a new session, and posts it. */
function review({ pull, record, settings, count }) {
  const { number, head, base } = pull;
  const { reviewer, sameAi } = reviewOf(record.builder, head.ref, settings);
  const { issue } = host.request(record.issue, ALL_LABELS);
  host.trustedCommit(base.ref, settings);
  copyProject(base.ref, { install: false });
  // The reviewer's own copy of the project's rules is the approved one in "folder".
  const code = join(folder, "pr");
  remoteGit("clone", "--quiet", "--no-checkout", REMOTE, code);
  remoteGit("-C", code, "fetch", "--quiet", REMOTE, head.sha);
  git(["-C", code, "switch", "--quiet", "--detach", head.sha]);
  writeReviewInput({
    ...{ folder, pull, issues: [issue], head: head.sha },
    base: inFolder("rev-parse", "HEAD").trim(),
    git: (...args) => git(args),
  });
  const result = parseReview(
    askAi(reviewer.toLowerCase(), ["review.md"], "review.schema.json", true),
  );
  const body = formatComment({
    ...{ review: result, reviewer, sameAi },
    head: head.sha,
    number: count + 1,
  });
  appendFileSync(
    reviewsFile,
    `${JSON.stringify({ number, head: head.sha, body })}\n`,
  );
  comment("pr", number, `${MARK}\n${body}`);
  console.log(
    `Reviewed pull request ${number}: ${passes(result) ? "passed" : "changes needed"}`,
  );
}

/** Has its builder fix a pull request, and adds the fix to it. */
function fix({ pull, record, comments, threads, reasons, settings }) {
  const { number, head } = pull;
  const { builder: ai } = record;
  const { issue, comments: earlier } = host.request(record.issue, ALL_LABELS);
  host.trustedCommit(pull.base.ref, settings);
  const base = copyProject(pull.base.ref, {
    head: head.sha,
    install: ai === "codex",
  });
  inFolder("switch", "--quiet", "--detach", head.sha);
  const result = build(
    ai,
    formatFixTask({
      // The issue's title, because collaborators can change the pull request's.
      pull: { number, title: issue.title },
      base,
      request: fixRequestFor(reasons),
      automatic: true,
      findings: openFindings({ threads, comments, head: head.sha, owner }),
      issue,
      comments: [...earlier, ...comments],
      owner,
      bot: SELF,
    }),
  );
  console.log(`${NAMES[ai]} answered: ${result.outcome}`);
  if (result.outcome !== "built")
    return handOver(number, formatFix(ai, result));

  commitChanges(ai, formatPullRequest({ result }).title);
  const now = host.pull(number);
  if (
    now.state !== "open" ||
    now.head.sha !== head.sha ||
    now.base.ref !== pull.base.ref ||
    now.labels.some(({ name }) => name === "needs-owner") ||
    // The owner may have added the label, and someone else removed it again.
    host.discussion(number).doubt
  ) {
    throw new BuildError(
      `The pull request changed while ${NAMES[ai]} was working.`,
    );
  }
  // Without --force, Git refuses if the branch moved in the meantime.
  remoteGit(
    ...["-C", folder, "push", "--quiet", REMOTE, `HEAD:refs/heads/${head.ref}`],
  );
  comment("pr", number, formatFix(ai, { outcome: "built", result }));
  if (codexReviews(ai, head.ref, settings)) {
    requestReviews(number, "review", "security review");
  }
  console.log(`Fixed pull request ${number}.`);
}

/** This program's reviews of a pull request, as comments that nobody else can change. */
const ownReviews = (number) =>
  readLines(reviewsFile)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.number === number);

/** Whether a pull request is waiting for this program's review of its latest commit. */
const needsReview = ({ pull, doubt, checks, reviews }) =>
  !host.reviewsItself &&
  pull.state === "open" &&
  !pull.draft &&
  !doubt &&
  checks?.passed &&
  !pull.labels.some(({ name }) => name === "needs-owner") &&
  !reviews.some(({ head }) => head === pull.head.sha);

/** Does the first thing that is due on a pull request. Returns whether there was one. */
function continueOne(records, settings) {
  const usesAiTest = host.usesAiTest();
  for (const record of records) {
    const { number, builder: ai } = record;
    const pull = host.pull(number);
    const { comments: written, doubt } = host.discussion(number);
    const checks = host.checks(pull);
    const reviews = ownReviews(number);
    const failed = (error) =>
      handOver(
        number,
        formatFix(ai, { outcome: "failed", message: failureMessage(error) }),
      );
    if (needsReview({ pull, doubt, checks, reviews })) {
      if (reviews.length >= MAX_REVIEWS) {
        const reason = `${MAX_REVIEWS} reviews are done.`;
        handOver(
          number,
          formatCodexStop({ reason, reasons: [], builder: NAMES[ai] }),
        );
        continue;
      }
      try {
        review({ pull, record, settings, count: reviews.length });
      } catch (error) {
        failed(error);
        throw error;
      }
      return true;
    }
    const comments = [
      ...written,
      ...reviews.map(({ body }) => ({ author: ACTIONS, body })),
    ];
    const byCodex = codexReviews(ai, pull.head.ref, settings);
    // What Codex's reviews say only matters when Codex is the reviewer.
    const threads = byCodex ? host.threads(number) : [];
    const { action, reason, reasons, round } = decideCodexFix({
      ...{ pull, comments, threads, doubt, checks, usesAiTest },
      codexReviews: byCodex,
      files: host.files(number),
      pushed: readLines(pushedFile),
      rounds: readLines(fixesFile).filter((line) => line === String(number))
        .length,
      aiTest: host.aiTest(pull),
    });
    console.log(`Pull request ${number}: ${action} (${reason})`);
    if (action === "stop") {
      handOver(
        number,
        formatCodexStop({ reason, reasons, builder: NAMES[ai] }),
      );
    }
    if (action !== "fix") continue;
    appendFileSync(fixesFile, `${number}\n`);
    comment(
      "pr",
      number,
      formatCodexRound({ round, reasons, builder: NAMES[ai] }),
    );
    try {
      fix({ pull, record, comments, threads, reasons, settings });
    } catch (error) {
      failed(error);
      throw error;
    }
    return true;
  }
  return false;
}

/** Labels that can have started a request, for reading it again later. */
const ALL_LABELS = ["build", "build:claude", LABEL];

function main() {
  checkCodex();
  const only = values.issue === undefined ? undefined : Number(values.issue);
  const settings = host.getSettings();
  // On GitHub, Claude builds in the project's own workflows.
  const labels = host.reviewsItself ? startLabels(settings) : ALL_LABELS;
  const pulls = host.pulls();
  const records = readLines(pullsFile);
  const own = pulls
    .map((pull) => recordFor(pull, { repo, owner, records }))
    .filter(Boolean);
  const wanted = own.filter(
    ({ issue }) => only === undefined || issue === only,
  );
  // One piece of work at a time, and finishing comes before starting.
  if (wanted.length > 0 && continueOne(wanted, settings)) return;

  const issue = pickIssue({
    issues: host.issues(labels),
    busy: own.map((record) => record.issue),
    ...{ owner, labels, only },
  });
  if (!issue) return console.log("Nothing to build.");

  const given = issue.labels.map(({ name }) => name);
  const ai = given.includes(LABEL)
    ? "codex"
    : given.includes("build:claude")
      ? "claude"
      : settings.builder;
  console.log(`Building issue ${issue.number}: ${issue.title}`);
  // First, so a build that crashes is not started again and again.
  for (const name of given) {
    if ([...labels, "needs-owner"].includes(name)) {
      host.removeLabel("issue", issue.number, name);
    }
  }
  try {
    const request = host.request(issue.number, labels);
    const branches = branchesFor({
      settings,
      issue: request.issue,
      builder: ai,
    });
    host.trustedCommit(branches.from, settings);
    host.trustedCommit(branches.into, settings);
    const { work } = branches;
    if (
      pulls.some(
        ({ head }) => head.ref === work && head.repo?.full_name === repo,
      ) ||
      (!branches.reusable && host.latestCommit(work))
    ) {
      throw new SettingsError(existingBranch(work));
    }
    copyProject(branches.from, { install: ai === "codex" });
    const result = build(ai, formatTask({ ...request, owner, bot: SELF }));
    console.log(`${NAMES[ai]} answered: ${result.outcome}`);
    if (result.outcome !== "built") return askOwner(ai, issue.number, result);
    const number = publish(ai, issue, result, branches);
    // Codex reviews the code of a new pull request by itself.
    if (codexReviews(ai, work, settings)) {
      requestReviews(number, "security review");
    }
  } catch (error) {
    askOwner(ai, issue.number, {
      outcome: "failed",
      message: failureMessage(error),
    });
    throw error;
  }
}

if (takeLock()) {
  try {
    main();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
} else {
  console.log("Another build is running.");
}
