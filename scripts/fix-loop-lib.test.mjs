import { describe, expect, it } from "vitest";
import { fixRequest } from "./ai-build-lib.mjs";
import {
  CODEX,
  codexIsDone,
  countRounds,
  decideLoop,
  formatRound,
  formatStop,
  isAutomatic,
} from "./fix-loop-lib.mjs";
import { MAX_ROUNDS } from "./limits.mjs";

const bot = "helper[bot]";
const sha = (letter) => letter.repeat(40);
const HEAD = sha("a");

const codexState = (head, code = "completed", security = "completed") => ({
  author: CODEX,
  body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(
    {
      code_review: { commit_sha: head, status: code },
      security_review: {
        commit_sha: security && head,
        status: security,
      },
    },
  )} -->\n<!-- codex-security-review:v1 {"status":"x"} -->`,
});
const thread = ({ badge = "P2", commit = HEAD, ...change } = {}) => ({
  isResolved: false,
  isOutdated: false,
  comments: {
    nodes: [
      {
        body: `![${badge} Badge](x) Off by one`,
        author: { __typename: "Bot", login: "chatgpt-codex-connector" },
        originalCommit: { oid: commit },
      },
    ],
  },
  ...change,
});
const asks = (head, change) => ({
  author: bot,
  body: formatRound({ head, round: 1, reasons: ["x"] }),
  ...change,
});

const clean = {
  pull: {
    state: "open",
    draft: false,
    labels: [],
    user: { login: bot },
    body: "Closes #3",
    head: { sha: HEAD, ref: "feature/3-add-it", repo: { full_name: "o/site" } },
  },
  repo: "o/site",
  bot,
  comments: [codexState(HEAD)],
  threads: [],
  checks: { passed: true, failedSteps: [] },
  aiTest: { state: "success" },
  usesAiTest: true,
};
const decide = (change) => decideLoop({ ...clean, ...change });

describe("decideLoop", () => {
  it("leaves a clean pull request alone", () => {
    expect(decide().action).toBe("nothing");
  });
  it("waits for Claude's own review when the project chose Claude for that", () => {
    const own = (verdict) => ({
      author: "github-actions[bot]",
      body: `<!-- ai-review commit=${HEAD} -->\n### AI review by Claude: ${verdict}`,
    });
    const byClaude = (change) => decide({ reviewer: "Claude", ...change });
    // Codex may have looked too, but that is not the review the owner chose.
    expect(byClaude().action).toBe("wait");
    expect(byClaude({ comments: [own("passed")] }).action).toBe("nothing");
    expect(byClaude({ comments: [own("changes needed")] }).action).toBe("fix");
    const checks = { passed: false, failedSteps: [] };
    expect(byClaude({ comments: [], checks }).action).toBe("fix");
  });
  it.each([
    ["Codex", { threads: [thread()] }, /found 1 problem\./],
    ["the AI test", { aiTest: { state: "failure" } }, /AI test failed/],
    [
      "the checks",
      { checks: { passed: false, failedSteps: ["Lint"] }, aiTest: undefined },
      /checks failed at "Lint"/,
    ],
    [
      "a finding without a known badge",
      { threads: [thread({ badge: "??" })] },
      /found 1/,
    ],
  ])("asks for a fix after a problem from %s", (_, change, reason) => {
    const { action, reasons, round } = decide(change);
    expect(action).toBe("fix");
    expect(reasons.join(" ")).toMatch(reason);
    expect(round).toBe(1);
  });
  it("fixes failed checks in projects where no review comes then", () => {
    const failed = {
      checks: { passed: false, failedSteps: [] },
      aiTest: undefined,
    };
    expect(decide({ ...failed, comments: [] }).action).toBe("fix");
    const running = [codexState(HEAD, "running")];
    expect(decide({ ...failed, comments: running }).action).toBe("wait");
  });
  it("accepts this repository's own AI review instead of Codex's", () => {
    const after = (verdict, change) =>
      decide({
        comments: [
          {
            author: "github-actions[bot]",
            body: `<!-- ai-review commit=${HEAD} -->\n### AI review by Codex: ${verdict}`,
            ...change,
          },
        ],
      });
    expect(after("changes needed").reasons).toEqual([
      "The AI review found problems.",
    ]);
    expect(after("passed").action).toBe("nothing");
    expect(after("changes needed", { author: "stranger" }).action).toBe("wait");
  });
  it("reports everything in one fix", () => {
    const { reasons } = decide({
      threads: [thread(), thread({ badge: "P3" })],
      aiTest: { state: "failure" },
    });
    expect(reasons).toEqual(["Codex found 2 problems.", "The AI test failed."]);
  });
  it.each([
    ["the checks", { checks: undefined }],
    ["the AI test", { aiTest: undefined }],
    ["Codex", { comments: [] }],
    ["Codex's code review", { comments: [codexState(HEAD, "running")] }],
    [
      "Codex's security review",
      { comments: [codexState(HEAD, "completed", "running")] },
    ],
    ["Codex, on a newer commit", { comments: [codexState(sha("b"))] }],
  ])("waits for %s, even when a problem is known", (_, change) => {
    expect(decide({ threads: [thread()], ...change }).action).toBe("wait");
  });
  it("does not wait for an AI test the project does not have", () => {
    const change = { aiTest: undefined, usesAiTest: false };
    expect(decide({ ...change, threads: [thread()] }).action).toBe("fix");
  });
  const { pull } = clean;
  const elsewhere = { full_name: "stranger/site" };
  it.each([
    ["only minor findings", { threads: [thread({ badge: "P3" })] }],
    ["resolved findings", { threads: [thread({ isResolved: true })] }],
    ["outdated findings", { threads: [thread({ isOutdated: true })] }],
    ["findings left open earlier", { threads: [thread({ commit: sha("b") })] }],
    ["a test that did not finish", { aiTest: { state: "error" } }],
    ["closed ones", { pull: { ...pull, state: "closed" } }],
    ["drafts", { pull: { ...pull, draft: true } }],
    ["other authors", { pull: { ...pull, user: { login: "owner" } } }],
    ["pull requests without an issue", { pull: { ...pull, body: "x" } }],
    ["forks", { pull: { ...pull, head: { ...pull.head, repo: elsewhere } } }],
    [
      "ones waiting for the owner",
      { pull: { ...pull, labels: [{ name: "needs-owner" }] } },
    ],
  ])("does nothing about %s", (_, change) => {
    const problem = "threads" in change || "aiTest" in change;
    expect(
      decide({ ...(problem ? {} : { threads: [thread()] }), ...change }).action,
    ).toBe("nothing");
  });
  it("ignores findings that only look like Codex's", () => {
    const fake = thread();
    fake.comments.nodes[0].author.__typename = "User";
    expect(decide({ threads: [fake] }).action).toBe("nothing");
  });
  it("asks once for each commit, and only believes the bot", () => {
    const threads = [thread()];
    const after = (comment) =>
      decide({ threads, comments: [codexState(HEAD), comment] }).action;
    expect(after(asks(HEAD))).toBe("nothing");
    expect(after(asks(HEAD, { author: "stranger" }))).toBe("fix");
  });
  it("always ends, and hands over once", () => {
    const comments = [];
    const actions = [];
    // Every new commit has a new problem, and each event is seen twice.
    for (const letter of "abcdef") {
      const head = sha(letter);
      for (let event = 0; event < 2; event++) {
        const result = decide({
          pull: { ...pull, head: { ...pull.head, sha: head } },
          comments: [...comments, codexState(head)],
          threads: [thread({ commit: head })],
        });
        actions.push(result.action);
        const body = {
          fix: () => formatRound({ head, ...result }),
          stop: () => formatStop({ head, owner: "owner", ...result }),
        }[result.action]?.();
        if (body) comments.push({ author: bot, body });
      }
      if (actions.includes("stop")) break;
    }
    expect(actions.filter((action) => action === "fix")).toHaveLength(
      MAX_ROUNDS,
    );
    expect(actions.slice(-2)).toEqual(["stop", "nothing"]);
    expect(countRounds(comments, bot)).toBe(MAX_ROUNDS);
  });
});

