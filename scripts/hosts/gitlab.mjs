// What the local program needs from GitLab, through GitLab's own command line program,
// glab. It has the same functions as github.mjs.
import { parseSettings, SettingsError } from "../project-lib.mjs";
import {
  checkProtection,
  doubtAbout,
  isFailure,
  readChecks,
  readLog,
  readNotes,
  readRequest,
  SETTINGS_FILE,
  toIssue,
  toPull,
} from "./gitlab-lib.mjs";

const PAGE = 100;

/** "run" starts a program, with text to read if any, and returns what it prints. */
export function connect({ host, repo, run, env }) {
  const project = `projects/${encodeURIComponent(repo)}`;
  const glab = (args, input) =>
    run("glab", ["api", "--hostname", host, ...args], env, input);
  const get = (path) => JSON.parse(glab([path]));
  const inProject = (path) => get(`${project}/${path}`);
  function getAll(path) {
    const found = [];
    for (let page = 1; ; page += 1) {
      const next = inProject(
        `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`,
      );
      found.push(...next);
      if (next.length < PAGE) return found;
    }
  }
  const send = (method, path, body) =>
    JSON.parse(
      glab(
        [
          ...["--method", method, "--input", "-"],
          ...["--header", "Content-Type: application/json"],
          `${project}/${path}`,
        ],
        JSON.stringify(body),
      ),
    );
  /** Undefined if GitLab has no such thing. */
  function optional(read) {
    try {
      return read();
    } catch (error) {
      if (/HTTP 404/.test(`${error.stderr ?? ""}`)) return undefined;
      throw error;
    }
  }

  // The owner is whoever is signed in here, because a group can own the project.
  const { id, username: owner, name, commit_email: email } = get("user");
  const kinds = { issue: "issues", pr: "merge_requests" };
  const labelEvents = (kind, number) =>
    getAll(`${kinds[kind]}/${number}/resource_label_events`);
  const notes = (kind, number) =>
    getAll(`${kinds[kind]}/${number}/notes?sort=asc&order_by=created_at`);
  const latestCommit = (branch) =>
    optional(() =>
      inProject(`repository/branches/${encodeURIComponent(branch)}`),
    )?.commit.id;

  return {
    owner,
    reviewsItself: false,
    remote: `https://${host}/${repo}.git`,
    gitEnv: { ...env, GIT_TERMINAL_PROMPT: "0" },
    credentialHelper: "!glab auth git-credential",
    author: () => ({
      name,
      email: email || `${id}-${owner}@users.noreply.${host}`,
    }),

    getSettings() {
      const { default_branch: branch } = get(project);
      const file = encodeURIComponent(SETTINGS_FILE);
      const text = optional(() =>
        glab([
          `${project}/repository/files/${file}/raw?ref=${encodeURIComponent(branch)}`,
        ]),
      );
      return parseSettings(text ?? "", branch, SETTINGS_FILE);
    },
    latestCommit,
    trustedCommit(branch, settings) {
      const commit = latestCommit(branch);
      if (!commit) {
        throw new SettingsError(`There is no branch \`${branch}\` on GitLab.`);
      }
      if (branch !== settings.default_branch) {
        checkProtection(getAll("protected_branches"), branch, {
          ownerId: id,
          members: getAll("members/all"),
        });
      }
      return commit;
    },

    issues: (labels) =>
      labels.flatMap((label) =>
        getAll(
          `issues?state=opened&labels=${encodeURIComponent(label)}&scope=all`,
        ).map(toIssue),
      ),
    request: (number, labels) =>
      readRequest({
        // Read before its history, so a later change is seen there.
        issue: inProject(`issues/${number}`),
        notes: notes("issue", number),
        events: labelEvents("issue", number),
        ...{ owner, labels },
      }),

    pulls: () =>
      getAll("merge_requests?state=opened&scope=all").map((change) =>
        toPull(change, repo),
      ),
    pull: (number) => toPull(inProject(`merge_requests/${number}`), repo),
    discussion: (number) => ({
      comments: readNotes(notes("pr", number), owner),
      doubt: doubtAbout(labelEvents("pr", number), owner),
    }),
    threads: () => [],
    files: (number) =>
      getAll(`merge_requests/${number}/diffs`).flatMap(
        ({ old_path: old, new_path: path }) =>
          old === path ? [path] : [path, old],
      ),
    checks: ({ head, pipeline }) =>
      readChecks(pipeline, head.sha, () =>
        getAll(`pipelines/${pipeline.id}/jobs`),
      ),
    /** What the failed checks printed, for a builder that cannot run them. */
    failureLog: ({ pipeline }) =>
      getAll(`pipelines/${pipeline.id}/jobs`)
        .filter(isFailure)
        .slice(0, 3)
        .map(
          ({ id: job, name: check }) =>
            `Check "${check}":\n\n${readLog(glab([`${project}/jobs/${job}/trace`]))}`,
        )
        .join("\n\n"),
    aiTest: () => undefined,
    usesAiTest: () => false,

    openPull: ({ title, body, labels, work, into }) =>
      send("POST", "merge_requests", {
        ...{ title, description: body, labels: labels.join(",") },
        ...{ source_branch: work, target_branch: into },
        remove_source_branch: true,
      }).web_url,
    comment: (kind, number, _, body) =>
      send("POST", `${kinds[kind]}/${number}/notes`, { body }),
    addLabel: (kind, number, label) =>
      send("PUT", `${kinds[kind]}/${number}`, { add_labels: label }),
    removeLabel: (kind, number, label) =>
      send("PUT", `${kinds[kind]}/${number}`, { remove_labels: label }),
  };
}
