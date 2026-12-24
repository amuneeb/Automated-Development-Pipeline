// Checks the live site or the latest release, and keeps one issue per problem.
// Usage: node monitor.mjs site|release
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import {
  decide,
  formatIssue,
  pageProblem,
  pagesIn,
  releaseProblems,
} from "./monitor-lib.mjs";

const { env } = process;
const repo = env.GH_REPO;
const ATTEMPTS = 3;
const PAUSE = Number(env.PAUSE_SECONDS ?? 60) * 1000;

const gh = (...args) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const api = (path) => JSON.parse(gh("api", path));

/** Fetches a fresh copy, without the cache in front of the site. */
async function get(url) {
  try {
    const response = await fetch(`${url}?check=${Date.now()}`, {
      signal: AbortSignal.timeout(20_000),
    });
    return { url, status: response.status, body: await response.text() };
  } catch (error) {
    return { url, error: error.cause?.code ?? error.name };
  }
}

async function siteProblems() {
  const sitemap = await get(`${env.SITE_URL}/sitemap.xml`);
  const listed = sitemap.status === 200 ? pagesIn(sitemap.body) : [];
  // Follow only this site's own pages.
  const pages = listed.filter((url) => url.startsWith(`${env.SITE_URL}/`));
  const problems = [];
  if (pages.length === 0) {
    problems.push(`${env.SITE_URL}/sitemap.xml does not list any pages`);
    pages.push(`${env.SITE_URL}/`);
  }
  if (env.DRILL === "true") pages.push(`${env.SITE_URL}/practice-outage/`);
  const results = await Promise.all(pages.map(get));
  return [...problems, ...results.map(pageProblem).filter(Boolean)];
}

/** Short hiccups do not count: a problem must show in every attempt. */
async function checkSite() {
  for (let attempt = 1; ; attempt += 1) {
    const problems = await siteProblems();
    console.log(`Attempt ${attempt}:`, problems.length ? problems : "healthy");
    if (problems.length === 0 || attempt === ATTEMPTS) return problems;
    await wait(PAUSE);
  }
}

function checkRelease() {
  const run = api(`repos/${repo}/actions/runs/${env.RELEASE_RUN}`);
  const { jobs } = api(
    `repos/${repo}/actions/runs/${env.RELEASE_RUN}/jobs?per_page=100`,
  );
  return releaseProblems({ conclusion: run.conclusion, jobs });
}

async function main(target) {
  const kind = target === "site" && env.DRILL === "true" ? "drill" : target;
  const problems = target === "site" ? await checkSite() : checkRelease();
  if (!problems) {
    console.log("The release was cancelled, so nothing changes.");
    return;
  }
  const issues = api(
    `repos/${repo}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100`,
  ).map(({ number, user, body }) => ({ number, author: user.login, body }));
  const { open, close } = decide({ kind, problems, issues });
  if (open) {
    const live = await get(`${env.SITE_URL}/version.txt`);
    const version = /^[0-9a-f]{40}$/.exec(live.body?.trim() ?? "")?.[0];
    const { title, body } = formatIssue({
      kind,
      problems,
      version,
      runUrl: env.RUN_URL,
    });
    // Assigning the owner is what makes GitHub notify them.
    gh(
      ...["issue", "create", "--title", title, "--body", body],
      ...["--assignee", env.OWNER],
    );
  }
  for (const number of close) {
    const comment = `The problem is gone. [Run details](${env.RUN_URL})`;
    gh("issue", "close", String(number), "--comment", comment);
  }
  console.log({ kind, problems, open, close });
}

await main(process.argv[2]);
