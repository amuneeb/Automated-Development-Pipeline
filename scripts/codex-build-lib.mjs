// Decisions for building with Codex on the owner's computer. No network access, so it can be tested.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { SettingsError } from "./project-lib.mjs";

export const LABEL = "build:codex";

/** Labels that start a build with Codex. "build" means the project's own builder. */
export const startLabels = ({ builder }) =>
  builder === "codex" ? [LABEL, "build"] : [LABEL];

/** Labels that change what Codex should do. */
const KNOWN_LABELS = [LABEL, "architecture", "needs-manual-test"];

/** Marks this program's comments. It posts as the owner, but they are not the owner's words. */
export const MARK = "<!-- pipeline:codex-build -->";

/** This program, as the author of a comment. No GitHub account can have a name with a space. */
export const SELF = "this program";

/** An error whose message is safe to post on a public issue. */
export class BuildError extends Error {}

/** The oldest request that is ready to build, or undefined. */
export function pickIssue({ issues, owner, labels: wanted, busy, only }) {
  return issues
    .filter(
      ({ number, state, user, labels, pull_request }) =>
        !pull_request &&
        state === "open" &&
        // Someone else's text could hide instructions from the owner.
        user.login === owner &&
        labels.some(({ name }) => wanted.includes(name)) &&
        !busy.includes(number) &&
        (only === undefined || number === only),
    )
    .sort((a, b) => a.number - b.number)[0];
}

