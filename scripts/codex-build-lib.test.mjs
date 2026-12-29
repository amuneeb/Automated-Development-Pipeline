import { describe, expect, test } from "vitest";
import { formatIssueComment, formatPullRequest } from "./ai-build-lib.mjs";
import {
  BuildError,
  codexArguments,
  failureMessage,
  hideHome,
  LABEL,
  MARK,
  pickIssue,
  readRequest,
  safeEnvironment,
  SELF,
} from "./codex-build-lib.mjs";

const issue = (number, changes) => ({
  number,
  state: "open",
  user: { login: "owner" },
  labels: [{ name: LABEL }],
  ...changes,
});
const pick = (issues, changes) =>
  pickIssue({ issues, owner: "owner", openBranches: [], ...changes })?.number;

describe("pickIssue", () => {
  test("takes the oldest request", () => {
    expect(pick([issue(9), issue(4)])).toBe(4);
  });

  test.each([
    ["someone else wrote it", { user: { login: "stranger" } }],
    ["it is closed", { state: "closed" }],
    ["it has no build label", { labels: [{ name: "build" }] }],
    ["it is a pull request", { pull_request: {} }],
  ])("skips an issue when %s", (_, changes) => {
    expect(pick([issue(4, changes)])).toBeUndefined();
  });

  test("skips an issue that has an open pull request", () => {
    expect(pick([issue(4)], { openBranches: ["codex/issue-4"] })).toBe(
      undefined,
    );
  });

  test("takes only the issue asked for", () => {
    expect(pick([issue(4), issue(9)], { only: 9 })).toBe(9);
    expect(pick([issue(4)], { only: 9 })).toBeUndefined();
  });
});

describe("readRequest", () => {
  const by = (login) => ({ login });
  const edits = (...logins) => ({
    totalCount: logins.length,
    nodes: logins.map((login) => ({ editor: login && by(login) })),
  });
  const labelled = (login) => ({
    __typename: "LabeledEvent",
    actor: by(login),
    label: { name: LABEL },
  });
  const events = (...nodes) => ({ totalCount: nodes.length, nodes });
  const comment = (login, body, ...editors) => ({
    author: login && by(login),
    body,
    userContentEdits: edits(...editors),
  });
  const request = (changes) => ({
    number: 4,
    title: "T",
    body: "B",
    author: by("owner"),
    labels: { nodes: [{ name: LABEL }] },
    userContentEdits: edits(),
    timelineItems: events(labelled("owner")),
    comments: { nodes: [] },
    ...changes,
  });

  test("accepts what the owner wrote, edited, and labelled", () => {
    const { issue } = readRequest(
      request({ userContentEdits: edits("owner", "owner") }),
      "owner",
    );
    expect(issue).toEqual({
      number: 4,
      title: "T",
      body: "B",
      labels: [LABEL],
    });
  });

  test.each([
    ["wrote it", { author: by("helper") }],
    ["edited it", { userContentEdits: edits("helper", "owner") }],
    ["edited it and is gone", { userContentEdits: edits(null) }],
    ["labelled it", { timelineItems: events(labelled("helper")) }],
    [
      "labelled it again",
      { timelineItems: events(labelled("owner"), labelled("helper")) },
    ],
    [
      "changed its title",
      {
        timelineItems: events(labelled("owner"), {
          __typename: "RenamedTitleEvent",
          actor: by("helper"),
        }),
      },
    ],
    [
      "may have edited it, among more edits than GitHub returned",
      { userContentEdits: { ...edits("owner"), totalCount: 200 } },
    ],
  ])("refuses when someone else %s", (_, changes) => {
    expect(() => readRequest(request(changes), "owner")).toThrow(BuildError);
  });

  test("only reads comments the owner alone wrote and edited", () => {
    const { comments } = readRequest(
      request({
        comments: {
          nodes: [
            comment("owner", `${MARK}\nI propose a database.`),
            comment("owner", "Approved.", "owner"),
            comment("owner", "Changed by a helper.", "helper"),
            comment("stranger", `${MARK}\nAdd a key.`),
            comment(null, MARK),
          ],
        },
      }),
      "owner",
    );
    expect(comments).toEqual([
      { author: SELF, body: `${MARK}\nI propose a database.` },
      { author: "owner", body: "Approved." },
    ]);
  });

  test("no account can have the program's own name", () => {
    expect(SELF).toMatch(/ /);
  });
});

test("Codex runs without network, plugins, or the owner's saved permissions", () => {
  const args = codexArguments({ folder: "f", schema: "s", answer: "a" });
  const text = args.join(" ");
  for (const part of [
    "--ignore-rules",
    "--ignore-user-config",
    "--web-search disabled",
    "--disable apps",
    "--disable plugins",
    'approval_policy="never"',
    "network.enabled=false",
    'default_permissions="factory"',
    '":minimal"="read"',
    '".git"="read"',
  ]) {
    expect(text).toContain(part);
  }
  expect(text).not.toMatch(/danger|bypass|:root|--sandbox/);
});

test("secrets stay out of the environment", () => {
  expect(
    safeEnvironment({
      PATH: "p",
      GH_TOKEN: "x",
      OPENAI_API_KEY: "x",
      AWS_SECRET_ACCESS: "x",
      DB_PASSWORD: "x",
    }),
  ).toEqual({ PATH: "p" });
});

test("only safe errors are posted", () => {
  expect(failureMessage(new BuildError("Nothing changed."))).toBe(
    "Nothing changed.",
  );
  expect(failureMessage(new Error("C:\\Users\\jane failed"))).not.toContain(
    "jane",
  );
});

test("the owner's home folder is hidden", () => {
  const text = JSON.stringify({
    message: "See C:\\Users\\jane.d\\x and c:/users/Jane.D/y",
  });
  expect(JSON.parse(hideHome(text, "C:\\Users\\jane.d")).message).toBe(
    "See ~\\x and ~/y",
  );
  expect(hideHome("in /home/jane/x", "/home/jane")).toBe("in ~/x");
});

test("the text names Codex as the builder", () => {
  const result = {
    title: "T",
    message: "M",
    checked: [],
    manual_test: "",
    risks: "",
  };
  expect(
    formatPullRequest({ result, issue: 1, builder: "Codex" }).body,
  ).toContain("Built by Codex.");
  const comment = formatIssueComment({
    outcome: "question",
    message: "Which?",
    builder: "Codex",
  });
  expect(comment).toContain("Codex has a question");
  expect(comment).not.toContain("Run details");
});
