// Fixes a pull request that Codex built, if one has problems. Otherwise builds the
// owner's oldest "build:codex" issue with Codex. Runs on the owner's computer.
// Usage: node codex-build.mjs OWNER/REPO [--issue NUMBER]
// Codex only edits files. This program commits them and does everything on GitHub.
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
import { fileURLToPath } from "node:url";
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
import {
  BuildError,
  codexArguments,
  failureMessage,
  hideHome,
  installArguments,
  linkedFiles,
  MARK,
  outsidePackages,
  personalInstructions,
  pickIssue,
  readRequest,
  REQUEST_QUERY,
  safeEnvironment,
  SELF,
  startLabels,
} from "./codex-build-lib.mjs";
import { getAiTest, getChecks } from "./checks.mjs";
import {
  codexIssueFor,
  decideCodexFix,
  doubtAbout,
  fixRequestFor,
  formatCodexRound,
  formatCodexStop,
  PULL_QUERY,
  readComments,
  readThreads,
} from "./codex-fix-lib.mjs";
import { getSettings, latestCommit, trustedCommit } from "./project.mjs";
import {
  branchesFor,
  existingBranch,
  overwriteRule,
  reviewerFor,
  SettingsError,
} from "./project-lib.mjs";
import { getThreads } from "./review-threads.mjs";

const MINUTE = 60_000;
const BUILD_LIMIT = 60 * MINUTE;
const SETUP_LIMIT = 15 * MINUTE;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { issue: { type: "string" } },
});
const [repo] = positionals;
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) {
  throw new Error("Usage: node codex-build.mjs OWNER/REPO [--issue NUMBER]");
}
const owner = repo.split("/")[0];

// Codex can only reach the project and temporary folders in here.
const home = join(
  process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"),
  "software-factory",
  repo.replace("/", "_"),
);
const folder = join(home, "project");
const temporary = join(home, "temporary");
const lock = join(home, "running");
/** The commits this program pushed. Codex cannot reach this file. */
const pushedFile = join(home, "pushed.txt");
/** The pull request of each fix, to count them. Comments on GitHub could mislead. */
const fixesFile = join(home, "fixes.txt");
/** The pull requests this program opened, with their issue and branches. */
const pullsFile = join(home, "pulls.txt");
const readLines = (file) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];

const safeEnv = safeEnvironment(process.env);
const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
const token = execFileSync("gh", ["auth", "token", "--user", owner], {
  ...options,
  env: safeEnv,
}).trim();
const githubEnv = { ...safeEnv, GH_TOKEN: token, GIT_TERMINAL_PROMPT: "0" };

const gh = (...args) =>
  execFileSync("gh", args, { ...options, env: githubEnv, cwd: home });
const get = (path) => JSON.parse(gh("api", path));
const getAll = (path) =>
  JSON.parse(gh("api", "--paginate", "--slurp", path)).flat();
const getInRepo = (path) => get(`repos/${repo}/${path}`);
const query = (text, number) =>
  JSON.parse(
    gh(
      ...["api", "graphql", "-f", `query=${text}`],
      ...["-f", `owner=${owner}`, "-f", `name=${repo.split("/")[1]}`],
      ...["-F", `number=${number}`],
    ),
  ).data.repository;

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
const REMOTE = `https://github.com/${repo}.git`;
const remoteGit = (...args) =>
  git(["-c", "credential.helper=!gh auth git-credential", ...args], githubEnv);

function findCodex() {
  if (process.env.CODEX_PATH) return process.env.CODEX_PATH;
  if (process.platform !== "win32") return "codex";
  // The ChatGPT desktop app brings its own copy.
  const app = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "(Get-AppxPackage OpenAI.Codex).InstallLocation",
    ],
    options,
  ).trim();
  const path = join(app, "app", "resources", "codex.exe");
  if (!app || !existsSync(path)) throw new Error("Codex is not installed.");
  return path;
}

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

