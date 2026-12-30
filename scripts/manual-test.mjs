// Brings the "Manual test" status of every open pull request up to date. It works
// everything out again each time, so a run that GitHub skips loses nothing.
// Set DRY_RUN=1 to report without changing anything.
import { execFileSync } from "node:child_process";
import {
  asksForTest,
  decide,
  formatReminder,
  formatRequest,
  LABEL,
  strictest,
  testOf,
} from "./manual-test-lib.mjs";
import { getSettings } from "./project.mjs";
import { isCovered, linkedIssue } from "./project-lib.mjs";

const { env } = process;
const repo = env.GH_REPO;
const [owner, name] = repo.split("/");
const CONTEXT = "Manual test";

const gh = (...args) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const LABELS = `labels(first: 100) { nodes { name } }
  timelineItems(itemTypes: [UNLABELED_EVENT], last: 100) {
    pageInfo { hasPreviousPage }
    nodes { ... on UnlabeledEvent { actor { login } label { name } } }
  }`;
const PULLS = `query ($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 50, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        body
        baseRefName
        headRefOid
        ${LABELS}
        closingIssuesReferences(first: 20) {
          pageInfo { hasNextPage }
          nodes { ${LABELS} }
        }
      }
    }
  }
}`;

const getPulls = () =>
  JSON.parse(
    gh(
      ...["api", "graphql", "--paginate", "--slurp", "-f", `query=${PULLS}`],
      ...["-f", `owner=${owner}`, "-f", `name=${name}`],
    ),
  ).flatMap(({ data }) => data.repository.pullRequests.nodes);

/** The issue a pull request answers, which GitHub only links for the default branch. */
const getIssue = (number) =>
  JSON.parse(
    gh(
      ...["api", "graphql", "-f"],
      `query=query ($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) { issue(number: $number) { ${LABELS} } }
      }`,
      ...["-f", `owner=${owner}`, "-f", `name=${name}`],
      ...["-F", `number=${number}`],
    ),
  ).data.repository.issue;

const getComments = (number) =>
  JSON.parse(
    gh(
      ...["api", "--paginate", "--slurp"],
      `repos/${repo}/issues/${number}/comments?per_page=100`,
    ),
  )
    .flat()
    .map(({ user, body, created_at, html_url }) => ({
      author: user?.login,
      body: body ?? "",
      createdAt: created_at,
      url: html_url,
    }));

function checksPassed(head) {
  const { check_runs: runs } = JSON.parse(
    gh("api", `repos/${repo}/commits/${head}/check-runs?check_name=checks`),
  );
  return (
    runs.length > 0 && runs.every(({ conclusion }) => conclusion === "success")
  );
}

function setStatus(head, { state, description }) {
  const current = JSON.parse(
    gh("api", `repos/${repo}/commits/${head}/status?per_page=100`),
  ).statuses.find(({ context }) => context === CONTEXT);
  if (current?.state === state && current.description === description) return;
  gh(
    ...["api", `repos/${repo}/statuses/${head}`, "-f", `context=${CONTEXT}`],
    ...["-f", `state=${state}`, "-f", `description=${description}`],
    ...["-f", `target_url=${env.RUN_URL}`],
  );
}

/** Posts what a pull request needs, and returns the status it should have. */
function update({ number, headRefOid: head, ...pull }) {
  const linked = pull.closingIssuesReferences.nodes;
  const own = linked.length === 0 && linkedIssue(pull.body);
  const [onPull, ...onIssues] = [
    pull,
    ...linked,
    ...(own ? [getIssue(own)] : []),
  ].map(({ labels, timelineItems }) =>
    asksForTest({
      labels: labels.nodes.map((label) => label.name),
      removals: timelineItems.nodes.map(({ actor, label }) => ({
        actor: actor?.login,
        label: label?.name,
      })),
      truncated: timelineItems.pageInfo.hasPreviousPage,
      owner,
    }),
  );
  const needed =
    onPull ||
    onIssues.includes(true) ||
    // More issues than we read, so one of them may ask for a test.
    pull.closingIssuesReferences.pageInfo.hasNextPage;
  const comments = needed ? getComments(number) : [];
  const { status, post } = decide({
    needed,
    checksPassed: needed && checksPassed(head),
    now: Date.now(),
    ...{ comments, head, owner },
  });
  console.log(`Pull request ${number}:`, status, post ?? "");
  if (env.DRY_RUN) return status;
  // Kept on the pull request, so that unlinking the issue does not skip the test.
  if (needed && !pull.labels.nodes.some((label) => label.name === LABEL)) {
    gh(
      "api",
      `repos/${repo}/issues/${number}/labels`,
      "-f",
      `labels[]=${LABEL}`,
    );
  }
  if (post) {
    const body =
      post === "request"
        ? formatRequest({ head, owner, testSite: env.TEST_SITE })
        : formatReminder({
            owner,
            request: testOf({ comments, head, owner }).request,
          });
    gh("pr", "comment", String(number), "--body", body);
  }
  return status;
}

const settings = getSettings(gh, repo);
const open = getPulls().filter(({ baseRefName, labels }) =>
  isCovered({ base: { ref: baseRefName }, labels: labels.nodes }, settings),
);
for (const head of new Set(open.map(({ headRefOid }) => headRefOid))) {
  const pulls = open.filter(({ headRefOid }) => headRefOid === head);
  const statuses = pulls.map((pull) => {
    try {
      return update(pull);
    } catch (error) {
      // One pull request's problem must not hold up the others, but an earlier
      // "Not needed" must not stay when the answer is unknown.
      console.error(`Pull request ${pull.number}:`, error);
      process.exitCode = 1;
      return {
        state: "error",
        description: "Could not be checked; the next run tries again",
      };
    }
  });
  if (env.DRY_RUN) continue;
  try {
    setStatus(head, strictest(statuses));
  } catch (error) {
    console.error(`Commit ${head}:`, error);
    process.exitCode = 1;
  }
}
