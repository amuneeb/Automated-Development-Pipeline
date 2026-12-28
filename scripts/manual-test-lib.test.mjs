import { describe, expect, it } from "vitest";
import {
  asksForTest,
  decide,
  formatReminder,
  formatRequest,
  parseResult,
  strictest,
} from "./manual-test-lib.mjs";

const head = "a".repeat(40);
const other = "b".repeat(40);
const owner = "owner";
const createdAt = "2026-01-01T00:00:00Z";
const day = 24 * 60 * 60 * 1000;

const bot = (body) => ({ author: "github-actions[bot]", body, createdAt });
const says = (body, author = owner) => ({ author, body, createdAt });
const request = (commit = head) => bot(formatRequest({ head: commit, owner }));
const run = (comments, more) =>
  decide({
    ...{ needed: true, checksPassed: true, now: Date.parse(createdAt) },
    ...{ comments, head, owner },
    ...more,
  });
const state = (...args) => run(...args).status.state;

describe("asksForTest", () => {
  const label = "needs-manual-test";
  const by = (actor, name = label) => ({ actor, label: name });
  const asks = (labels, ...removals) =>
    asksForTest({ labels, removals, owner });
  it("follows the label", () => {
    expect(asks([label])).toBe(true);
    expect(asks(["build"])).toBe(false);
  });
  it("lets only the owner remove it", () => {
    expect(asks([], by(owner))).toBe(false);
    expect(asks([], by("helper"))).toBe(true);
    expect(asks([], by(undefined))).toBe(true);
    expect(asks([], by("helper"), by(owner))).toBe(false);
    expect(asks([], by(owner), by("helper"))).toBe(true);
    expect(asks([], by("helper", "build"))).toBe(false);
  });
  it("needs a test when the history is too long to be sure", () => {
    const long = (...removals) =>
      asksForTest({ labels: [], removals, truncated: true, owner });
    expect(long(by("helper", "build"))).toBe(true);
    expect(long(by(owner))).toBe(false);
  });
});

describe("parseResult", () => {
  it.each([
    ["/tested pass Sam", { outcome: "pass", who: "Sam" }],
    ["/tested PASSED: Sam Lee\nAll good", { outcome: "pass", who: "Sam Lee" }],
    ["/tested fail Sam: no email", { outcome: "fail", who: "Sam" }],
    ["/tested failed", { outcome: "fail", who: "" }],
    ["/tested pass", {}],
    ["/tested pass 1", {}],
    ["/tested passable Sam", {}],
    ["/tested", {}],
    ["/testedpass Sam", undefined],
    ["I wrote /tested pass Sam", undefined],
    ["/fix", undefined],
  ])("%s", (body, expected) => {
    expect(parseResult(body)).toEqual(expected);
  });
});

describe("decide", () => {
  it("lets a pull request through when no test is needed", () => {
    expect(run([], { needed: false })).toEqual({
      status: { state: "success", description: "Not needed" },
    });
  });
  it("waits for the checks before asking for a test", () => {
    expect(run([], { checksPassed: false }).post).toBeUndefined();
    expect(state([], { checksPassed: false })).toBe("pending");
    expect(run([])).toMatchObject({
      status: { state: "pending" },
      post: "request",
    });
  });
  it("asks once per commit", () => {
    expect(run([request()]).post).toBeUndefined();
    expect(run([request(other)]).post).toBe("request");
  });
  it("follows the owner's latest answer", () => {
    const pass = says("/tested pass Sam");
    const fail = says("/tested fail Sam: broken");
    expect(run([request(), pass]).status).toEqual({
      state: "success",
      description: "Passed (Sam)",
    });
    expect(state([request(), pass, fail])).toBe("failure");
    expect(state([request(), fail, pass])).toBe("success");
    expect(state([request(), pass, says("/tested")])).toBe("pending");
    expect(state([request(), pass, says("Thanks")])).toBe("success");
  });
  it("ignores answers from anyone else", () => {
    for (const author of ["stranger", "github-actions[bot]", undefined]) {
      const answer = { ...says("/tested pass Sam"), author };
      expect(state([request(), answer])).toBe("pending");
    }
  });
  it("ignores requests from anyone else", () => {
    const fake = { ...request(), author: "stranger" };
    expect(state([fake, says("/tested pass Sam")])).toBe("pending");
  });
  it("needs a new test after a new commit", () => {
    const pass = says("/tested pass Sam");
    expect(state([request(other), pass])).toBe("pending");
    // Written after the new commit, but before it was ready to test.
    expect(state([request(other), pass, request()])).toBe("pending");
    // Back to an earlier commit: the answer was about the other one.
    expect(state([request(), request(other), pass])).toBe("pending");
  });
  it("reminds the owner once, after three days", () => {
    const at = (days) => ({ now: Date.parse(createdAt) + days * day });
    expect(run([request()], at(2.9)).post).toBeUndefined();
    expect(run([request()], at(3)).post).toBe("reminder");
    const reminder = bot(formatReminder({ owner, request: { url: "x" } }));
    expect(run([request(), reminder], at(9)).post).toBeUndefined();
    const pass = says("/tested pass Sam");
    expect(run([request(), pass], at(9)).post).toBeUndefined();
  });
  it("keeps the description within GitHub's limit", () => {
    const long = says(`/tested pass ${"x".repeat(500)}`);
    const { description } = run([request(), long]).status;
    expect(description.length).toBeLessThanOrEqual(140);
  });
});

describe("strictest", () => {
  it("never lets one pull request cover up another", () => {
    const pick = (...states) =>
      strictest(states.map((each) => ({ state: each }))).state;
    expect(pick("success")).toBe("success");
    expect(pick("success", "pending", "success")).toBe("pending");
    expect(pick("pending", "failure")).toBe("failure");
    expect(pick("failure", "error", "success")).toBe("error");
  });
});

describe("formatRequest", () => {
  it("says where to test, when the project has a place for it", () => {
    const testSite = "https://test.example";
    expect(formatRequest({ head, owner, testSite })).toContain(testSite);
    expect(formatRequest({ head, owner })).not.toContain("undefined");
  });
});
