// Writes down what a reviewer reads. The change's code must already be in "pr".
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isInstructions } from "./ai-review-lib.mjs";

export function writeReviewInput({ folder, pull, issues, base, head, git }) {
  const code = join(folder, "pr");
  mkdirSync(join(folder, "review-input"), { recursive: true });
  writeFileSync(
    join(folder, "review-input", "request.md"),
    [
      `# Pull request: ${pull.title}`,
      pull.body,
      ...issues.flatMap(({ title, body }) => [
        `# Linked issue: ${title}`,
        body,
      ]),
    ].join("\n\n"),
  );
  const patch = git(
    ...["-C", code, "diff", "--no-ext-diff", "--no-textconv"],
    `${base}...${head}`,
    ...["--", ".", ":(exclude,glob)**/package-lock.json"],
  );
  if (patch.length > 400_000) {
    throw new Error("This pull request is too large to review automatically.");
  }
  writeFileSync(join(folder, "review-input", "changes.patch"), patch);

  // The reviewer still sees changes to these in the patch. Links could lead it
  // to files outside the pull request.
  const files = git("-C", code, "ls-files", "-s", "-z").split("\0");
  for (const [mode, path] of files
    .filter(Boolean)
    .map((line) => [line.slice(0, 6), line.slice(line.indexOf("\t") + 1)])) {
    if (mode === "120000" || isInstructions(path)) {
      rmSync(join(code, path), { force: true });
    }
  }
}
