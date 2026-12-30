// Turns GitLab's answers into the shapes the rest of the pipeline knows. No network
// access, so it can be tested.
import { BuildError, MARK, SELF } from "../codex-build-lib.mjs";
import { SettingsError } from "../project-lib.mjs";

export const SETTINGS_FILE = ".gitlab/factory.yml";

const state = (name) => (name === "opened" ? "open" : name);
const names = (labels) => labels.map((name) => ({ name }));

export const toIssue = ({ iid, title, description, author, ...issue }) => ({
  number: iid,
  title,
  body: description ?? "",
  state: state(issue.state),
  user: { login: author.username },
  labels: names(issue.labels),
});

/** A merge request, as a pull request. "repo" is the project's own name. */
export const toPull = (change, repo) => ({
  number: change.iid,
  title: change.title,
  body: change.description ?? "",
  state: state(change.state),
  draft: change.draft,
  user: { login: change.author.username },
  labels: names(change.labels),
  base: { ref: change.target_branch },
  head: {
    ref: change.source_branch,
    sha: change.sha,
    repo:
      change.source_project_id === change.target_project_id
        ? { full_name: repo }
        : null,
  },
  pipeline: change.head_pipeline,
});

/**
 * The comments the owner or this program wrote. GitLab lets maintainers edit anyone's
 * comments and does not say who did, so edited ones are left out.
 */
export const readNotes = (notes, owner) =>
  notes
    .filter(
      ({ system, author, created_at: created, updated_at: updated }) =>
        !system && author.username === owner && created === updated,
    )
    .map(({ body }) => ({
      author: body.startsWith(MARK) ? SELF : owner,
      body,
    }));

const KNOWN_LABELS = ["architecture", "needs-manual-test"];

/**
 * The request as the builder reads it. Throws unless the owner alone wrote, edited, and
 * labelled it. GitLab notes every change to an issue, and links to it from elsewhere.
 * Any other note about someone else stops the build, since it could be a new text.
 */
export function readRequest({ issue, notes, events, owner, labels }) {
  const label = events.findLast(
    (event) => event.action === "add" && labels.includes(event.label?.name),
  );
  const changedByOthers = notes.some(
    ({ system, author, body }) =>
      system && author.username !== owner && !/^mentioned in /.test(body),
  );
  if (
    issue.author.username !== owner ||
    label?.user?.username !== owner ||
    changedByOthers
  ) {
    throw new BuildError(
      "Someone other than the owner wrote, changed, or labelled this issue, so the build did not start. The owner can copy the request into a new issue.",
    );
  }
  return {
    issue: {
      number: issue.iid,
      title: issue.title,
      body: issue.description ?? "",
      labels: issue.labels.filter((name) =>
        [...labels, ...KNOWN_LABELS].includes(name),
      ),
    },
    comments: readNotes(notes, owner),
  };
}

/** Only the owner may take a merge request back from "needs-owner". */
export const doubtAbout = (events, owner) =>
  events.some(
    ({ action, label, user }) =>
      action === "remove" &&
      label?.name === "needs-owner" &&
      user?.username !== owner,
  )
    ? "someone else removed the owner's label"
    : undefined;

export const isFailure = ({ status, allow_failure: allowed }) =>
  status === "failed" && !allowed;

const LOG_LIMIT = 10_000;

/** The end of a check's log, where the errors are, without GitLab's own marks. */
export const readLog = (text) =>
  text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z \d\d[OE][ +]/, "")
        .replace(/\x1b\[[\d;]*[A-Za-z]/g, "")
        .replace(/.*\r(?=.)/, "")
        .trimEnd(),
    )
    .filter((line) => !/^section_(start|end):/.test(line))
    .join("\n")
    .trim()
    .slice(-LOG_LIMIT);

/** The result of the checks on a commit, or undefined while there is none. */
export function readChecks(pipeline, head, jobs) {
  if (pipeline?.sha !== head) return undefined;
  if (pipeline.status === "success") return { passed: true, failedSteps: [] };
  // Stopped by hand or waiting for a person, so it says nothing about the code.
  if (pipeline.status !== "failed") return undefined;
  const failedSteps = jobs()
    .filter(isFailure)
    .map(({ name }) => name);
  // GitLab could not start the checks, for example because the account is not verified.
  // Only the owner can solve that, so it must not start a fix.
  if (failedSteps.length === 0) return undefined;
  return { passed: false, failedSteps };
}

const matches = (pattern, branch) =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  ).test(branch);

/**
 * Throws unless a branch can only change through a merge request that the owner merges.
 * GitLab's free plan cannot require an approval, so whoever may merge could let in their
 * own change. When several rules cover the branch, GitLab's documentation does not say
 * which wins, so all of them must do this.
 */
export function checkProtection(rules, branch, { ownerId, members }) {
  const alone = !members.some(
    ({ id, access_level: level }) => id !== ownerId && level >= 40,
  );
  const onlyOwner = ({
    access_level: level,
    user_id: user,
    group_id: group,
  }) =>
    user ? user === ownerId : !group && (level === 0 || (level >= 40 && alone));
  const own = rules.filter(({ name }) => matches(name, branch));
  const closed = ({
    push_access_levels: push,
    merge_access_levels: merge,
    allow_force_push: force,
  }) =>
    !force &&
    push.length > 0 &&
    push.every(({ access_level: level }) => level === 0) &&
    merge.every(onlyOwner);
  if (own.length === 0 || !own.every(closed)) {
    throw new SettingsError(
      `Someone else could change \`${branch}\` without a review. In GitLab, under Settings, Repository, Protected branches, protect it with "Allowed to push and merge" set to "No one" and "Allowed to merge" set to "Maintainers", and make sure that nobody else is a maintainer or owner of the project.`,
    );
  }
}
