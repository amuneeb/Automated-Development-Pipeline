// Looks at every open pull request and asks for a fix where one is due. It works
// everything out again each time, so a run that GitHub skips loses nothing.
// Reads with GH_TOKEN and writes as the bot with BOT_TOKEN, because GitHub starts
// no workflow for comments made with a job's own token. Set DRY_RUN=1 to only report.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { getAiTest, getChecks } from "./checks.mjs";
import { decideLoop, formatRound, formatStop } from "./fix-loop-lib.mjs";
import { getSettings } from "./project.mjs";
import { reviewerFor } from "./project-lib.mjs";
import { getThreads } from "./review-threads.mjs";

const { env } = process;
const repo = env.GH_REPO;
const owner = repo.split("/")[0];
const bot = `${env.APP_SLUG}[bot]`;

const run = (token, args) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...env, GH_TOKEN: token },
  });
const gh = (...args) => run(env.GH_TOKEN, args);
const asBot = (...args) => run(env.BOT_TOKEN, args);
const get = (path) => JSON.parse(gh("api", `repos/${repo}/${path}`));
const getAll = (path) =>
  JSON.parse(
    gh("api", "--paginate", "--slurp", `repos/${repo}/${path}`),
  ).flat();

function comment(number, body) {
  writeFileSync("comment.md", body);
  asBot("pr", "comment", String(number), "--body-file", "comment.md");
}

function update({ number, user }) {
  if (user.login !== bot) return;
  const pull = get(`pulls/${number}`);
  const head = pull.head.sha;
  const { action, reason, reasons, round } = decideLoop({
    ...{ pull, repo, bot },
    reviewer: reviewerFor({
      settings,
      branch: pull.head.ref,
      labels: pull.labels.map(({ name }) => name),
    }).reviewer,
    comments: getAll(`issues/${number}/comments?per_page=100`).map(
      ({ user, body }) => ({ author: user?.login, body: body ?? "" }),
    ),
    threads: getThreads(gh, repo, number),
    checks: getChecks(get, head),
    aiTest: getAiTest(get, head),
    usesAiTest: env.USES_AI_TEST !== "false",
  });
  console.log(`Pull request ${number}: ${action} (${reason}).`);
  if (env.DRY_RUN) return;
  if (action === "fix") {
    comment(number, formatRound({ head, round, reasons }));
  } else if (action === "stop") {
    comment(number, formatStop({ head, reasons, owner }));
    asBot("pr", "edit", String(number), "--add-label", "needs-owner");
  }
}

const settings = getSettings(gh, repo);
const failures = [];
for (const pull of getAll("pulls?state=open&per_page=100")) {
  try {
    update(pull);
  } catch (error) {
    // One pull request's trouble must not hold up the others.
    failures.push(pull.number);
    console.error(`Pull request ${pull.number}:`, error);
  }
}
if (failures.length > 0) process.exitCode = 1;