/** Everything that shows who wrote a request, read together with its text. */
export const REQUEST_QUERY = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        number
        title
        body
        author { login }
        labels(first: 100) { nodes { name } }
        userContentEdits(first: 100) { totalCount nodes { editor { login } } }
        timelineItems(last: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
          totalCount
          nodes {
            __typename
            ... on LabeledEvent { actor { login } label { name } }
            ... on RenamedTitleEvent { actor { login } }
          }
        }
        comments(last: 100) {
          nodes {
            body
            author { login }
            userContentEdits(first: 100) { totalCount nodes { editor { login } } }
          }
        }
      }
    }
  }`;

/** Whether the owner made every edit. Collaborators can edit the owner's own text. */
export const onlyEditedBy = (owner, { totalCount, nodes }) =>
  totalCount === nodes.length &&
  nodes.every(({ editor }) => editor?.login === owner);

/**
 * The request as Codex reads it. Throws unless the owner alone wrote, edited, and
 * labelled it. Comments someone else wrote or edited are left out.
 *
 * This program comments as the owner, so its mark tells its comments apart. Otherwise
 * Codex's own proposal would read as the owner's approval.
 */
export function readRequest(issue, owner, wanted = [LABEL]) {
  const { totalCount, nodes: events } = issue.timelineItems;
  const label = events.findLast((event) => wanted.includes(event.label?.name));
  const own =
    issue.author?.login === owner &&
    onlyEditedBy(owner, issue.userContentEdits) &&
    label?.actor?.login === owner &&
    totalCount === events.length &&
    events
      .filter((event) => event.__typename === "RenamedTitleEvent")
      .every(({ actor }) => actor?.login === owner);
  if (!own) {
    throw new BuildError(
      "Someone other than the owner wrote, edited, or labelled this issue, so Codex did not start. The owner can copy the request into a new issue.",
    );
  }
  return {
    issue: {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      // Collaborators can make labels, so only the names Codex knows get through.
      labels: issue.labels.nodes
        .map(({ name }) => name)
        .filter((name) => KNOWN_LABELS.includes(name)),
    },
    comments: issue.comments.nodes
      .filter(
        ({ author, userContentEdits }) =>
          author?.login === owner && onlyEditedBy(owner, userContentEdits),
      )
      .map(({ body }) => ({
        author: body.startsWith(MARK) ? SELF : owner,
        body,
      })),
  };
}

/**
 * What Codex's commands may touch: the project, a temporary folder of its own, and the
 * system's programs. They cannot read anything else on the owner's computer. Git's files stay read-only,
 * because this program runs Git in the same folder afterwards.
 */
const permissions = (access) => [
  'default_permissions="factory"',
  `permissions.factory.filesystem={":minimal"="read",":tmpdir"="write",":workspace_roots"={"."="${access}",".git"="read"}}`,
  "permissions.factory.network.enabled=false",
];

/**
 * Codex can edit the project and run its commands, and nothing else: no network, no
 * web, no plugins, and none of the owner's own settings or saved permissions. This
 * program does everything that needs GitHub.
 */
export const codexArguments = ({
  folder,
  schema,
  answer,
  readOnly = false,
}) => [
  "exec",
  "--ignore-user-config",
  "--ignore-rules",
  "--ephemeral",
  ...["--web-search", "disabled"],
  ...["--disable", "apps"],
  ...["--disable", "plugins"],
  ...["-c", 'approval_policy="never"'],
  ...["-c", 'windows.sandbox="mxc"'],
  // The owner's own skills could be private, and this text can end up in public.
  ...["-c", "skills.include_instructions=false"],
  ...permissions(readOnly ? "read" : "write").flatMap((setting) => [
    "-c",
    setting,
  ]),
  ...["--cd", folder],
  ...["--output-schema", schema],
  ...["--output-last-message", answer],
  "-",
];

/** What the issue says about a failure. Other errors can hold details of the owner's computer. */
export const failureMessage = (error) =>
  error instanceof BuildError || error instanceof SettingsError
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

/**
 * The owner's instructions for all their projects. Codex always loads them, with no
 * way to turn that off, so a build must not start while they are there.
 */
export const personalInstructions = (codexHome) =>
  ["AGENTS.md", "AGENTS.override.md"]
    .map((name) => join(codexHome, name))
    .filter((path) => existsSync(path));

/**
 * Installs the project's packages with the real npm and Git, by their full paths. By
 * name, Windows would first look for them among the project's own files. Setup scripts
 * that packages bring are off, because they would run outside the sandbox.
 */
export function installArguments({ node, gitPath, exists = existsSync }) {
  const npm = [
    join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
    join(
      dirname(node),
      "..",
      "lib",
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    ),
  ].find((path) => exists(path));
  if (!npm) throw new BuildError("npm is not installed next to Node.");
  return [
    ...[npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
    `--git=${gitPath}`,
  ];
}

/**
 * Packages that would not come from a web address or from inside the project. npm
 * could copy the owner's other files in with them.
 */
export const outsidePackages = ({ packages = {} }) =>
  Object.entries(packages)
    .filter(([path, { resolved }]) => {
      const inProject = (place) =>
        !/^([a-z][\w+.-]*:|[\\/])/i.test(place) &&
        !place.split(/[\\/]/).includes("..");
      return (
        !inProject(path) ||
        (resolved !== undefined &&
          !resolved.startsWith("https://") &&
          !inProject(resolved))
      );
    })
    .map(([path]) => path);

/** What programs need to run. Anything else could be a secret, whatever its name. */
const ALLOWED_VARIABLES = new Set([
  ...["PATH", "PATHEXT", "SHELL", "COMSPEC", "PSMODULEPATH", "TERM", "OS"],
  ...["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "PROGRAMDATA", "ALLUSERSPROFILE"],
  ...["PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432"],
  ...["COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432"],
  ...["HOME", "HOMEDRIVE", "HOMEPATH", "USERPROFILE", "PUBLIC"],
  ...["APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"],
  ...["USER", "USERNAME", "LOGNAME", "LANG", "LC_ALL"],
  ...["NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"],
  // Where Codex and the GitHub CLI keep their sign-ins, if the owner moved them.
  ...["CODEX_HOME", "GH_CONFIG_DIR"],
]);

/** The environment for every program this one starts. */
export const safeEnvironment = (env) =>
  Object.fromEntries(
    Object.entries(env).filter(([name]) =>
      ALLOWED_VARIABLES.has(name.toUpperCase()),
    ),
  );

/**
 * Changed files that are links, or reached through one. Codex could point a link at
 * the owner's private files, and on Windows Git would then publish what it leads to.
 */
export function linkedFiles(folder, files) {
  const root = realpathSync(folder);
  return files.filter((file) => {
    const parts = file.split("/");
    return parts.some((_, index) => {
      const path = join(root, ...parts.slice(0, index + 1));
      return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
    });
  });
}
