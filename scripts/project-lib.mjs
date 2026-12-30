// The project's settings, and what follows from them. No network access, so it can be tested.
// A project keeps them in .github/factory.yml, or .gitlab/factory.yml on GitLab, which
// no AI may change. A request can
// choose its own branches in a block that starts with ```factory.

export const SETTINGS_FILE = ".github/factory.yml";

/** An error whose message is for the owner to read. */
export class SettingsError extends Error {}

const AIS = ["claude", "codex"];
const BRANCHES = ["start_from", "branch_name", "merge_into"];
const CHOICES = { builder: AIS, reviewer: ["other", ...AIS] };

const isBranch = (name) =>
  name.length <= 100 &&
  /^[a-z0-9][\w./-]*$/i.test(name) &&
  !/\.\.|\/[./]|\.lock(\/|$)|[./]$/.test(name);

function checkValue(key, value, where) {
  const refuse = (why) => {
    throw new SettingsError(`In ${where}, "${key}" ${why}.`);
  };
  if (CHOICES[key]) {
    if (!CHOICES[key].includes(value)) {
      refuse(`must be one of: ${CHOICES[key].join(", ")}`);
    }
    return;
  }
  const sample =
    key === "branch_name"
      ? value.replace(/\{(number|name|builder)\}/g, "x")
      : value;
  if (!isBranch(sample)) refuse("is not a branch name the pipeline can use");
}

/** Reads "key: value" lines. Anything it does not know is an error, not a guess. */
function parseLines(text, keys, where) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const content = line.replace(/(^|\s)#.*$/, "").trim();
    if (!content) continue;
    const [, key, value] = /^(\w+):\s+(\S+)$/.exec(content) ?? [];
    if (!key || !keys.includes(key)) {
      throw new SettingsError(
        `In ${where}, only these can be set, each as "name: value": ${keys.join(", ")}.`,
      );
    }
    if (Object.hasOwn(values, key)) {
      throw new SettingsError(`In ${where}, "${key}" is there twice.`);
    }
    checkValue(key, value, where);
    values[key] = value;
  }
  return values;
}

/** The project's settings. An empty or missing file means the defaults. */
export function parseSettings(text, defaultBranch, file = SETTINGS_FILE) {
  const values = parseLines(text, [...BRANCHES, ...Object.keys(CHOICES)], file);
  if (values.branch_name && !values.branch_name.includes("{number}")) {
    throw new SettingsError(
      `In ${file}, "branch_name" needs {number}, so that every request gets its own branch.`,
    );
  }
  return {
    default_branch: defaultBranch,
    branch_name: "{builder}/issue-{number}",
    merge_into: defaultBranch,
    builder: "claude",
    reviewer: "other",
    ...values,
  };
}

const slug = (title) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "") || "change";

/**
 * The branches for one request: where the work starts, where it is done, and where it
 * goes once approved. The request's own choices win over the project's.
 */
export function branchesFor({ settings, issue, builder }) {
  const blocks = [
    ...(issue.body ?? "").matchAll(/^```factory[ \t]*\r?\n([\s\S]*?)^```/gm),
  ];
  if (blocks.length > 1) {
    throw new SettingsError("The request has more than one factory block.");
  }
  const own = parseLines(
    blocks[0]?.[1] ?? "",
    BRANCHES,
    "the request's factory block",
  );
  const into = own.merge_into ?? settings.merge_into;
  // Work for another branch starts there, unless the request says otherwise.
  const from =
    own.start_from ?? (own.merge_into ? into : (settings.start_from ?? into));
  const work = (own.branch_name ?? settings.branch_name)
    .replaceAll("{number}", issue.number)
    .replaceAll("{name}", slug(issue.title))
    .replaceAll("{builder}", builder);
  if ([from, into, settings.default_branch].includes(work)) {
    throw new SettingsError(
      `The work cannot be done directly on \`${work}\`. To add to that branch, set it as "merge_into" and leave "branch_name" out: the work then reaches it through a pull request.`,
    );
  }
  return {
    from,
    into,
    work,
    // Only names that the pipeline alone uses can be reused after a closed attempt.
    reusable: work === `${builder}/issue-${issue.number}`,
  };
}

