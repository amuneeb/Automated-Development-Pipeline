// What the local program needs from GitHub. Every host has the same functions, and
// answers in the same shapes, so that nothing else depends on where a project is.
import { getAiTest, getChecks } from "../checks.mjs";
import { readRequest, REQUEST_QUERY } from "../codex-build-lib.mjs";
import {
  doubtAbout,
  PULL_QUERY,
  readComments,
  readThreads,
} from "../codex-fix-lib.mjs";
import { getSettings, latestCommit, trustedCommit } from "../project.mjs";
import { getThreads } from "../review-threads.mjs";

/** "run" starts a program and returns what it prints. */
export function connect({ repo, run, env }) {
  const [owner, name] = repo.split("/");
  const token = run("gh", ["auth", "token", "--user", owner], env).trim();
  const ownEnv = { ...env, GH_TOKEN: token, GIT_TERMINAL_PROMPT: "0" };
  const gh = (...args) => run("gh", args, ownEnv);
  const get = (path) => JSON.parse(gh("api", path));
  const getAll = (path) =>
    JSON.parse(gh("api", "--paginate", "--slurp", path)).flat();
  const getInRepo = (path) => get(`repos/${repo}/${path}`);
  const query = (text, number) =>
    JSON.parse(
      gh(
        ...["api", "graphql", "-f", `query=${text}`],
        ...["-f", `owner=${owner}`, "-f", `name=${name}`],
        ...["-F", `number=${number}`],
      ),
    ).data.repository;

  return {
    owner,
    /** Whether AIs review in the project's own workflows, or on this computer. */
    reviewsItself: true,
    remote: `https://github.com/${repo}.git`,
    gitEnv: ownEnv,
    credentialHelper: "!gh auth git-credential",
    author() {
      const { id } = get(`users/${owner}`);
      return { name: owner, email: `${id}+${owner}@users.noreply.github.com` };
    },

    getSettings: () => getSettings(gh, repo),
    latestCommit: (branch) => latestCommit(gh, repo, branch),
    trustedCommit: (branch, settings) =>
      trustedCommit(gh, repo, branch, settings),

    // GitHub's own label filter wants every label at once, not any of them.
    issues: (labels) =>
      labels.flatMap((label) =>
        getAll(`repos/${repo}/issues?state=open&labels=${label}&per_page=100`),
      ),
    /** The owner's request, read in one go so nobody can change it after the check. */
    request: (number, labels) =>
      readRequest(query(REQUEST_QUERY, number).issue, owner, labels),

    pulls: () => getAll(`repos/${repo}/pulls?state=open&per_page=100`),
    pull: (number) => getInRepo(`pulls/${number}`),
    /** Who said what, and why the pull request should be left alone, if it should. */
    discussion(number) {
      const { pullRequest } = query(PULL_QUERY, number);
      return {
        comments: readComments(pullRequest.comments.nodes, owner),
        doubt: doubtAbout(pullRequest, owner),
      };
    },
    threads: (number) => readThreads(getThreads(gh, repo, number), owner),
    files: (number) =>
      getAll(`repos/${repo}/pulls/${number}/files?per_page=100`).flatMap(
        ({ filename, previous_filename: old }) =>
          old ? [filename, old] : [filename],
      ),
    checks: ({ head }) => getChecks(getInRepo, head.sha),
    // Only Codex fixes here, and it runs the checks itself.
    failureLog: () => "",
    aiTest: ({ head }) => getAiTest(getInRepo, head.sha),
    usesAiTest: () =>
      getInRepo("actions/workflows?per_page=100").workflows.some(
        ({ path }) => path === ".github/workflows/ai-test.yml",
      ),

    /** Opens a pull request, and returns its address. */
    openPull: ({ title, bodyFile, labels, work, into }) =>
      gh(
        ...["pr", "create", "--repo", repo, "--base", into, "--head", work],
        ...["--title", title, "--body-file", bodyFile],
        ...labels.flatMap((label) => ["--label", label]),
      ).trim(),
    /** "kind" is "issue" or "pr". */
    comment: (kind, number, file) =>
      gh(kind, "comment", `${number}`, "--repo", repo, "--body-file", file),
    addLabel: (kind, number, label) =>
      gh(kind, "edit", `${number}`, "--repo", repo, "--add-label", label),
    removeLabel: (kind, number, label) =>
      gh(kind, "edit", `${number}`, "--repo", repo, "--remove-label", label),
  };
}
