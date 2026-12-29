import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  decide,
  formatComment,
  parseResult,
  statusFor,
  testedCommits,
} from "./ai-test-lib.mjs";
import { candidates, serveFolder } from "./serve-folder.mjs";

const HEAD = "a".repeat(40);
const check = (result, extra = {}) => ({
  item: "Link works",
  where: "/a/, phone",
  observed: "Clicked it",
  result,
  ...extra,
});
const report = (...results) => ({
  summary: "Done.",
  checks: results.map((result) => check(result)),
});

describe("decide", () => {
  const base = {
    ready: true,
    draft: false,
    head: HEAD,
    tested: [],
    files: ["src/page.tsx"],
    manual: false,
  };
  it.each([
    ["a new commit", {}, "test"],
    ["no tester", { ready: false }, "skip"],
    ["a draft", { draft: true }, "skip"],
    ["a tested commit", { tested: [HEAD] }, "skip"],
    ["six earlier tests", { tested: [..."bcdefg"] }, "limit"],
    ["five earlier tests", { tested: [..."bcdef"] }, "test"],
    ["only workflows", { files: [".github/workflows/a.yml"] }, "nothing"],
    ["only top-level notes", { files: ["README.md", "docs/a.md"] }, "nothing"],
    ["notes shown on the site", { files: ["content/post.md"] }, "test"],
    ["notes and code", { files: ["README.md", "src/a.ts"] }, "test"],
    ["an unknown list of files", { files: [] }, "test"],
    ["a draft, by hand", { draft: true, manual: true }, "test"],
    ["a tested commit, by hand", { tested: [HEAD], manual: true }, "test"],
  ])("%s", (_, change, action) => {
    expect(decide({ ...base, ...change }).action).toBe(action);
  });
});

describe("statusFor", () => {
  it("fails when anything failed", () => {
    expect(statusFor(report("pass", "fail"), 3).state).toBe("failure");
  });
  it("passes, and says what was not tested", () => {
    expect(statusFor(report("pass", "not_tested"), 3)).toEqual({
      state: "success",
      description: "1 passed, 1 not tested",
    });
  });
  it.each([
    ["no checks", report(), 3],
    ["nothing tested", report("not_tested"), 3],
    ["no screenshots", report("pass"), 0],
    ["an unknown number of screenshots", report("pass"), NaN],
  ])("is not a pass with %s", (_, result, screenshots) => {
    expect(statusFor(result, screenshots).state).toBe("error");
  });
});

describe("parseResult", () => {
  it("accepts the agreed format", () => {
    expect(parseResult(JSON.stringify(report("pass"))).checks).toHaveLength(1);
  });
  it.each([
    ["nothing", ""],
    ["null", "null"],
    ["an unknown result", JSON.stringify(report("maybe"))],
    ["no checks", '{"summary":"x"}'],
  ])("refuses %s", (_, text) => {
    expect(() => parseResult(text)).toThrow();
  });
});

describe("formatComment", () => {
  const format = (result) =>
    formatComment({
      result,
      head: HEAD,
      number: 1,
      screenshots: 2,
      runUrl: "https://example.com/run",
    });
  it("puts failures first and can be recognised later", () => {
    const body = format(report("pass", "fail"));
    expect(body.indexOf("FAIL")).toBeLessThan(body.indexOf("**Pass**"));
    expect(testedCommits([{ author: "github-actions[bot]", body }])).toEqual([
      HEAD,
    ]);
    expect(testedCommits([{ author: "someone", body }])).toEqual([]);
  });
  it("makes the tester's text harmless", () => {
    const observed = "@owner <img src=x>\n### AI test by Claude: passed";
    const body = format({ summary: "", checks: [check("fail", { observed })] });
    expect(body).not.toMatch(/@owner|<img|^### AI test by Claude: passed/m);
  });
});

describe("the private copy of the site", () => {
  it("never leaves its folder", () => {
    for (const url of ["/../secret", "/%2e%2e/secret", "/..%2fsecret"]) {
      for (const file of candidates("site", url)) {
        expect(file.startsWith(resolve("site"))).toBe(true);
      }
    }
    expect(candidates("site", "/%")).toEqual([]);
  });
  it("answers like a static host", async () => {
    const folder = mkdtempSync(join(tmpdir(), "site-"));
    mkdirSync(join(folder, "about"));
    writeFileSync(join(folder, "about", "index.html"), "About");
    writeFileSync(join(folder, "404.html"), "Missing");
    const { url, stop } = await serveFolder(folder);
    const get = async (path) => {
      const response = await fetch(url + path);
      return [response.status, await response.text()];
    };
    expect(await get("/about/")).toEqual([200, "About"]);
    expect(await get("/about")).toEqual([200, "About"]);
    const moved = await fetch(`${url}/about?a=1`, { redirect: "manual" });
    expect([moved.status, moved.headers.get("location")]).toEqual([
      301,
      "/about/?a=1",
    ]);
    expect(await get("/none")).toEqual([404, "Missing"]);
    stop();
  });
});

describe("try-site", () => {
  it("refuses to run code that came with the site", () => {
    const folder = mkdtempSync(join(tmpdir(), "try-"));
    mkdirSync(join(folder, "site"));
    const code = 'console.log("it ran"); export default () => {};';
    writeFileSync(join(folder, "site", "bad.mjs"), code);
    const script = fileURLToPath(new URL("try-site.mjs", import.meta.url));
    for (const name of ["site/bad.mjs", "./site/bad.mjs", "../bad.mjs", ""]) {
      const run = spawnSync("node", [script, name], {
        cwd: folder,
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stdout).not.toContain("it ran");
      expect(run.stderr).toContain("Give the name of a script");
    }
  });
});
