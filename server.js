const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, "data");
const DATA_FILE = path.join(DATA_DIR, "workspace.json");
const streamClients = new Set();

const defaultWorkspace = {
  workspaceName: "workspace",
  channels: [
    {
      id: "channel-main",
      name: "main",
      docs: [createDoc("untitled")],
    },
  ],
};

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/api/workspace") {
      const workspace = await readWorkspace();
      return sendJson(res, 200, workspace);
    }

    if (req.method === "GET" && url.pathname === "/api/stream") {
      return openStream(req, res);
    }

    if (req.method === "PUT" && url.pathname === "/api/workspace") {
      const body = await parseJsonBody(req);
      const workspace = await readWorkspace();
      workspace.workspaceName = sanitizeText(body.workspaceName, "workspace");

      await writeWorkspace(workspace);
      broadcastWorkspace(workspace, req.headers["x-client-id"], {
        type: "workspace",
      });

      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/channels") {
      const body = await parseJsonBody(req);
      const workspace = await readWorkspace();
      const channelId = createId("channel");
      const doc = createDoc("untitled");
      const channelName = sanitizeText(body.name, "channel");

      workspace.channels.push({
        id: channelId,
        name: channelName,
        docs: [doc],
      });

      await writeWorkspace(workspace);
      broadcastWorkspace(workspace, req.headers["x-client-id"], {
        type: "channel",
        channelId,
        docId: doc.id,
      });

      return sendJson(res, 201, { workspace, channelId, docId: doc.id });
    }

    if (req.method === "POST" && url.pathname === "/api/docs") {
      const body = await parseJsonBody(req);
      const workspace = await readWorkspace();
      const channel = workspace.channels.find((candidate) => candidate.id === body.channelId);

      if (!channel) {
        return sendJson(res, 404, { error: "Channel not found" });
      }

      const doc = createDoc(sanitizeText(body.title, "untitled"));
      channel.docs.push(doc);

      await writeWorkspace(workspace);
      broadcastWorkspace(workspace, req.headers["x-client-id"], {
        type: "doc",
        channelId: channel.id,
        docId: doc.id,
      });

      return sendJson(res, 201, { workspace, docId: doc.id });
    }

    if (req.method === "PUT" && url.pathname.startsWith("/api/docs/")) {
      const docId = url.pathname.split("/").pop();
      const body = await parseJsonBody(req);
      const workspace = await readWorkspace();
      const channel = workspace.channels.find((candidate) => candidate.id === body.channelId);

      if (!channel) {
        return sendJson(res, 404, { error: "Channel not found" });
      }

      const doc = channel.docs.find((candidate) => candidate.id === docId);
      if (!doc) {
        return sendJson(res, 404, { error: "Document not found" });
      }

      doc.title = typeof body.title === "string" ? sanitizeText(body.title, "untitled") : doc.title;
      doc.content = typeof body.content === "string" ? body.content : doc.content;
      doc.style = body.style && typeof body.style === "object" ? body.style : doc.style;
      doc.lastEdited = typeof body.lastEdited === "string" ? body.lastEdited : new Date().toISOString();

      await writeWorkspace(workspace);
      broadcastWorkspace(workspace, req.headers["x-client-id"], {
        type: "doc",
        channelId: channel.id,
        docId: doc.id,
      });

      return sendJson(res, 200, { ok: true });
    }

    return serveStatic(url.pathname, res);
  } catch (error) {
    console.error(error);
    sendJson(res, 500, { error: "Internal server error" });
  }
});

start().catch((error) => {
  console.error("Unable to start IdeaFlow.", error);
  process.exitCode = 1;
});

setInterval(() => {
  for (const client of streamClients) {
    client.write(": ping\n\n");
  }
}, 20000);

async function ensureWorkspaceFile() {
  await fsp.mkdir(DATA_DIR, { recursive: true });

  if (!fs.existsSync(DATA_FILE)) {
    await writeWorkspace(cloneDefaultWorkspace());
  }
}

async function readWorkspace() {
  await ensureWorkspaceFile();
  const raw = await fsp.readFile(DATA_FILE, "utf8");
  return JSON.parse(raw);
}

async function writeWorkspace(workspace) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(DATA_FILE, JSON.stringify(workspace, null, 2), "utf8");
}

function openStream(req, res) {
  res.writeHead(200, {
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "Content-Type": "text/event-stream",
  });

  res.write(": connected\n\n");
  streamClients.add(res);

  req.on("close", () => {
    streamClients.delete(res);
  });
}

function broadcastWorkspace(workspace, sourceClientId, changed) {
  const payload = `event: workspace\ndata:${JSON.stringify({
    workspace,
    changed,
    sourceClientId: sourceClientId || "",
  })}\n\n`;

  for (const client of streamClients) {
    client.write(payload);
  }
}

async function parseJsonBody(req) {
  const chunks = [];

  for await (const chunk of req) {
    chunks.push(chunk);
  }

  if (!chunks.length) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function serveStatic(urlPath, res) {
  const cleanPath = urlPath === "/" ? "/index.html" : decodeURIComponent(urlPath);
  const filePath = path.join(ROOT_DIR, cleanPath);

  if (!filePath.startsWith(ROOT_DIR)) {
    return sendJson(res, 403, { error: "Forbidden" });
  }

  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) {
      return sendJson(res, 404, { error: "Not found" });
    }

    const extension = path.extname(filePath);
    const mimeType = mimeTypes[extension] || "application/octet-stream";
    const file = await fsp.readFile(filePath);
    res.writeHead(200, { "Content-Type": mimeType });
    res.end(file);
  } catch (error) {
    sendJson(res, 404, { error: "Not found" });
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(payload));
}

async function start() {
  await ensureWorkspaceFile();

  server.listen(PORT, () => {
    console.log(`IdeaFlow running at http://localhost:${PORT}`);
  });
}

function cloneDefaultWorkspace() {
  return JSON.parse(JSON.stringify(defaultWorkspace));
}

function createDoc(title) {
  return {
    id: createId("doc"),
    title: sanitizeText(title, "untitled"),
    lastEdited: new Date().toISOString(),
    content: "",
    style: {
      fontFamily: "'Space Grotesk', sans-serif",
      fontSize: "18px",
      lineHeight: "1.8",
      color: "#ffffff",
    },
  };
}

function createId(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeText(value, fallback) {
  const next = String(value || "").trim();
  return next || fallback;
}
