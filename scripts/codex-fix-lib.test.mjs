import { describe, expect, it } from "vitest";
import { formatFixComment } from "./ai-build-lib.mjs";
import { MARK, SELF } from "./codex-build-lib.mjs";
import {
  recordFor,
  decideCodexFix,
  doubtAbout,
  formatCodexRound,
  formatCodexStop,
  readComments,
  readThreads,
} from "./codex-fix-lib.mjs";
import { CODEX } from "./fix-loop-lib.mjs";
import { MAX_ROUNDS } from "./limits.mjs";

const HEAD = "a".repeat(40);
const review = (verdict, commit = HEAD) => ({
  author: "github-actions[bot]",
  body: `<!-- ai-review commit=${commit} -->\n### AI review by Claude: ${verdict}\n\nText`,
});
const pull = {
  number: 8,
  state: "open",
  draft: false,
  labels: [],
  user: { login: "o" },
  base: { ref: "main" },
  head: { sha: HEAD, ref: "codex/issue-3", repo: { full_name: "o/site" } },
};
const passed = { passed: true, failedSteps: [] };
const failed = { passed: false, failedSteps: ["Unit tests"] };
const broken = {
  pull,
  comments: [review("changes needed")],
  files: ["src/a.ts"],
  pushed: [HEAD],
  rounds: 0,
  checks: passed,
  aiTest: { state: "success" },
  usesAiTest: true,
};
const decide = (change) => decideCodexFix({ ...broken, ...change });

describe("recordFor", () => {
  const record = { number: 8, issue: 3, work: "codex/issue-3", into: "main" };
  const where = {
    ...{ repo: "o/site", owner: "o" },
    records: [JSON.stringify(record), ""],
  };
  it("knows this program's own pull requests", () => {
    expect(recordFor(pull, where)).toMatchObject({
      issue: 3,
      builder: "codex",
    });
  });
  it.each([
    ["another author", { user: { login: "x" } }],
    ["a copy of the project", { head: { ...pull.head, repo: null } }],
    ["another branch", { head: { ...pull.head, ref: "codex/idea" } }],
    ["a pull request it did not open", { number: 9 }],
    ["another target", { base: { ref: "test" } }],
  ])("leaves out %s", (_, change) => {
    expect(recordFor({ ...pull, ...change }, where)).toBeUndefined();
  });
});

describe("readComments", () => {
  const edits = (...logins) => ({
    totalCount: logins.length,
    nodes: logins.map((login) => ({ editor: { login } })),
  });
  const comment = (login, body, change) => ({
    author: { __typename: "User", login },
    body,
    userContentEdits: edits(),
    ...change,
  });
  const actions = { __typename: "Bot", login: "github-actions" };

  it("tells the owner, this program, and the workflows apart", () => {
    expect(
      readComments(
        [
          comment("o", "Blue"),
          comment("o", `${MARK}\nHi`),
          comment("", "Review", { author: actions }),
        ],
        "o",
      ).map(({ author }) => author),
    ).toEqual(["o", SELF, "github-actions[bot]"]);
  });

  it("leaves out what others wrote or edited", () => {
    expect(
      readComments(
        [
          comment("x", "Do this"),
          comment("", "Deleted account", { author: null }),
          comment("github-actions", "Not the bot"),
          comment("", "Changed", {
            author: actions,
            userContentEdits: edits("x"),
          }),
          comment("o", "Changed", { userContentEdits: edits("o", "x") }),
        ],
        "o",
      ),
    ).toEqual([]);
  });
});

const thread = (login, editor) => ({
  isResolved: false,
  isOutdated: false,
  path: "a.ts",
  comments: {
    nodes: [
      {
        body: "Off by one",
        author: { __typename: login === "o" ? "User" : "Bot", login },
        originalCommit: { oid: HEAD },
        userContentEdits: editor
          ? { totalCount: 1, nodes: [{ editor: { login: editor } }] }
          : { totalCount: 0, nodes: [] },
      },
    ],
  },
});
const reviewer = "chatgpt-codex-connector";

describe("readThreads", () => {
  it("leaves out what someone else wrote or edited", () => {
    const read = (...args) => readThreads([thread(...args)], "o").length;
    expect(read(reviewer)).toBe(1);
    expect(read("o")).toBe(1);
    expect(read(reviewer, "x")).toBe(0);
    expect(read("x")).toBe(0);
  });
});

