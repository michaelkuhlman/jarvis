// Jarvis phone companion: a small web app served to phones on the same network (or over Tailscale).
// Everything lives under /r/<token>/, so a phone needs the full pairing link (QR code in the HUD).
// The token is the only key: treat the link like a password.
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const MAX_PROMPT = 20000;
const MAX_AUDIO = 12 * 1024 * 1024;

const KEYS = {
  esc: "\x1b",
  enter: "\r",
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
  tab: "\t",
  "shift-tab": "\x1b[Z",
  "ctrl-c": "\x03",
  backspace: "\x7f",
  space: " ",
};

function lanAddresses() {
  const out = [];
  const skip = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|Loopback|Bluetooth|Docker|ZeroTier|npcap/i;
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== "IPv4" || a.internal || a.address.startsWith("169.254.")) continue;
      const tailscale = /tailscale/i.test(name) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address);
      if (!tailscale && skip.test(name)) continue;
      out.push({ name, address: a.address, tailscale });
    }
  }
  // Wi-Fi / Ethernet first, Tailscale last
  return out.sort((x, y) => Number(x.tailscale) - Number(y.tailscale) || (/wi-?fi|wlan|ethernet/i.test(y.name) ? 1 : 0) - (/wi-?fi|wlan|ethernet/i.test(x.name) ? 1 : 0));
}

