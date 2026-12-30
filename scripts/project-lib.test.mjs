import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { protectedFiles } from "./ai-build-lib.mjs";
import {
  authorOf,
  branchesFor,
  findPull,
  isCovered,
  isReviewed,
  linkedIssue,
  overwriteRule,
  parseSettings,
  requestedIn,
  reviewerFor,
  SETTINGS_FILE,
  SettingsError,
} from "./project-lib.mjs";

const settings = (text = "") => parseSettings(text, "main");

describe("parseSettings", () => {
  it("works without a file, as projects did before there was one", () => {
    expect(settings()).toEqual({
      default_branch: "main",
      branch_name: "{builder}/issue-{number}",
      merge_into: "main",
      builder: "claude",
      reviewer: "other",
    });
    expect(parseSettings("", "master").merge_into).toBe("master");
  });
  it("reads settings, with comments", () => {
    expect(
      settings("# Hi\r\nbuilder: codex # why\r\n\r\nmerge_into: develop\r\n"),
    ).toMatchObject({ builder: "codex", merge_into: "develop" });
  });
  it.each([
    ["an unknown setting", "colour: red"],
    ["a spelling mistake", "merge_to: develop"],
    ["an unknown AI", "builder: other"],
    ["a setting without a value", "builder:"],
    ["a setting that is there twice", "builder: codex\nbuilder: claude"],
    ["branch names that would all be the same", "branch_name: work"],
    ["an unknown placeholder", "branch_name: x/{number}/{date}"],
    ["a branch that is an option", "merge_into: --force"],
    ["a branch that climbs", "merge_into: a/../b"],
    ["a branch with a command", "merge_into: a;id"],
    ["a branch with quotes", 'merge_into: "main"'],
  ])("refuses %s", (_, text) => {
    expect(() => settings(text)).toThrow(SettingsError);
  });
  it("reads the starter file, and no AI may change it", () => {
    const starter = readFileSync(
      new URL(`../templates/${SETTINGS_FILE}`, import.meta.url),
      "utf8",
    );
    expect(settings(starter)).toEqual(settings());
    // Every example in it must work too.
    const examples = starter.replace(/^# (\w+: \S+)$/gm, "$1");
    expect(settings(examples)).toMatchObject({
      start_from: "develop",
      merge_into: "develop",
    });
    expect(protectedFiles([SETTINGS_FILE])).toEqual([SETTINGS_FILE]);
  });
});

it("has the same starter settings for GitLab", () => {
  const read = (path) =>
    readFileSync(new URL(`../${path}/factory.yml`, import.meta.url), "utf8");
  expect(read("templates-gitlab/.gitlab")).toBe(read("templates/.github"));
});

describe("branchesFor", () => {
  const plan = (text, body, change) =>
    branchesFor({
      settings: settings(text),
      issue: { number: 7, title: "Add a Login page!", body, ...change },
      builder: "claude",
    });
  const block = (text) => `Why\r\n\`\`\`factory\r\n${text}\r\n\`\`\`\r\nMore`;

  it("uses the pipeline's own names by default", () => {
    expect(plan("", null)).toEqual({
      from: "main",
      into: "main",
      work: "claude/issue-7",
      reusable: true,
    });
  });
  it("uses the project's settings", () => {
    const text = "merge_into: develop\nbranch_name: feature/{number}-{name}";
    expect(plan(text)).toEqual({
      from: "develop",
      into: "develop",
      work: "feature/7-add-a-login-page",
      reusable: false,
    });
    expect(plan(`${text}\nstart_from: main`).from).toBe("main");
  });
  it("lets the request choose", () => {
    expect(
      plan(
        "start_from: develop\nmerge_into: develop",
        block("branch_name: login\nmerge_into: release/2"),
      ),
    ).toMatchObject({ from: "release/2", into: "release/2", work: "login" });
    expect(plan("", block("start_from: release/2"))).toMatchObject({
      from: "release/2",
      into: "main",
    });
  });
  it("always has a usable name", () => {
    const text = "branch_name: {number}-{name}";
    expect(plan(text, "", { title: "\u0628\u062d\u062b" }).work).toBe(
      "7-change",
    );
    expect(plan(text, "", { title: `${"a".repeat(39)} b` }).work).toBe(
      `7-${"a".repeat(39)}`,
    );
  });
  it.each([
    ["working directly on the target", block("branch_name: main")],
    [
      "working directly on the default branch",
      block("merge_into: develop\nbranch_name: main"),
    ],
    ["changing who reviews", block("reviewer: claude")],
    ["two blocks", block("start_from: a") + "\n" + block("start_from: b")],
  ])("refuses %s", (_, body) => {
    expect(() => plan("", body)).toThrow(SettingsError);
  });
});

describe("overwriteRule", () => {
  it("only ever replaces the pipeline's own branches", () => {
    const own = "claude/issue-7";
    expect(overwriteRule(own, own)).toBe("--force");
    expect(overwriteRule("login", own)).toBe(
      "--force-with-lease=refs/heads/login:",
    );
  });
});

describe("the issue behind a pull request", () => {
  it("is found even when GitHub does not link it", () => {
    expect(linkedIssue("Closes #18\r\n\r\nText")).toBe(18);
    expect(linkedIssue("Text about Closes #18")).toBeUndefined();
    expect(linkedIssue(null)).toBeUndefined();
    const body = "Closes #18";
    expect(requestedIn({ body, closingIssuesReferences: [] })).toEqual([18]);
    expect(
      requestedIn({ body, closingIssuesReferences: [{ number: 4 }] }),
    ).toEqual([4]);
    expect(requestedIn({ body: "", closingIssuesReferences: [] })).toEqual([]);
  });
});

describe("authorOf", () => {
  const of = (change) =>
    authorOf({
      ...{ byBot: false, commits: ["Add x"], branch: "x", labels: [] },
      ...change,
    });
  const CODEX = "Add x\n\nCo-authored-by: Codex <noreply@openai.com>";
  const CLAUDE = "Add x\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>";
  it("does not let a label change who wrote it", () => {
    const codex = { labels: ["author:codex"], branch: "codex/7" };
    expect(of({ byBot: true, ...codex })).toBe("claude");
    expect(of({ commits: [CLAUDE], ...codex })).toBe("claude");
    expect(of({ commits: [CODEX], labels: ["author:claude"] })).toBe("codex");
    // Claude may have fixed it since.
    expect(of({ commits: [CODEX, CLAUDE] })).toBe("codex");
  });
  it("uses the label and the branch where nothing else tells", () => {
    expect(of({ labels: ["author:codex"] })).toBe("codex");
    expect(of({ branch: "codex/add-x" })).toBe("codex");
    expect(of({ branch: "pipeline/codex/" })).toBe("claude");
    expect(of({ commits: ["Tell co-authored-by: Codex"] })).toBe("claude");
  });
});

describe("reviewerFor", () => {
  const of = (author, text) => {
    const { reviewer, sameAi } = reviewerFor({
      author,
      settings: settings(text),
    });
    return [reviewer, sameAi];
  };
  it("picks the AI that did not write it, unless the project says otherwise", () => {
    expect(of("claude")).toEqual(["Codex", false]);
    expect(of("codex")).toEqual(["Claude", false]);
    expect(of("claude", "reviewer: claude")).toEqual(["Claude", true]);
    expect(of("codex", "reviewer: claude")).toEqual(["Claude", false]);
    expect(of("codex", "reviewer: codex")).toEqual(["Codex", true]);
  });
});

describe("isReviewed", () => {
  const rule = (count, change) => ({
    type: "pull_request",
    parameters: { required_approving_review_count: count, ...change },
  });
  const stale = { dismiss_stale_reviews_on_push: true };
  it("needs an approval that a later push cannot reuse", () => {
    expect(isReviewed([rule(1, stale)])).toBe(true);
    expect(isReviewed([rule(1), rule(0, stale)])).toBe(true);
    expect(isReviewed([rule(1, { require_last_push_approval: true })])).toBe(
      true,
    );
    expect(isReviewed([rule(0, stale)])).toBe(false);
    expect(isReviewed([rule(1)])).toBe(false);
    expect(isReviewed([{ type: "deletion" }])).toBe(false);
    expect(isReviewed([])).toBe(false);
  });
});

describe("isCovered", () => {
  it("covers the project's branches and the pipeline's own work", () => {
    const own = settings("merge_into: develop");
    const check = (ref, ...labels) =>
      isCovered(
        { base: { ref }, labels: labels.map((name) => ({ name })) },
        own,
      );
    expect(check("main")).toBe(true);
    expect(check("develop")).toBe(true);
    expect(check("other")).toBe(false);
    expect(check("other", "author:claude")).toBe(true);
  });
});

describe("findPull", () => {
  const pull = (number, sha, change) => ({
    ...{ number, base: { ref: "main" }, labels: [] },
    head: { sha, repo: { full_name: "o/site" } },
    ...change,
  });
  const find = (pulls, wanted) =>
    findPull(pulls, { repo: "o/site", settings: settings(), ...wanted })
      ?.number;
  const copy = { head: { sha: "a", repo: { full_name: "x/site" } } };
  it("finds it by number or by commit, in this repository only", () => {
    const pulls = [pull(9, "a", copy), pull(1, "a"), pull(2, "b")];
    expect(find(pulls, { head: "a" })).toBe(1);
    expect(find(pulls, { number: 2, head: "a" })).toBe(2);
    expect(find(pulls, { number: 9 })).toBeUndefined();
    expect(find(pulls, { head: "c" })).toBeUndefined();
    const other = [pull(3, "c", { base: { ref: "old" } })];
    expect(find(other, { head: "c" })).toBeUndefined();
  });
  it("refuses two that share a commit, whatever they merge into", () => {
    const pulls = [pull(1, "a"), pull(2, "a", { base: { ref: "old" } })];
    expect(() => find(pulls, { head: "a" })).toThrow("1 and 2");
    expect(() => find(pulls, { number: 1 })).toThrow("1 and 2");
  });
});
