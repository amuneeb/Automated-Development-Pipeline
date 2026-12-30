import { describe, expect, it } from "vitest";
import { codexArguments } from "./codex-build-lib.mjs";
import { claudeArguments, readClaude } from "./local-ai.mjs";

const after = (args, name) => args[args.indexOf(name) + 1];

describe("claudeArguments", () => {
  it("never lets Claude run commands or use the web", () => {
    const build = claudeArguments({ readOnly: false, schema: "{}" });
    expect(after(build, "--tools")).toBe("Read,Glob,Grep,Edit,Write");
    expect(build).toContain("--safe-mode");
    expect(build).toContain("--strict-mcp-config");
    const review = claudeArguments({ readOnly: true, schema: "{}" });
    expect(after(review, "--tools")).toBe("Read,Glob,Grep");
    expect(after(review, "--permission-mode")).toBe("dontAsk");
  });
});

it("lets Codex only read when it reviews", () => {
  const text = (readOnly) =>
    codexArguments({ folder: "f", schema: "s", answer: "a", readOnly }).join();
  expect(text(true)).toContain('"."="read"');
  expect(text(false)).toContain('"."="write"');
});

describe("readClaude", () => {
  it("only accepts a finished answer", () => {
    const answer = { summary: "x" };
    expect(readClaude(JSON.stringify({ structured_output: answer }))).toBe(
      JSON.stringify(answer),
    );
    expect(() => readClaude('{"result":"x"}')).toThrow();
    expect(() =>
      readClaude(JSON.stringify({ is_error: true, structured_output: answer })),
    ).toThrow();
  });
});
