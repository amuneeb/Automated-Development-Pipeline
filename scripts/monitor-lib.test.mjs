import { describe, expect, it } from "vitest";
import {
  decide,
  formatIssue,
  pageProblem,
  pagesIn,
  releaseProblems,
} from "./monitor-lib.mjs";

const bot = "github-actions[bot]";
const url = "https://example.com/";
const issue = (kind, number, author = bot) => ({
  number,
  author,
  body: formatIssue({ kind, problems: ["x"], runUrl: "r" }).body,
});

describe("pagesIn", () => {
  it("lists every address, and none for other content", () => {
    const map = `<url><loc>${url}</loc></url><url><loc>\n${url}a/ </loc></url>`;
    expect(pagesIn(map)).toEqual([url, `${url}a/`]);
    expect(pagesIn("<h1>Not found</h1>")).toEqual([]);
  });
});

describe("pageProblem", () => {
  it("accepts only a page that loads with its heading", () => {
    const page = { url, status: 200, body: '<h1 class="a">Hi</h1>' };
    expect(pageProblem(page)).toBeNull();
    expect(pageProblem({ ...page, body: "" })).toContain("heading");
    expect(pageProblem({ ...page, status: 503 })).toContain("503");
    expect(pageProblem({ url, error: "ENOTFOUND" })).toContain("ENOTFOUND");
  });
});

describe("decide", () => {
  it("opens one issue per problem, however long it lasts", () => {
    const problem = { kind: "site", problems: ["x"] };
    expect(decide({ ...problem, issues: [] }).open).toBe(true);
    expect(decide({ ...problem, issues: [issue("site", 1)] }).open).toBe(false);
  });
  it("does not let a practice run or a stranger hide a real outage", () => {
    const issues = [issue("drill", 1), issue("site", 2, "stranger")];
    expect(decide({ kind: "site", problems: ["x"], issues }).open).toBe(true);
  });
  it("closes only what a healthy check proves is over", () => {
    const issues = ["site", "release", "drill"].map((kind, i) =>
      issue(kind, i + 1),
    );
    const healthy = { problems: [], issues };
    expect(decide({ ...healthy, kind: "site" }).close).toEqual([1, 3]);
    expect(decide({ ...healthy, kind: "release" }).close).toEqual([2]);
    expect(
      decide({ ...healthy, kind: "site", issues: [issue("site", 4, "me")] })
        .close,
    ).toEqual([]);
  });
});

describe("releaseProblems", () => {
  const job = (name, conclusion) => ({ name, conclusion });
  const failed = (...jobs) => releaseProblems({ conclusion: "failure", jobs });
  it("has none for a good release, and no verdict for a cancelled one", () => {
    expect(releaseProblems({ conclusion: "success", jobs: [] })).toEqual([]);
    expect(releaseProblems({ conclusion: "cancelled", jobs: [] })).toBeNull();
  });
  it("says whether the previous version is back", () => {
    const verify = job("release / verify", "failure");
    const build = job("release / rollback / build", "success");
    expect(
      failed(verify, build, job("release / rollback / deploy", "success"))[0],
    ).toContain("was put back");
    expect(
      failed(verify, build, job("release / rollback / deploy", "failure"))[0],
    ).toContain("failed too");
    expect(failed(verify, job("release / rollback", "skipped"))[0]).toContain(
      "no previous version",
    );
    expect(
      failed(
        job("checks / checks", "failure"),
        job("release / verify", "skipped"),
      )[0],
    ).toContain("still live");
    const skipped = [
      job("release / verify", "skipped"),
      job("release / rollback", "skipped"),
    ];
    expect(
      failed(job("release / publish / build", "failure"), ...skipped)[0],
    ).toContain("still live");
    for (const how of ["failure", "timed_out"]) {
      expect(
        failed(
          job("release / publish / build", "success"),
          job("release / publish / deploy", how),
          ...skipped,
        )[0],
      ).toContain("Either version may be live");
    }
  });
});