export const existingBranch = (branch) =>
  `The branch \`${branch}\` already exists. Choose another "branch_name", or delete that branch. To add to it, set it as "merge_into" instead.`;

/**
 * How a new branch may be pushed. A left-over attempt under the pipeline's own name is
 * replaced; under any other name, Git refuses if the branch exists.
 */
export const overwriteRule = (branch, ownName) =>
  branch === ownName ? "--force" : `--force-with-lease=refs/heads/${branch}:`;

/** The issue a pull request says it closes. GitHub itself only links these for the default branch. */
export const linkedIssue = (body) =>
  Number(/^Closes #(\d+)\s*$/m.exec(body ?? "")?.[1]) || undefined;

/** The issues a pull request answers, from "gh pr view". */
export function requestedIn({ body, closingIssuesReferences: linked }) {
  const numbers = linked.map(({ number }) => number);
  const own = linkedIssue(body);
  return numbers.length > 0 || !own ? numbers : [own];
}

const NAMES = { claude: "Claude", codex: "Codex" };

/**
 * Which AI wrote a pull request on GitHub. Anyone who can write to the project can change
 * its labels, so they only count where neither the bot's account nor the commits tell.
 */
export function authorOf({ byBot, commits, branch, labels }) {
  // Only Claude builds as the pipeline's bot.
  if (byBot) return "claude";
  const helped = (name) =>
    commits.some((message) =>
      new RegExp(`^co-authored-by: ${name}\\b`, "im").test(message),
    );
  if (helped("codex")) return "codex";
  if (helped("claude")) return "claude";
  return labels.includes("author:codex") || branch.startsWith("codex/")
    ? "codex"
    : "claude";
}

/** Who reviews what an AI wrote. */
export function reviewerFor({ author, settings }) {
  const other = author === "codex" ? "claude" : "codex";
  const reviewer = settings.reviewer === "other" ? other : settings.reviewer;
  return { reviewer: NAMES[reviewer], sameAi: reviewer === author };
}

/**
 * Whether GitHub's rules let nothing reach a branch without someone else's approval of
 * its latest version. GitHub applies all of a branch's rules together.
 */
export function isReviewed(rules) {
  const all = rules
    .filter(({ type }) => type === "pull_request")
    .map(({ parameters }) => parameters ?? {});
  return (
    all.some((rule) => rule.required_approving_review_count > 0) &&
    all.some(
      (rule) =>
        rule.dismiss_stale_reviews_on_push || rule.require_last_push_approval,
    )
  );
}

/** Whether the pipeline looks after a pull request, judging by where it goes. */
export const isCovered = ({ base, labels }, settings) =>
  [settings.default_branch, settings.merge_into].includes(base.ref) ||
  labels.some(({ name }) => /^author:(claude|codex)$/.test(name));

/**
 * The open pull request with this number, or else with this latest commit, if the
 * pipeline looks after it. A review or test result belongs to a commit, so two pull
 * requests from this repository may not share one: the result could be about the other.
 */
export function findPull(pulls, { repo, settings, number, head }) {
  const own = pulls.filter((pull) => pull.head.repo?.full_name === repo);
  const pull = own.find(
    (candidate) =>
      isCovered(candidate, settings) &&
      (number ? candidate.number === number : candidate.head.sha === head),
  );
  const same = own.filter(({ head: { sha } }) => sha === pull?.head.sha);
  if (same.length > 1) {
    throw new Error(
      `Pull requests ${same.map((one) => one.number).join(" and ")} have the same latest commit. Close one of them, or add a commit to it.`,
    );
  }
  return pull;
}