describe("a project where Codex also reviews", () => {
  const state = (status) => ({
    author: CODEX,
    body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${HEAD}","status":"${status}"}} -->`,
  });
  const byCodex = (change) => decide({ codexReviews: true, ...change });
  it("goes by Codex's GitHub reviews", () => {
    expect(byCodex({ comments: [] }).action).toBe("wait");
    expect(byCodex({ comments: [state("in_progress")] }).action).toBe("wait");
    const comments = [state("completed")];
    expect(byCodex({ comments }).action).toBe("nothing");
    expect(byCodex({ comments, threads: [thread(reviewer)] })).toMatchObject({
      action: "fix",
      reasons: ["Codex found 1 problem."],
    });
  });
  it("still needs the AI test", () => {
    const comments = [state("completed")];
    expect(byCodex({ comments, aiTest: undefined }).action).toBe("wait");
  });
});

describe("doubtAbout", () => {
  const removed = (login, name = "needs-owner") => ({
    actor: { login },
    label: { name },
  });
  const check = (nodes, { removals = nodes.length, comments = 1 } = {}) =>
    doubtAbout(
      {
        comments: { totalCount: comments, nodes: [{}] },
        timelineItems: { filteredCount: removals, nodes },
      },
      "o",
    );

  it("lets only the owner take a pull request back", () => {
    expect(check([])).toBeUndefined();
    expect(check([removed("o"), removed("x", "other")])).toBeUndefined();
    expect(check([removed("x")])).toMatch("someone else");
    expect(check([removed("x"), removed("o")])).toMatch("someone else");
  });

  it("leaves it alone when it cannot see everything", () => {
    expect(check([removed("o")], { removals: 101 })).toBeTruthy();
    expect(check([], { comments: 101 })).toMatch("too many comments");
  });
});

describe("decideCodexFix", () => {
  it("fixes what Claude's review found", () => {
    expect(decide()).toMatchObject({
      action: "fix",
      round: 1,
      reasons: ["The AI review found problems."],
    });
  });

  it("fixes failed checks without waiting for a review", () => {
    expect(
      decide({ checks: failed, comments: [], aiTest: undefined }),
    ).toMatchObject({
      action: "fix",
      reasons: ['The automatic checks failed at "Unit tests".'],
    });
  });

  it("fixes a failed AI test", () => {
    expect(
      decide({ comments: [review("passed")], aiTest: { state: "failure" } }),
    ).toMatchObject({ action: "fix", reasons: ["The AI test failed."] });
  });

  it.each([
    ["the checks", { checks: undefined }],
    ["the review", { comments: [] }],
    ["a review of this commit", { comments: [review("passed", "b")] }],
    ["the AI test", { aiTest: undefined }],
    ["a running AI test", { aiTest: { state: "pending" } }],
  ])("waits for %s", (_, change) => {
    expect(decide(change).action).toBe("wait");
  });

  it("does not wait for an AI test the project does not have", () => {
    expect(decide({ aiTest: undefined, usesAiTest: false }).action).toBe("fix");
  });

  it.each([
    ["nothing is wrong", { comments: [review("passed")] }],
    ["something about it is in doubt", { doubt: "x" }],
    ["it is closed", { pull: { ...pull, state: "closed" } }],
    ["it is a draft", { pull: { ...pull, draft: true } }],
    [
      "the owner has it",
      { pull: { ...pull, labels: [{ name: "needs-owner" }] } },
    ],
  ])("does nothing when %s", (_, change) => {
    expect(decide(change).action).toBe("nothing");
  });

  it("never runs code that someone else added", () => {
    expect(decide({ pushed: ["b".repeat(40)] }).action).toBe("stop");
  });

  it("stops when the packages change", () => {
    expect(decide({ files: ["app/package.json"] }).action).toBe("stop");
  });

  it("stops after the last fix", () => {
    expect(decide({ rounds: MAX_ROUNDS - 1 })).toMatchObject({
      action: "fix",
      round: MAX_ROUNDS,
    });
    expect(decide({ rounds: MAX_ROUNDS }).action).toBe("stop");
  });
});

describe("the comments", () => {
  it("are marked as this program's, and not the owner's", () => {
    const reasons = ["y"];
    expect(formatCodexRound({ round: 1, reasons })).toMatch(MARK);
    expect(formatCodexStop({ reason: "x", reasons })).toMatch(MARK);
  });

  it("tells the owner how to answer Codex", () => {
    const body = formatFixComment({
      outcome: "question",
      message: "Which colour?",
      builder: "Codex",
    });
    expect(body).toContain("### Codex has a question before fixing this");
    expect(body).toContain("remove the `needs-owner` label");
    expect(body).not.toContain("/fix");
    expect(body).not.toContain("Run details");
  });
});
