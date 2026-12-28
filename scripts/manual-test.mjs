// Brings the "Manual test" status of every open pull request up to date. It works
// everything out again each time, so a run that GitHub skips loses nothing.
// Set DRY_RUN=1 to report without changing anything.
import { execFileSync } from "node:child_process";
import {
  asksForTest,
  decide,
  formatReminder,
  formatRequest,
  testOf,
} from "./manual-test-lib.mjs";

const { env } = process;
const repo = env.GH_REPO;
const [owner, name] = repo.split("/");
const CONTEXT = "Manual test";

const gh = (...args) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const LABELS = `labels(first: 100) { nodes { name } }
  timelineItems(itemTypes: [UNLABELED_EVENT], last: 100) {
    nodes { ... on UnlabeledEvent { actor { login } label { name } } }
  }`;
const PULLS = `query ($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, baseRefName: "main", first: 50, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        headRefOid
        ${LABELS}
        closingIssuesReferences(first: 20) {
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

function update({ number, headRefOid: head, ...pull }) {
  // An issue's label counts too, because Codex does not copy it to its pull request.
  const needed = [pull, ...pull.closingIssuesReferences.nodes].some(
    ({ labels, timelineItems }) =>
      asksForTest({
        labels: labels.nodes.map((label) => label.name),
        removals: timelineItems.nodes.map(({ actor, label }) => ({
          actor: actor?.login,
          label: label?.name,
        })),
        owner,
      }),
  );
  const comments = needed ? getComments(number) : [];
  const { status, post } = decide({
    needed,
    checksPassed: needed && checksPassed(head),
    now: Date.now(),
    ...{ comments, head, owner },
  });
  console.log(`Pull request ${number}:`, status, post ?? "");
  if (env.DRY_RUN) return;
  // The status comes first, so a failed comment cannot leave an old one in place.
  setStatus(head, status);
  if (!post) return;
  const body =
    post === "request"
      ? formatRequest({ head, owner, testSite: env.TEST_SITE })
      : formatReminder({
          owner,
          request: testOf({ comments, head, owner }).request,
        });
  gh("pr", "comment", String(number), "--body", body);
}

/** An earlier "Not needed" must not stay when the answer is unknown. */
function block(head) {
  if (env.DRY_RUN) return;
  const description = "Could not be checked; the next run tries again";
  try {
    setStatus(head, { state: "error", description });
  } catch (error) {
    console.error(error);
  }
}

for (const pull of getPulls()) {
  try {
    update(pull);
  } catch (error) {
    // One pull request's problem must not hold up the others.
    console.error(`Pull request ${pull.number}:`, error);
    process.exitCode = 1;
    block(pull.headRefOid);
  }
}
