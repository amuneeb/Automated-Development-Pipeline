// Decisions for building with Codex on the owner's computer. No network access, so it can be tested.

export const LABEL = "build:codex";

/** Marks this program's comments. It posts as the owner, but they are not the owner's words. */
export const MARK = "<!-- pipeline:codex-build -->";

/** This program, as the author of a comment. No GitHub account can have a name with a space. */
export const SELF = "this program";

export const codexBranch = (issue) => `codex/issue-${issue}`;

/** The oldest request that is ready to build, or undefined. */
export function pickIssue({ issues, owner, openBranches, only }) {
  return issues
    .filter(
      ({ number, state, user, labels, pull_request }) =>
        !pull_request &&
        state === "open" &&
        // Someone else's text could hide instructions from the owner.
        user.login === owner &&
        labels.some(({ name }) => name === LABEL) &&
        !openBranches.includes(codexBranch(number)) &&
        (only === undefined || number === only),
    )
    .sort((a, b) => a.number - b.number)[0];
}

/**
 * Comments with their real author, so Codex's own proposal never reads as the owner's
 * approval. Anyone can type the mark, so it only counts in a comment by the owner.
 */
export const readComments = ({ comments, owner }) =>
  comments.map(({ user, body }) => ({
    author:
      user?.login === owner && body?.startsWith(MARK) ? SELF : user?.login,
    body: body ?? "",
  }));

/**
 * Codex can edit files in its folder and run commands there, and nothing else: no
 * network, no web, no plugins, and none of the owner's own settings or saved
 * permissions. This program does everything that needs GitHub.
 */
export const codexArguments = ({ folder, schema, answer }) => [
  "exec",
  "--ignore-user-config",
  "--ignore-rules",
  "--ephemeral",
  ...["--sandbox", "workspace-write"],
  ...["--web-search", "disabled"],
  ...["--disable", "apps"],
  ...["--disable", "plugins"],
  ...["-c", 'approval_policy="never"'],
  ...["-c", 'windows.sandbox="elevated"'],
  ...["-c", "sandbox_workspace_write.network_access=false"],
  ...["--cd", folder],
  ...["--output-schema", schema],
  ...["--output-last-message", answer],
  "-",
];

/** An error whose message is safe to post on a public issue. */
export class BuildError extends Error {}

/** What the issue says about a failure. Other errors can hold details of the owner's computer. */
export const failureMessage = (error) =>
  error instanceof BuildError
    ? error.message
    : "Something went wrong on the owner's computer. The program's output there says what.";

/** Codex's answer without the path of the owner's home folder, which often holds their name. */
export function hideHome(text, home) {
  const parts = home
    .split(/[\\/]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // The answer is JSON, so each backslash in a path is written twice.
  return text.replace(new RegExp(parts.join("[\\\\/]+"), "gi"), "~");
}

/** The environment for Codex and the project's own commands, without anything that looks like a secret. */
export const safeEnvironment = (env) =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !/TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY/i.test(name),
    ),
  );
