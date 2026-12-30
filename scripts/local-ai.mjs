// Runs Claude or Codex on the owner's computer. Neither gets a network, a sign-in, or
// anything else of the owner's. Each gets one folder and answers in an agreed format.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BuildError,
  codexArguments,
  personalInstructions,
} from "./codex-build-lib.mjs";

const PROMPTS = new URL("../prompts/", import.meta.url);
const READ = ["Read", "Glob", "Grep"];

function findCodex() {
  if (process.env.CODEX_PATH) return process.env.CODEX_PATH;
  if (process.platform !== "win32") return "codex";
  // The ChatGPT desktop app brings its own copy.
  const app = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "(Get-AppxPackage OpenAI.Codex).InstallLocation",
    ],
    { encoding: "utf8" },
  ).trim();
  const path = join(app, "app", "resources", "codex.exe");
  if (!app || !existsSync(path)) throw new Error("Codex is not installed.");
  return path;
}

function findClaude() {
  if (process.env.CLAUDE_PATH) return process.env.CLAUDE_PATH;
  if (process.platform !== "win32") return "claude";
  // The Claude desktop app brings its own copies: claude-code/VERSION/ID/claude.exe.
  const root = join(process.env.APPDATA ?? "", "Claude", "claude-code");
  const under = (path) =>
    existsSync(path) && statSync(path).isDirectory()
      ? readdirSync(path).map((name) => join(path, name))
      : [];
  const [newest] = under(root)
    .flatMap((version) => [version, ...under(version)])
    .map((path) => join(path, "claude.exe"))
    .filter((path) => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!newest) throw new Error("Claude Code is not installed.");
  return newest;
}

/**
 * Claude may read its folder, and change files there when it builds. It gets no commands,
 * because Claude Code cannot isolate them on Windows. Its own settings folder keeps the
 * owner's instructions, memory, plugins, and connections out.
 */
export const claudeArguments = ({ readOnly, schema }) => [
  "-p",
  "--safe-mode",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--no-session-persistence",
  ...["--setting-sources", "user"],
  ...["--tools", (readOnly ? READ : [...READ, "Edit", "Write"]).join(",")],
  ...["--disallowedTools", "mcp__*"],
  ...["--permission-mode", readOnly ? "dontAsk" : "acceptEdits"],
  ...["--model", "opus"],
  ...["--output-format", "json"],
  ...["--json-schema", schema],
];

/** Where the owner signs Claude in for this program alone. */
export const claudeFolder = (home) => join(home, "..", "claude");

/** What Claude printed, as its answer. */
export function readClaude(text) {
  const { is_error: failed, structured_output: answer } = JSON.parse(text);
  if (failed || !answer) throw new Error("Claude gave no usable answer.");
  return JSON.stringify(answer);
}

/**
 * Has an AI do what the prompts say in a folder. Returns its answer as JSON text. "log"
 * receives everything it printed.
 */
export function runAi({
  ai,
  folder,
  home,
  prompts,
  schema,
  readOnly,
  env,
  timeout,
  log,
}) {
  const input = prompts
    .map((name) => readFileSync(new URL(name, PROMPTS), "utf8"))
    .join("\n");
  const schemaUrl = new URL(schema, PROMPTS);
  const answer = join(home, "answer.json");
  rmSync(answer, { force: true });
  const [command, args, more] =
    ai === "codex"
      ? [
          findCodex(),
          codexArguments({
            ...{ folder, answer, readOnly },
            schema: fileURLToPath(schemaUrl),
          }),
          {},
        ]
      : [
          findClaude(),
          claudeArguments({
            readOnly,
            schema: JSON.stringify(JSON.parse(readFileSync(schemaUrl, "utf8"))),
          }),
          { CLAUDE_CONFIG_DIR: claudeFolder(home) },
        ];
  try {
    const printed = execFileSync(command, args, {
      ...{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      ...{ cwd: folder, input, timeout },
      env: { ...env, ...more },
    });
    log(printed);
    return ai === "codex" ? readFileSync(answer, "utf8") : readClaude(printed);
  } catch (error) {
    log(`${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message}`);
    throw new BuildError(
      `${ai === "codex" ? "Codex" : "Claude"} stopped before finishing. Its log on the owner's computer shows why.`,
    );
  }
}

/** Throws if Codex would load the owner's own instructions, which could end up in public. */
export function checkCodex() {
  const [personal] = personalInstructions(
    process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  );
  if (personal) {
    throw new Error(
      `Codex would load your personal instructions, which could then end up in a public project. Move this file away first: ${personal}`,
    );
  }
}