function createRemote(opts) {
  const { root, dataDir, log } = opts;
  const staticDir = path.join(root, "app", "remote");
  const nm = path.join(root, "node_modules");
  const vendor = {
    "vendor/xterm.js": path.join(nm, "@xterm", "xterm", "lib", "xterm.js"),
    "vendor/xterm.css": path.join(nm, "@xterm", "xterm", "css", "xterm.css"),
    "vendor/addon-fit.js": path.join(nm, "@xterm", "addon-fit", "lib", "addon-fit.js"),
  };
  const STATIC = new Set(["index.html", "app.js", "styles.css", "sw.js", "icon-180.png", "icon-192.png", "icon-512.png"]);
  const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".wav": "audio/wav", ".webmanifest": "application/manifest+json" };

  let server = null;
  let token = "";
  let port = 0;
  let lastError = "";
  const clients = new Set(); // { res, screen, cid }
  const history = []; // chat items for phones that connect later
  const audio = new Map(); // id -> file path (phone replies)

  function remember(item) {
    history.push({ ...item, ts: Date.now() });
    while (history.length > 60) history.shift();
  }

  function sse(res, type, payload) {
    try {
      res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {}
  }

  function broadcast(type, payload, { screenOnly = false, remember: keep = false } = {}) {
    if (keep) remember({ type, ...payload });
    for (const c of clients) if (!screenOnly || c.screen) sse(c.res, type, payload);
  }

  function tokenOk(t) {
    if (!token || typeof t !== "string" || t.length !== token.length) return false;
    return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(token));
  }

  function headers(type, extra = {}) {
    return {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'",
      ...extra,
    };
  }

  function json(res, code, obj) {
    res.writeHead(code, headers("application/json; charset=utf-8"));
    res.end(JSON.stringify(obj));
  }

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on("data", (c) => {
        n += c.length;
        if (n > limit) {
          reject(new Error("too large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  function sendFile(res, file, type) {
    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(404, headers("text/plain"));
        return res.end("not found");
      }
      res.writeHead(200, headers(type));
      res.end(buf);
    });
  }

  function manifest() {
    return JSON.stringify({
      name: "Jarvis",
      short_name: "Jarvis",
      description: "Talk to Claude Code on your PC",
      start_url: "./",
      scope: "./",
      display: "standalone",
      orientation: "portrait",
      background_color: "#02060c",
      theme_color: "#02060c",
      icons: [
        { src: "icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "icon-512.png", sizes: "512x512", type: "image/png" },
        { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://x");
    const m = url.pathname.match(/^\/r\/([0-9a-f]{16,128})(\/.*)?$/);
    if (!m || !tokenOk(m[1])) {
      res.writeHead(404, headers("text/plain"));
      return res.end("Jarvis: open the full link from the PC (Phone button in the Jarvis title bar).");
    }
    const sub = (m[2] || "/").slice(1); // "" | "app.js" | "api/..."
    if (!m[2]) {
      res.writeHead(302, { location: `/r/${m[1]}/` });
      return res.end();
    }
    try {
      if (req.method === "GET" && (sub === "" || STATIC.has(sub))) {
        const f = sub === "" ? "index.html" : sub;
        return sendFile(res, path.join(staticDir, f), TYPES[path.extname(f)] || "application/octet-stream");
      }
      if (req.method === "GET" && sub === "manifest.webmanifest") {
        res.writeHead(200, headers(TYPES[".webmanifest"]));
        return res.end(manifest());
      }
      if (req.method === "GET" && vendor[sub]) return sendFile(res, vendor[sub], TYPES[path.extname(sub)]);

      if (req.method === "GET" && sub === "api/state") return json(res, 200, { ...opts.getState(), history });

      if (req.method === "GET" && sub === "api/events") {
        res.writeHead(200, headers("text/event-stream", { connection: "keep-alive", "x-accel-buffering": "no" }));
        res.write("retry: 2000\n\n");
        const c = { res, screen: url.searchParams.get("screen") === "1", cid: String(url.searchParams.get("cid") || "").slice(0, 40) };
        clients.add(c);
        opts.onClients && opts.onClients(clients.size);
        sse(res, "hello", { ...opts.getState(), history });
        if (c.screen) sse(res, "snapshot", opts.getScreen());
        req.on("close", () => {
          clients.delete(c);
          opts.onClients && opts.onClients(clients.size);
        });
        return;
      }

      if (req.method === "GET" && sub.startsWith("api/audio/")) {
        const id = sub.slice(10).replace(/\.wav$/, "");
        const f = audio.get(id);
        if (!f) return json(res, 404, { error: "gone" });
        return sendFile(res, f, "audio/wav");
      }

      if (req.method !== "POST") return json(res, 405, { error: "method" });

      if (sub === "api/prompt") {
        const body = JSON.parse((await readBody(req, MAX_PROMPT * 4)).toString("utf8") || "{}");
        const text = String(body.text || "").slice(0, MAX_PROMPT).trim();
        if (!text) return json(res, 400, { error: "empty" });
        const ok = opts.onPrompt(text, String(body.cid || "").slice(0, 40));
        return json(res, ok ? 200 : 409, ok ? { ok: true } : { error: "Claude Code isn't running. Tap NEW to start a session." });
      }
      if (sub === "api/keys") {
        const body = JSON.parse((await readBody(req, 8000)).toString("utf8") || "{}");
        let data = "";
        if (body.key && KEYS[body.key]) data = KEYS[body.key];
        else if (/^[0-9]$/.test(String(body.key || ""))) data = String(body.key);
        else if (typeof body.text === "string") data = body.text.slice(0, 4000);
        if (!data) return json(res, 400, { error: "key" });
        return json(res, opts.onKeys(data) ? 200 : 409, { ok: true });
      }
      if (sub === "api/session") {
        const body = JSON.parse((await readBody(req, 1000)).toString("utf8") || "{}");
        opts.onSession(body.mode === "resume" ? "resume" : "new");
        return json(res, 200, { ok: true });
      }
      if (sub === "api/transcribe") {
        const buf = await readBody(req, MAX_AUDIO);
        if (buf.length < 1000 || buf.slice(0, 4).toString("latin1") !== "RIFF") return json(res, 400, { error: "expected a WAV recording" });
        const text = await opts.transcribe(buf);
        return json(res, 200, { text });
      }
      if (sub === "api/speak") {
        const body = JSON.parse((await readBody(req, 8000)).toString("utf8") || "{}");
        const id = await opts.speak(String(body.text || "").slice(0, 600));
        return json(res, id ? 200 : 500, id ? { url: `api/audio/${id}.wav` } : { error: "voice unavailable" });
      }
      return json(res, 404, { error: "unknown" });
    } catch (e) {
      log(`remote ${req.method} ${sub}: ${e.message}`);
      if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
    }
  }

  function addAudio(id, file) {
    audio.set(id, file);
    // keep the last 20 replies; delete older files
    while (audio.size > 20) {
      const [old, f] = audio.entries().next().value;
      audio.delete(old);
      fs.unlink(f, () => {});
    }
  }

  function start(p, t) {
    stop();
    token = t;
    port = p;
    lastError = "";
    server = http.createServer((req, res) => {
      handle(req, res).catch((e) => log(`remote handler: ${e.message}`));
    });
    server.keepAliveTimeout = 30000;
    server.on("error", (e) => {
      lastError = e.code === "EADDRINUSE" ? `Port ${port} is already in use` : e.message;
      log(`remote server error: ${e.message}`);
    });
    const hb = setInterval(() => {
      for (const c of clients) {
        try {
          c.res.write(": ping\n\n");
        } catch {}
      }
    }, 20000);
    server.on("close", () => clearInterval(hb));
    server.listen(port, "0.0.0.0", () => log(`phone server on 0.0.0.0:${port}`));
  }

  function stop() {
    for (const c of clients) {
      try {
        c.res.end();
      } catch {}
    }
    clients.clear();
    if (server) {
      try {
        server.close();
      } catch {}
      server = null;
    }
  }

  function info() {
    const pathPart = `/r/${token}/`;
    const host = os.hostname();
    const urls = lanAddresses().map((a) => ({ label: a.tailscale ? "Tailscale" : a.name, url: `http://${a.address}:${port}${pathPart}`, tailscale: a.tailscale }));
    urls.push({ label: "PC name", url: `http://${host.toLowerCase()}.local:${port}${pathPart}`, tailscale: false });
    return { running: !!server && server.listening, port, error: lastError, urls, clients: clients.size };
  }

  return { start, stop, broadcast, remember, addAudio, info, dataDir };
}

module.exports = { createRemote, lanAddresses };
