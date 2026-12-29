// Runs one of the tester's scripts in a real browser against the built site.
// Usage: node try-site.mjs <script.mjs>, from the folder that holds "site".
// The browser can only reach this private copy, so a test never touches a real
// service. Set PLAYWRIGHT_CHANNEL=msedge to use an installed browser.
import { lstatSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serveFolder } from "./serve-folder.mjs";

const TIME_LIMIT = 120_000;

// Only the tester's own scripts, which sit next to "site". Code that came with the
// site must never run outside the browser.
const name = process.argv[2] ?? "";
if (!/^[\w-]+\.mjs$/.test(name) || !lstatSync(name).isFile()) {
  console.error(
    "Give the name of a script in this folder, such as check-1.mjs.",
  );
  process.exit(1);
}

// Loaded only now, because it is slow and a refused script does not need it.
const { chromium } = await import("playwright");
const { url, stop } = await serveFolder("site");
const browser = await chromium.launch({
  channel: process.env.PLAYWRIGHT_CHANNEL,
});
const timer = setTimeout(() => {
  console.error("Stopped after two minutes. Split this script into parts.");
  process.exit(1);
}, TIME_LIMIT);

/** Opens a fresh window. Takes Playwright's context options. */
async function open(options = {}) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...options,
    baseURL: url,
    serviceWorkers: "block",
  });
  await context.route(
    (address) => address.origin !== url,
    (route) => {
      console.log(`Blocked outside request: ${route.request().url()}`);
      return route.abort();
    },
  );
  await context.routeWebSocket(/.*/, (socket) => {
    console.log(`Blocked live connection: ${socket.url()}`);
    return socket.close();
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`Page error: ${error.message}`));
  return page;
}

/** Saves a picture of what is on screen as evidence. */
async function shot(page, name) {
  mkdirSync("evidence", { recursive: true });
  const file = `evidence/${name.replace(/[^a-z0-9-]+/gi, "-")}.png`;
  await page.screenshot({ path: file });
  console.log(`Saved ${file}`);
}

try {
  const script = await import(pathToFileURL(resolve(name)));
  await script.default({ open, shot });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await browser.close();
  stop();
}
