// Forwards a Claude Code hook event to the running Jarvis app over localhost.
// It never prints anything and always exits 0, so it cannot change what Claude does.
// Only Jarvis sessions load it (via --settings); JARVIS_PORT / JARVIS_TOKEN come from the app.
import http from "node:http";

const port = Number(process.env.JARVIS_PORT || 0);
const token = process.env.JARVIS_TOKEN || "";
const done = () => process.exit(0);
setTimeout(done, 2500).unref();

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("error", done);
process.stdin.on("end", () => {
  if (!port) return done();
  let body = raw;
  try {
    const ev = JSON.parse(raw);
    // Tool inputs can be whole files; the HUD only needs a glance.
    if (ev.tool_input && typeof ev.tool_input === "object") {
      for (const [k, v] of Object.entries(ev.tool_input)) {
        if (typeof v === "string" && v.length > 400) ev.tool_input[k] = v.slice(0, 400) + "…";
        else if (v && typeof v === "object") ev.tool_input[k] = "[object]";
      }
    }
    delete ev.tool_response;
    body = JSON.stringify(ev);
  } catch {
    /* forward as-is */
  }
  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      path: "/hook",
      method: "POST",
      timeout: 1500,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        "x-jarvis-token": token,
      },
    },
    (res) => {
      res.resume();
      res.on("end", done);
    },
  );
  req.on("error", done);
  req.on("timeout", () => {
    req.destroy();
    done();
  });
  req.end(body);
});