it("ignores Codex's findings where the project chose Claude to review", () => {
  const review = {
    author: "github-actions[bot]",
    body: `<!-- ai-review commit=${HEAD} -->\n### AI review by Claude: passed`,
  };
  const change = { threads: [thread()], comments: [codexState(HEAD), review] };
  expect(decide({ ...change, reviewer: "Claude" }).action).toBe("nothing");
  expect(decide({ ...change, reviewer: "Codex" }).action).toBe("fix");
});

describe("codexIsDone", () => {
  it("does not wait for a security review nobody asked for", () => {
    expect(codexIsDone([codexState(HEAD, "completed", null)], HEAD)).toBe(true);
  });
  it.each([
    ["someone else's comment", { ...codexState(HEAD), author: "stranger" }],
    [
      "a broken comment",
      { author: CODEX, body: "<!-- codex-review-state:v1 {oops} -->" },
    ],
  ])("does not accept %s", (_, comment) => {
    expect(codexIsDone([comment], HEAD)).toBe(false);
  });
});

describe("formatRound", () => {
  const body = formatRound({ head: HEAD, round: 2, reasons: ["It failed."] });
  it("starts a fix, as the bot only", () => {
    expect(fixRequest(body)).toContain("It failed.");
    // The workflow files look for exactly this.
    expect(body.startsWith("/fix <!-- pipeline:auto-fix commit=")).toBe(true);
    expect(isAutomatic({ author: bot, body }, bot)).toBe(true);
    expect(isAutomatic({ author: "other[bot]", body }, bot)).toBe(false);
    expect(isAutomatic({ author: bot, body: "/fix it" }, bot)).toBe(false);
  });
  it("makes step names harmless", () => {
    const { reasons } = decide({
      checks: { passed: false, failedSteps: ["@owner <b>"] },
    });
    expect(reasons.join()).not.toMatch(/@owner|<b>/);
  });
});