/** The owner's request, read in one go so nobody can change it after the check. */
const getRequest = (number, settings) =>
  readRequest(query(REQUEST_QUERY, number).issue, owner, startLabels(settings));

/**
 * Makes a new copy of a branch, with its packages. For a fix, it is the commit of the
 * target branch that the pull request started from, with the packages from then.
 * Returns that commit.
 */
function copyProject(branch, head = "HEAD") {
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
  // npm would use this file instead of the one checked below.
  if (existsSync(join(folder, "npm-shrinkwrap.json"))) {
    throw new BuildError(
      "Projects with npm-shrinkwrap.json are not supported.",
    );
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

/** Has Codex do the task in the copy of the project. Returns its answer. */
function runCodex(task) {
  mkdirSync(join(folder, ".pipeline"));
  writeFileSync(join(folder, ".pipeline", "issue.md"), task);

  const prompts = new URL("../prompts/", import.meta.url);
  const answer = join(home, "answer.json");
  rmSync(answer, { force: true });
  try {
    const log = execFileSync(
      findCodex(),
      codexArguments({
        folder,
        schema: fileURLToPath(new URL("build.schema.json", prompts)),
        answer,
      }),
      {
        ...options,
        env: {
          ...safeEnv,
          TEMP: temporary,
          TMP: temporary,
          TMPDIR: temporary,
          // Codex cannot read the owner's own Git settings, and Git stops without them.
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        },
        timeout: BUILD_LIMIT,
        input: [
          readFileSync(new URL("build.md", prompts), "utf8"),
          readFileSync(new URL("build-local.md", prompts), "utf8"),
        ].join("\n"),
      },
    );
    writeFileSync(join(home, "codex.log"), log);
  } catch (error) {
    writeFileSync(
      join(home, "codex.log"),
      `${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message}`,
    );
    throw new BuildError(
      "Codex stopped before finishing. Its log on the owner's computer shows why.",
    );
  }
  return parseResult(hideHome(readFileSync(answer, "utf8"), homedir()));
}

/** Commits what Codex changed, if all of it is allowed. Returns the changed files. */
function commitChanges(...message) {
  rmSync(join(folder, ".pipeline"), { recursive: true, force: true });
  inFolder("add", "--all");
  const files = inFolder(
    ...["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"],
  )
    .split("\0")
    .filter(Boolean);
  if (files.length === 0) {
    throw new BuildError("Codex reported finished work but changed nothing.");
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

  const { id } = get(`users/${owner}`);
  inFolder(
    ...["-c", `user.name=${owner}`],
    ...["-c", `user.email=${id}+${owner}@users.noreply.github.com`],
    ...["commit", "--quiet", ...message.flatMap((text) => ["-m", text])],
    ...["-m", "Co-authored-by: Codex <noreply@openai.com>"],
  );
  // Before the push, so that no pushed commit can be missing here.
  appendFileSync(pushedFile, inFolder("rev-parse", "HEAD"));
  return files;
}

/** Opens the pull request. */
function publish(issue, result, { work: branch, into }) {
  const { title, body } = formatPullRequest({
    ...{ result, into },
    issue: issue.number,
    builder: "Codex",
  });
  const files = commitChanges(title, `Closes #${issue.number}`);
  remoteGit(
    ...["-C", folder, "push", "--quiet"],
    overwriteRule(branch, `codex/issue-${issue.number}`),
    ...[REMOTE, `HEAD:refs/heads/${branch}`],
  );

  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, body);
  const labels = ["author:codex"];
  if (issue.labels.some(({ name }) => name === "needs-manual-test")) {
    labels.push("needs-manual-test");
  }
  const url = gh(
    ...["pr", "create", "--repo", repo, "--base", into, "--head", branch],
    ...["--title", title, "--body-file", bodyFile],
    ...labels.flatMap((label) => ["--label", label]),
  );
  const number = Number(url.trim().split("/").at(-1));
  appendFileSync(
    pullsFile,
    `${JSON.stringify({ number, issue: issue.number, work: branch, into })}\n`,
  );
  console.log(`Opened ${url.trim()} (${files.length} files)`);
  return number;
}

const editIssue = (number, ...args) =>
  gh("issue", "edit", String(number), "--repo", repo, ...args);

function askOwner(number, comment) {
  const file = join(home, "comment.md");
  writeFileSync(
    file,
    `${MARK}\n${formatIssueComment({ ...comment, builder: "Codex" })}`,
  );
  gh("issue", "comment", String(number), "--repo", repo, "--body-file", file);
  editIssue(number, "--add-label", "needs-owner");
}

function commentOnPull(number, body) {
  const file = join(home, "comment.md");
  writeFileSync(file, body);
  gh("pr", "comment", String(number), "--repo", repo, "--body-file", file);
}

/** Answers on a pull request, and leaves it to the owner. */
function handOver(number, body) {
  // The label first: without it, the next run would try again.
  gh(
    "pr",
    "edit",
    String(number),
    "--repo",
    repo,
    "--add-label",
    "needs-owner",
  );
  commentOnPull(number, body);
}

const formatFix = (comment) =>
  `${MARK}\n${formatFixComment({ ...comment, automatic: true, builder: "Codex" })}`;

const reviewerOf = ({ head }, settings) =>
  reviewerFor({ branch: head.ref, labels: ["author:codex"], settings })
    .reviewer;
const codexReviews = (pull, settings) => reviewerOf(pull, settings) === "Codex";

/** Asks Codex's GitHub connection for reviews it does not start by itself. */
function requestReviews(number, ...requests) {
  for (const request of requests) {
    commentOnPull(number, `${MARK}\n@codex ${request}`);
  }
}

/** Has Codex fix a pull request, and adds the fix to it. */
function fix({ pull, issueNumber, comments, threads, reasons, settings }) {
  const { number, head } = pull;
  const { issue, comments: earlier } = getRequest(issueNumber, settings);
  trustedCommit(gh, repo, pull.base.ref, settings);
  const base = copyProject(pull.base.ref, head.sha);
  inFolder("switch", "--quiet", "--detach", head.sha);
  const result = runCodex(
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
  console.log(`Codex answered: ${result.outcome}`);
  if (result.outcome !== "built") return handOver(number, formatFix(result));

  commitChanges(formatPullRequest({ result }).title);
  const now = getInRepo(`pulls/${number}`);
  if (
    now.state !== "open" ||
    now.head.sha !== head.sha ||
    now.base.ref !== pull.base.ref ||
    now.labels.some(({ name }) => name === "needs-owner") ||
    // The owner may have added the label, and someone else removed it again.
    doubtAbout(query(PULL_QUERY, number).pullRequest, owner)
  ) {
    throw new BuildError("The pull request changed while Codex was working.");
  }
  // Without --force, Git refuses if the branch moved in the meantime.
  remoteGit(
    ...["-C", folder, "push", "--quiet", REMOTE, `HEAD:refs/heads/${head.ref}`],
  );
  commentOnPull(number, formatFix({ outcome: "built", result }));
  if (codexReviews(pull, settings)) {
    requestReviews(number, "review", "security review");
  }
  console.log(`Fixed pull request ${number}.`);
}

/** Fixes the first pull request that needs it. Returns whether there was one. */
function fixOne(pulls, settings) {
  const usesAiTest = getInRepo("actions/workflows?per_page=100").workflows.some(
    ({ path }) => path === ".github/workflows/ai-test.yml",
  );
  for (const { number, issueNumber } of pulls) {
    const pull = getInRepo(`pulls/${number}`);
    const { pullRequest } = query(PULL_QUERY, number);
    const comments = readComments(pullRequest.comments.nodes, owner);
    const byCodex = codexReviews(pull, settings);
    // What Codex's reviews say only matters when Codex is the reviewer.
    const threads = byCodex
      ? readThreads(getThreads(gh, repo, number), owner)
      : [];
    const { action, reason, reasons, round } = decideCodexFix({
      ...{ pull, comments, threads },
      reviewer: reviewerOf(pull, settings),
      files: getAll(`repos/${repo}/pulls/${number}/files?per_page=100`).flatMap(
        ({ filename, previous_filename: old }) =>
          old ? [filename, old] : [filename],
      ),
      doubt: doubtAbout(pullRequest, owner),
      pushed: readLines(pushedFile),
      rounds: readLines(fixesFile).filter((line) => line === String(number))
        .length,
      checks: getChecks(getInRepo, pull.head.sha),
      aiTest: getAiTest(getInRepo, pull.head.sha),
      usesAiTest,
    });
    console.log(`Pull request ${number}: ${action} (${reason})`);
    if (action === "stop") {
      handOver(number, formatCodexStop({ reason, reasons }));
    }
    if (action !== "fix") continue;
    appendFileSync(fixesFile, `${number}\n`);
    commentOnPull(number, formatCodexRound({ round, reasons }));
    try {
      fix({ pull, issueNumber, comments, threads, reasons, settings });
    } catch (error) {
      handOver(
        number,
        formatFix({ outcome: "failed", message: failureMessage(error) }),
      );
      throw error;
    }
    return true;
  }
  return false;
}

function main() {
  const personal = personalInstructions(
    process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  );
  if (personal.length > 0) {
    throw new Error(
      `Codex would load your personal instructions, which could then end up in a public project. Move this file away first: ${personal[0]}`,
    );
  }

  const only = values.issue === undefined ? undefined : Number(values.issue);
  const settings = getSettings(gh, repo);
  const labels = startLabels(settings);
  const pulls = getAll(`repos/${repo}/pulls?state=open&per_page=100`);
  const records = readLines(pullsFile);
  const own = pulls
    .map((pull) => ({
      number: pull.number,
      issueNumber: codexIssueFor(pull, { repo, owner, records }),
    }))
    .filter(({ issueNumber }) => issueNumber);
  const wanted = own.filter(
    ({ issueNumber }) => only === undefined || issueNumber === only,
  );
  // One piece of work at a time, and finishing comes before starting.
  if (wanted.length > 0 && fixOne(wanted, settings)) return;

  const issue = pickIssue({
    // GitHub's own label filter wants every label at once, not any of them.
    issues: labels.flatMap((label) =>
      getAll(`repos/${repo}/issues?state=open&labels=${label}&per_page=100`),
    ),
    busy: own.map(({ issueNumber }) => issueNumber),
    ...{ owner, labels, only },
  });
  if (!issue) return console.log("Nothing to build.");

  console.log(`Building issue ${issue.number}: ${issue.title}`);
  // First, so a build that crashes is not started again and again.
  for (const { name } of issue.labels) {
    if ([...labels, "needs-owner"].includes(name)) {
      editIssue(issue.number, "--remove-label", name);
    }
  }
  try {
    const request = getRequest(issue.number, settings);
    const branches = branchesFor({
      settings,
      issue: request.issue,
      builder: "codex",
    });
    trustedCommit(gh, repo, branches.from, settings);
    trustedCommit(gh, repo, branches.into, settings);
    const { work } = branches;
    if (
      pulls.some(
        ({ head }) => head.ref === work && head.repo?.full_name === repo,
      ) ||
      (!branches.reusable && latestCommit(gh, repo, work))
    ) {
      throw new SettingsError(existingBranch(work));
    }
    copyProject(branches.from);
    const result = runCodex(formatTask({ ...request, owner, bot: SELF }));
    console.log(`Codex answered: ${result.outcome}`);
    if (result.outcome !== "built") return askOwner(issue.number, result);
    const number = publish(issue, result, branches);
    // Codex reviews the code of a new pull request by itself.
    if (codexReviews({ head: { ref: work } }, settings)) {
      requestReviews(number, "security review");
    }
  } catch (error) {
    askOwner(issue.number, {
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
