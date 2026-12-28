// A project's starter files must keep fitting the shared workflows they call.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const SHARED = "amuneeb/Automated-Development-Pipeline/.github/workflows/";
const RANK = { none: 0, read: 1, write: 2 };
const load = (path) =>
  parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const required = (settings) =>
  Object.keys(settings).filter((name) => settings[name].required);

const workflows = readdirSync(
  new URL("../templates/.github/workflows/", import.meta.url),
).map((file) => ({
  file,
  workflow: load(`templates/.github/workflows/${file}`),
}));

const calls = workflows.flatMap(({ file, workflow }) =>
  Object.values(workflow.jobs)
    .filter(({ uses }) => uses?.startsWith(SHARED))
    .map((job) => {
      const name = job.uses.slice(SHARED.length).split("@")[0];
      const allowed = job.permissions ?? workflow.permissions;
      return { file, name, job, allowed };
    }),
);

/** Every permission a shared workflow's jobs ask for, including nested ones. */
function needs(name) {
  const { jobs, permissions } = load(`.github/workflows/${name}`);
  return Object.values(jobs).flatMap((job) => [
    ...Object.entries(job.permissions ?? permissions),
    ...(job.uses ? needs(job.uses.split("/").at(-1)) : []),
  ]);
}

describe("templates", () => {
  it("call the shared workflows", () => {
    expect(calls.length).toBe(6);
  });
  it("wait only for workflows that exist", () => {
    const names = workflows.map(({ workflow }) => workflow.name);
    const awaited = workflows.flatMap(
      ({ workflow }) => workflow.on.workflow_run?.workflows ?? [],
    );
    expect(names).toEqual(expect.arrayContaining(awaited));
  });
  it.each(calls)("$file fits $name", ({ name, job, allowed }) => {
    const { inputs = {}, secrets = {} } =
      load(`.github/workflows/${name}`).on.workflow_call ?? {};
    for (const [given, wanted] of [
      [job.with, inputs],
      [job.secrets, secrets],
    ]) {
      const names = Object.keys(given ?? {});
      expect(Object.keys(wanted)).toEqual(expect.arrayContaining(names));
      expect(names).toEqual(expect.arrayContaining(required(wanted)));
    }
    // GitHub refuses to start a workflow that asks for more than it is given.
    for (const [scope, level] of needs(name)) {
      expect(RANK[allowed[scope] ?? "none"], scope).toBeGreaterThanOrEqual(
        RANK[level],
      );
    }
  });
});
