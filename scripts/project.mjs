// Reads a project's settings and branches from GitHub.
import {
  isReviewed,
  parseSettings,
  SETTINGS_FILE,
  SettingsError,
} from "./project-lib.mjs";

/** Undefined if GitHub has no such thing. "gh" runs the GitHub CLI. */
function optional(gh, ...args) {
  try {
    return gh("api", ...args);
  } catch (error) {
    if (/HTTP 404/.test(`${error.message}${error.stderr ?? ""}`)) return;
    throw error;
  }
}

/** The settings on the default branch, whatever a pull request says. */
export function getSettings(gh, repo) {
  const branch = JSON.parse(gh("api", `repos/${repo}`)).default_branch;
  const text = optional(
    gh,
    ...["-H", "Accept: application/vnd.github.raw+json"],
    `repos/${repo}/contents/${SETTINGS_FILE}?ref=${encodeURIComponent(branch)}`,
  );
  return parseSettings(text ?? "", branch);
}

/** The latest commit of a branch, or undefined if there is no such branch. */
export function latestCommit(gh, repo, branch) {
  const found = optional(
    gh,
    `repos/${repo}/branches/${encodeURIComponent(branch)}`,
  );
  return found && JSON.parse(found).commit.sha;
}

/**
 * The latest commit of a branch the pipeline builds on or sends work to. Its code runs
 * near the owner's keys or on their computer, so nobody may push to it unreviewed.
 */
export function trustedCommit(gh, repo, branch, settings) {
  const commit = latestCommit(gh, repo, branch);
  if (!commit) {
    throw new SettingsError(`There is no branch \`${branch}\` on GitHub.`);
  }
  if (branch === settings.default_branch) return commit;
  const rules = JSON.parse(
    gh("api", `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`),
  );
  if (!isReviewed(rules)) {
    throw new SettingsError(
      `Someone could change \`${branch}\` without a review. Give it a ruleset on GitHub that requires a pull request, at least one approval, and a new approval after each push.`,
    );
  }
  return commit;
}
