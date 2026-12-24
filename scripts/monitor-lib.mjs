// Decisions and wording for the site monitor. No network access, so it can be tested.

const BOT = "github-actions[bot]";
const marker = (kind) => `<!-- monitor:${kind} -->`;

const TITLES = {
  site: "The live site is not working properly",
  release: "The latest release failed",
  drill: "Practice: the monitor found a pretend outage",
};

/** Addresses in the sitemap. The site is broken if this is empty. */
export function pagesIn(sitemap) {
  return [...sitemap.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map(
    ([, address]) => address,
  );
}

/** What is wrong with a page, or null. */
export function pageProblem({ url, status, body, error }) {
  if (error) return `${url} could not be reached (${error})`;
  if (status !== 200) return `${url} answered with error ${status}`;
  if (!/<h1[\s>]/i.test(body)) return `${url} loaded without its main heading`;
  return null;
}

/** The open issue this monitor made for one kind of problem. */
export function openIssueFor(kind, issues) {
  return issues.find(
    ({ author, body }) => author === BOT && body?.startsWith(marker(kind)),
  );
}

/** Opens one issue per problem, and closes it once the problem is gone. */
export function decide({ kind, problems, issues }) {
  const existing = openIssueFor(kind, issues);
  if (problems.length > 0) {
    return existing ? { open: false, close: [] } : { open: true, close: [] };
  }
  // A healthy check also ends a practice run.
  const ended = kind === "site" ? ["site", "drill"] : [kind];
  const close = ended
    .map((each) => openIssueFor(each, issues)?.number)
    .filter(Boolean);
  return { open: false, close };
}

export function formatIssue({ kind, problems, version, runUrl }) {
  const lines = [marker(kind)];
  if (kind === "drill") {
    lines.push("**This is a practice run. Your site is fine.**", "");
  }
  lines.push(...problems.map((problem) => `- ${problem}`), "");
  if (kind === "release") {
    lines.push(
      "**What to do:** open the run below to see what failed, then fix it in a new pull request.",
    );
  } else {
    lines.push(
      `**Live version:** ${version ? `\`${version}\`` : "could not be read"}`,
      "",
      '**What to do:** first check [GitHub\'s status page](https://www.githubstatus.com), because GitHub hosts this site. If GitHub is fine, run the "Deploy to GitHub Pages" workflow with an earlier commit to go back to it.',
    );
  }
  lines.push(
    "",
    "This issue closes itself when the problem is gone.",
    "",
    `<sub>[Run details](${runUrl})</sub>`,
  );
  return { title: TITLES[kind], body: lines.join("\n") };
}

/**
 * Says in plain words how a release ended, from its jobs. Null means it was
 * cancelled, which proves nothing either way.
 */
export function releaseProblems({ conclusion, jobs }) {
  if (conclusion === "cancelled") return null;
  if (conclusion === "success") return [];
  // Jobs that call another workflow are listed as "name / job in it".
  const isPartOf = (job, name) => ` / ${job.name} / `.includes(` / ${name} / `);
  const failed = (name) =>
    jobs.some(
      (job) =>
        isPartOf(job, name) &&
        job.conclusion !== "success" &&
        job.conclusion !== "skipped",
    );
  const passed = (name) =>
    !failed(name) &&
    jobs.some((job) => isPartOf(job, name) && job.conclusion === "success");
  if (failed("rollback")) {
    return [
      "The new version failed its live tests, and putting the previous version back failed too. The live site may be broken.",
    ];
  }
  if (passed("rollback")) {
    return [
      "The new version failed its live tests, so the previous version was put back.",
    ];
  }
  if (failed("verify")) {
    return [
      "The new version failed its live tests, and there was no previous version to put back. The live site may be broken.",
    ];
  }
  if (failed("publish / deploy")) {
    return [
      "The release failed while it was being published, so its live tests did not run and nothing was put back. Either version may be live, and it may be broken.",
    ];
  }
  return [
    "The release stopped before anything was published, so the previous version is still live.",
  ];
}
