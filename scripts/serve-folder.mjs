// Serves a folder of built files on this machine only, the way a static host does.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";

const TYPES = {
  ".css": "text/css",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".mjs": "text/javascript",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
};

/** Files that could answer an address, best first. None may leave the folder. */
export function candidates(folder, url) {
  let path;
  try {
    path = decodeURIComponent(new URL(url, "http://localhost").pathname);
  } catch {
    return [];
  }
  const root = resolve(folder);
  const names = path.endsWith("/")
    ? [`${path}index.html`]
    : [path, `${path}.html`, `${path}/index.html`];
  return names
    .map((name) => resolve(root, `.${name}`))
    .filter((file) => file.startsWith(root + sep));
}

async function firstFile(files) {
  for (const file of files) {
    try {
      return { file, body: await readFile(file) };
    } catch {
      // Try the next one.
    }
  }
}

/** Starts the server on a free port and returns its address and how to stop it. */
export async function serveFolder(folder) {
  const server = createServer(async (request, response) => {
    const found = await firstFile(candidates(folder, request.url));
    const { pathname, search } = new URL(request.url, "http://localhost");
    // Without the slash, the page's relative links would point elsewhere.
    if (
      found?.file.endsWith(`${sep}index.html`) &&
      !/(\/|\.html)$/.test(pathname)
    ) {
      const location = `/${pathname.replace(/^\/+/, "")}/${search}`;
      response.writeHead(301, { location }).end();
      return;
    }
    const answer = found ?? (await firstFile([resolve(folder, "404.html")]));
    response.writeHead(found ? 200 : 404, {
      "content-type":
        TYPES[extname(answer?.file ?? "")] ?? "application/octet-stream",
    });
    response.end(answer?.body ?? "Not found");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
