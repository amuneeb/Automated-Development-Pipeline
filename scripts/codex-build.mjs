// Builds the owner's oldest "build:codex" issue with Codex, on the owner's computer.
// Usage: node codex-build.mjs OWNER/REPO [--issue NUMBER]
// Codex only edits files. This program commits them and opens the pull request.
import { execFileSync } from "node:child_process";
import {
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
  formatIssueComment,
  formatPullRequest,
  formatTask,
  parseResult,
  protectedFiles,
} from "./ai-build-lib.mjs";
import {
  BuildError,
  codexArguments,
  codexBranch,
  failureMessage,
  hideHome,
  installArguments,
  LABEL,
  linkedFiles,
  MARK,
  outsidePackages,
  personalInstructions,
  pickIssue,
  readRequest,
  REQUEST_QUERY,
  safeEnvironment,
  SELF,
} from "./codex-build-lib.mjs";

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
function getRequest(number) {
  const [, name] = repo.split("/");
  const { data } = JSON.parse(
    gh(
      ...["api", "graphql", "-f", `query=${REQUEST_QUERY}`],
      ...["-f", `owner=${owner}`, "-f", `name=${name}`],
      ...["-F", `number=${number}`],
    ),
  );
  return readRequest(data.repository.issue, owner);
}

/** Has Codex do the work in a new copy of the project. Returns its answer. */
function build(request) {
  for (const path of [folder, temporary]) {
    rmSync(path, { recursive: true, force: true, maxRetries: 5 });
  }
  mkdirSync(temporary);
  remoteGit("clone", "--quiet", "--branch", "main", REMOTE, folder);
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

  mkdirSync(join(folder, ".pipeline"));
  writeFileSync(
    join(folder, ".pipeline", "issue.md"),
    formatTask({ ...request, owner, bot: SELF }),
  );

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

/** Commits what Codex changed and opens the pull request. */
function publish(issue, result) {
  rmSync(join(folder, ".pipeline"), { recursive: true, force: true });
  const inFolder = (...args) => git(["-C", folder, ...args]);
  inFolder("add", "--all");
  const files = inFolder(
    ...["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"],
  )
    .split("\0")
    .filter(Boolean);
  if (files.length === 0) {
    throw new BuildError(
      "Codex reported a finished build but changed nothing.",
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

  const { title, body } = formatPullRequest({
    result,
    issue: issue.number,
    builder: "Codex",
  });
  const branch = codexBranch(issue.number);
  const { id } = get(`users/${owner}`);
  inFolder(
    ...["-c", `user.name=${owner}`],
    ...["-c", `user.email=${id}+${owner}@users.noreply.github.com`],
    ...["commit", "--quiet", "-m", title, "-m", `Closes #${issue.number}`],
    ...["-m", "Co-authored-by: Codex <noreply@openai.com>"],
  );
  // An earlier branch for this issue has no open pull request; main checked.
  remoteGit(
    ...["-C", folder, "push", "--quiet", "--force"],
    ...[REMOTE, `HEAD:refs/heads/${branch}`],
  );

  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, body);
  const labels = ["author:codex"];
  if (issue.labels.some(({ name }) => name === "needs-manual-test")) {
    labels.push("needs-manual-test");
  }
  const url = gh(
    ...["pr", "create", "--repo", repo, "--base", "main", "--head", branch],
    ...["--title", title, "--body-file", bodyFile],
    ...labels.flatMap((label) => ["--label", label]),
  );
  console.log(`Opened ${url.trim()} (${files.length} files)`);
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

function main() {
  const personal = personalInstructions(
    process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  );
  if (personal.length > 0) {
    throw new Error(
      `Codex would load your personal instructions, which could then end up in a public project. Move this file away first: ${personal[0]}`,
    );
  }

  const issue = pickIssue({
    issues: getAll(
      `repos/${repo}/issues?state=open&labels=${LABEL}&per_page=100`,
    ),
    owner,
    openBranches: getAll(`repos/${repo}/pulls?state=open&per_page=100`)
      .filter(({ head }) => head.repo?.full_name === repo)
      .map(({ head }) => head.ref),
    only: values.issue === undefined ? undefined : Number(values.issue),
  });
  if (!issue) return console.log("Nothing to build.");

  console.log(`Building issue ${issue.number}: ${issue.title}`);
  // First, so a build that crashes is not started again and again.
  for (const { name } of issue.labels) {
    if ([LABEL, "needs-owner"].includes(name)) {
      editIssue(issue.number, "--remove-label", name);
    }
  }
  try {
    const result = build(getRequest(issue.number));
    console.log(`Codex answered: ${result.outcome}`);
    if (result.outcome === "built") publish(issue, result);
    else askOwner(issue.number, result);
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
