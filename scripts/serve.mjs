import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? "127.0.0.1";

const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  try {
    if (!["GET", "HEAD"].includes(req.method ?? "")) {
      send(res, 405, "Method not allowed", { Allow: "GET, HEAD" });
      return;
    }
    const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = decodeURIComponent(requestUrl.pathname);
    const relative = pathname.replace(/^\/+/, "");
    let target = path.resolve(ROOT, relative || "index.html");
    if (target !== ROOT && !target.startsWith(`${ROOT}${path.sep}`)) {
      send(res, 403, "Forbidden");
      return;
    }
    let info = await stat(target).catch(() => null);
    if (info?.isDirectory()) {
      target = path.join(target, "index.html");
      info = await stat(target).catch(() => null);
    }
    if (!info?.isFile()) {
      const fallback = await readFile(path.join(ROOT, "404.html")).catch(() => null);
      send(res, 404, fallback ?? "Not found", { "Content-Type": "text/html; charset=utf-8" });
      return;
    }
    const content = await readFile(target);
    send(res, 200, req.method === "HEAD" ? undefined : content, {
      "Content-Type": TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream",
      "Content-Length": String(content.length),
    });
  } catch (error) {
    send(res, 500, `Internal server error: ${error instanceof Error ? error.message : String(error)}`, {
      "Content-Type": "text/plain; charset=utf-8",
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Job Radar preview: http://${HOST}:${PORT}`);
});
