// Jarvis: Electron main process.
// Hosts the real Claude Code TUI in a pseudo-terminal, runs the Python voice engine,
// and receives Claude Code hook events over localhost so it knows what to say out loud.
"use strict";

const { app, BrowserWindow, ipcMain, globalShortcut, clipboard, shell, Menu, screen, dialog, systemPreferences } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");
const crypto = require("node:crypto");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { createRemote } = require("./remote-server");
const PKG = require("../package.json");

const ROOT = path.resolve(__dirname, "..");
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
// An app opened from the Finder gets a bare PATH: add the places setup-mac.sh and Claude Code install to.
if (!WIN) {
  const extra = [path.join(ROOT, ".tools", "bin"), path.join(ROOT, ".tools", "node", "bin"), path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  process.env.PATH = [...new Set([...extra, ...String(process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin").split(":").filter(Boolean)])].join(":");
}
// JARVIS_DATA_DIR / JARVIS_USER_DATA let a test copy run beside the real one without sharing settings.
const DATA = process.env.JARVIS_DATA_DIR ? path.resolve(process.env.JARVIS_DATA_DIR) : path.join(ROOT, "data");
if (process.env.JARVIS_USER_DATA) app.setPath("userData", path.resolve(process.env.JARVIS_USER_DATA));
fs.mkdirSync(DATA, { recursive: true });
const SETTINGS_PATH = path.join(DATA, "settings.json");
const LOG_PATH = path.join(DATA, "jarvis.log");
const PY = WIN ? path.join(ROOT, "venv", "Scripts", "python.exe") : path.join(ROOT, "venv", "bin", "python");
const ENGINE = path.join(ROOT, "engine", "engine.py");
const HOOK = path.join(ROOT, "hooks", "jarvis-hook.mjs").replace(/\\/g, "/");
// data/persona.md (yours, never touched by updates) wins over the shipped app/persona.md.
// {{NAME}} and {{ADDRESS}} in it are filled in from the first-run "what should I call you?" step.
const PERSONA_SRC = fs.existsSync(path.join(DATA, "persona.md")) ? path.join(DATA, "persona.md") : path.join(ROOT, "app", "persona.md");
const PERSONA = path.join(DATA, "tmp", "persona.md");
const UPDATE_REPORT = path.join(DATA, "update-report.json");
const PENDING_SETUP = path.join(DATA, "pending-setup");
const PHONE_TMP = path.join(DATA, "tmp", "phone");
const CLAUDE_SETTINGS = path.join(DATA, "claude-settings.json");
const ICON = path.join(ROOT, "assets", WIN ? "jarvis.ico" : "jarvis.png");
// Test hooks (never set by the desktop shortcut):
//   JARVIS_SCREENSHOT=path.png  JARVIS_SCREENSHOT_AT=8000,20000   save PNGs at those ms, then quit
//   JARVIS_ENGINE_TEST=1  JARVIS_TEST_FEED=a.wav;b.wav          engine reads WAVs instead of the mic
//   JARVIS_EXTRA_ARGS="--model haiku"                            extra claude flags
const SCREENSHOT = process.env.JARVIS_SCREENSHOT || "";
const ENGINE_TEST = process.env.JARVIS_ENGINE_TEST === "1";
const TEST_FEED = (process.env.JARVIS_TEST_FEED || "").split(";").filter(Boolean);
const EXTRA_ARGS = (process.env.JARVIS_EXTRA_ARGS || "").split(" ").filter(Boolean);

const DEFAULTS = {
  cwd: os.homedir(), // the folder Claude Code works in (Settings > Working folder)
  claudeArgs: ["--dangerously-skip-permissions"], // add "--chrome" in data/settings.json for Claude in Chrome
  ttsEngine: "piper", // "piper" (Jarvis voice) | "kokoro"
  piperQuality: "high", // "high" | "medium"
  voice: "bm_george", // Kokoro voice
  speed: 1.0,
  fx: true,
  tts: true,
  mic: true,
  acks: true,
  greeting: true,
  checkins: true, // a spoken "still working on it" when a task runs long
  checkinSeconds: 120,
  followupSeconds: 8,
  countdownMs: 2000,
  wakeThreshold: 0.5,
  endpointSilence: 1.6, // seconds of silence before Jarvis decides you have finished speaking
  micBoost: 1.0, // software mic boost for quiet microphones (1 = off)
  sttModel: "base.en",
  hotkey: "Control+Alt+J",
  fontSize: 14,
  lastSessionId: "",
  bounds: null,
  remote: true, // phone companion on the local network
  remotePort: 8765,
  remoteToken: "",
  phoneSpeakOnPc: false, // also speak replies to phone requests on the PC speakers
  userName: "", // asked on first start
  address: "sir", // "sir" | "ma'am" | "name": how Jarvis addresses the user
};

// ------------------------------------------------------------------ utils

function log(msg) {
  try {
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8").replace(/^﻿/, "")) };
  } catch {
    return { ...DEFAULTS };
  }
}
let settings = loadSettings();
if (!/^[0-9a-f]{32,128}$/.test(settings.remoteToken || "")) {
  settings.remoteToken = crypto.randomBytes(24).toString("hex");
}
function saveSettings() {
  try {
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
  } catch (e) {
    log(`settings save failed: ${e.message}`);
  }
}

// Claude Code: the native install (~/.local/bin), else claude.exe on PATH, else an npm install (run its cli.js with node).
let claudeCmd = null;
// How Jarvis addresses the user: "sir", "ma'am" or their name.
function addr() {
  if (settings.address === "name" && settings.userName) return settings.userName;
  return settings.address === "ma'am" ? "ma'am" : settings.address === "name" ? "sir" : settings.address || "sir";
}
function Addr() {
  const a = addr();
  return a.charAt(0).toUpperCase() + a.slice(1);
}

// The account's full name, offered as the default on the first-run name question.
function suggestedName() {
  let full = "";
  try {
    if (MAC) full = require("node:child_process").execFileSync("id", ["-F"], { encoding: "utf8", timeout: 4000 }).trim();
    const out = !WIN ? "" : require("node:child_process").execFileSync("net", ["user", os.userInfo().username], { encoding: "utf8", windowsHide: true, timeout: 4000 });
    const m = out.match(/^Full Name\s+(.+)$/m);
    if (m) full = m[1].trim();
  } catch {}
  const base = full || os.userInfo().username || "";
  const first = base.split(/[\s._-]+/)[0] || "";
  return first ? first.charAt(0).toUpperCase() + first.slice(1) : "";
}

function writePersona() {
  let text = "";
  try {
    text = fs.readFileSync(PERSONA_SRC, "utf8");
  } catch {}
  const name = settings.userName || "not known yet";
  text = text.replace(/\{\{NAME\}\}/g, name).replace(/\{\{ADDRESS\}\}/g, addr());
  fs.mkdirSync(path.dirname(PERSONA), { recursive: true });
  fs.writeFileSync(PERSONA, text);
  return PERSONA;
}

function findClaude() {
  if (claudeCmd) return claudeCmd.exe;
  if (!WIN) {
    const found = process.env.PATH.split(":").map((d) => path.join(d, "claude")).find((p) => fs.existsSync(p));
    if (!found) return "claude"; // not remembered, so RESUME / NEW finds it once it is installed
    claudeCmd = { exe: found, pre: [] };
    return claudeCmd.exe;
  }
  const local = path.join(os.homedir(), ".local", "bin", "claude.exe");
  if (fs.existsSync(local)) claudeCmd = { exe: local, pre: [] };
  else {
    const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
    const onPath = dirs.map((d) => path.join(d, "claude.exe")).find((p) => fs.existsSync(p));
    const npmCli = path.join(process.env.APPDATA || "", "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    const node = dirs.map((d) => path.join(d, "node.exe")).find((p) => fs.existsSync(p));
    if (onPath) claudeCmd = { exe: onPath, pre: [] };
    else if (fs.existsSync(npmCli) && node) claudeCmd = { exe: node, pre: [npmCli] };
    else claudeCmd = { exe: "claude.exe", pre: [] };
  }
  return claudeCmd.exe;
}

let win = null;
function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ------------------------------------------------------------------ hook server

const hookToken = crypto.randomBytes(16).toString("hex");
let hookPort = 0;
let busy = false;
let turnFromVoice = false;
let lastVoiceSendAt = 0;
let turnFromPhone = ""; // client id of the phone that sent the current turn
let lastPhoneSendAt = 0;
let lastPhoneCid = "";

const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/hook" || req.headers["x-jarvis-token"] !== hookToken) {
    res.writeHead(403);
    return res.end();
  }
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (c) => {
    body += c;
    if (body.length > 4e6) req.destroy();
  });
  req.on("end", () => {
    res.writeHead(204);
    res.end();
    try {
      onHook(JSON.parse(body));
    } catch (e) {
      log(`bad hook body: ${e.message}`);
    }
  });
});

function toolDetail(name, input = {}) {
  const pick = (...keys) => {
    for (const k of keys) if (typeof input[k] === "string" && input[k]) return input[k];
    return "";
  };
  let d = "";
  switch (name) {
    case "Bash":
    case "PowerShell":
      d = pick("description", "command");
      break;
    case "Read":
    case "Write":
    case "Edit":
    case "NotebookEdit":
      d = pick("file_path", "notebook_path");
      d = d ? path.basename(d) : "";
      break;
    case "Grep":
    case "Glob":
      d = pick("pattern");
      break;
    case "WebFetch":
      d = pick("url");
      break;
    case "WebSearch":
      d = pick("query");
      break;
    case "Agent":
    case "Task":
      d = pick("description");
      break;
    case "Skill":
      d = pick("skill");
      break;
    default:
      d = pick("description", "action", "url", "query", "text", "prompt", "command");
  }
  return d.replace(/\s+/g, " ").slice(0, 120);
}

function prettyTool(name) {
  if (name.startsWith("mcp__claude-in-chrome__")) return "Chrome · " + name.slice(23).replace(/_/g, " ");
  if (name.startsWith("mcp__")) return name.split("__").slice(1).join(" · ").replace(/_/g, " ");
  return name;
}

// The spoken line Claude was asked to append ("🔊 ..."), or a short fallback.
function spokenFrom(text) {
  if (!text) return "";
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^(?:[*_>]*\s*)?(?:🔊|\u{1F50A})\s*[:\-]?\s*(.+?)[*_]*$/u);
    if (m) return m[1].trim();
  }
  // Fallback: the first sentence or two of the plain text.
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/^\s*[#>*\-|].*$/gm, (l) => l.replace(/^[\s#>*\-|]+/, ""))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = plain.match(/[^.!?]+[.!?]+/g) || [plain];
  let out = "";
  for (const s of sentences) {
    if ((out + s).split(" ").length > 32) break;
    out += s;
    if (out.length > 90) break;
  }
  return (out || plain.split(" ").slice(0, 28).join(" ")).trim();
}

function displayText(text) {
  return (text || "")
    .split(/\r?\n/)
    .filter((l) => !/^(?:[*_>]*\s*)?🔊/u.test(l.trim()))
    .join("\n")
    .trim();
}

function onHook(ev) {
  const name = ev.hook_event_name;
  switch (name) {
    case "SessionStart":
      send("hook", { type: "session", id: ev.session_id, source: ev.source });
      break;
    case "UserPromptSubmit": {
      // Remember the session for RESUME only once it has a real conversation (an empty one has no transcript).
      if (ev.session_id && settings.lastSessionId !== ev.session_id) {
        settings.lastSessionId = ev.session_id;
        saveSettings();
      }
      busy = true;
      startTurnClock();
      const fromPhone = Date.now() - lastPhoneSendAt < 4000 ? lastPhoneCid || "phone" : "";
      const fromVoice = !fromPhone && Date.now() - lastVoiceSendAt < 4000;
      turnFromVoice = fromVoice;
      turnFromPhone = fromPhone;
      if (!fromVoice) {
        engineCmd({ cmd: "stop", reason: fromPhone ? "phone prompt" : "typed prompt" });
        engineCmd({ cmd: "cancel" });
      }
      const prompt = String(ev.prompt || "");
      send("hook", { type: "prompt", prompt: prompt.slice(0, 400), voice: fromVoice, phone: !!fromPhone });
      remote.broadcast("prompt", { text: prompt.slice(0, 4000), via: fromPhone ? "phone" : fromVoice ? "voice" : "keyboard", cid: fromPhone }, { remember: true });
      remote.broadcast("busy", { busy: true });
      break;
    }
    case "PreToolUse": {
      turnTools++;
      const tool = prettyTool(ev.tool_name || "?");
      const detail = toolDetail(ev.tool_name || "", ev.tool_input);
      send("hook", { type: "tool", tool, raw: ev.tool_name, detail });
      remote.broadcast("tool", { tool, detail });
      break;
    }
    case "Stop": {
      busy = false;
      endTurnClock();
      const msg = ev.last_assistant_message || "";
      const spoken = spokenFrom(msg);
      const followup = turnFromVoice && settings.followupSeconds > 0 ? settings.followupSeconds : 0;
      const text = displayText(msg);
      send("hook", { type: "stop", spoken, text: text.slice(0, 4000), background: (ev.background_tasks || []).length, phone: !!turnFromPhone });
      const replyId = `r${Date.now()}`;
      remote.broadcast("reply", { id: replyId, text: text.slice(0, 12000), spoken, cid: turnFromPhone }, { remember: true });
      remote.broadcast("busy", { busy: false });
      if (turnFromPhone && spoken) phoneAudio(replyId, spoken, turnFromPhone);
      if (settings.tts && spoken && (!turnFromPhone || settings.phoneSpeakOnPc)) engineCmd({ cmd: "speak", text: spoken, id: replyId, kind: "reply", followup });
      turnFromVoice = false;
      turnFromPhone = "";
      break;
    }
    case "StopFailure": {
      busy = false;
      endTurnClock();
      const error = String(ev.error || ev.message || "The request failed").slice(0, 300);
      send("hook", { type: "failure", error });
      remote.broadcast("failure", { error }, { remember: true });
      remote.broadcast("busy", { busy: false });
      if (settings.tts && !turnFromPhone) engineCmd({ cmd: "speak", text: `I'm afraid that request failed, ${addr()}. The details are on screen.`, id: `f${Date.now()}`, kind: "reply" });
      turnFromVoice = false;
      turnFromPhone = "";
      break;
    }
    case "Notification": {
      const m = String(ev.message || "");
      log(`notification: ${m} (${ev.notification_type || ""})`);
      send("hook", { type: "notice", message: m });
      if (!/waiting for your input/i.test(m)) remote.broadcast("notice", { message: m }, { remember: true });
      if (settings.tts && /permission|approve|needs your|question/i.test(m) && !/waiting for your input/i.test(m)) {
        engineCmd({ cmd: "speak", text: `${Addr()}, I need a decision from you on screen.`, id: `n${Date.now()}`, kind: "notice" });
      }
      break;
    }
  }
}


// ------------------------------------------------------------------ JARVIS extras: check-ins and instant answers

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
// Small numbers as words, so every voice says them the same way.
function says(n) {
  n = Math.round(n);
  if (n < 0) return "minus " + says(-n);
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? "-" + ONES[n % 10] : "");
  if (n < 1000) return ONES[Math.floor(n / 100)] + " hundred" + (n % 100 ? " and " + says(n % 100) : "");
  return String(n);
}
function saysMinutes(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return m === 1 ? "a minute" : `${says(m)} minutes`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return `${h === 1 ? "an hour" : says(h) + " hours"}${r ? ` and ${r === 1 ? "a minute" : says(r) + " minutes"}` : ""}`;
}
function saysTime(d = new Date()) {
  const h = d.getHours();
  const m = d.getMinutes();
  const h12 = h % 12 || 12;
  if (m === 0) return h === 0 ? "midnight" : h === 12 ? "noon" : `${says(h12)} o'clock`;
  const mm = m < 10 ? `oh ${says(m)}` : says(m);
  return `${says(h12)} ${mm} ${h < 12 ? "a m" : "p m"}`;
}

// While Claude works on a long task, Jarvis says once that it is still at it, as a butler would.
let turnStartedAt = 0;
let turnTools = 0;
let checkinTimer = null;
function startTurnClock() {
  turnStartedAt = Date.now();
  turnTools = 0;
  clearTimeout(checkinTimer);
  const secs = Number(settings.checkinSeconds) || 120;
  if (!settings.checkins) return;
  checkinTimer = setTimeout(() => {
    checkinTimer = null;
    if (!busy || !settings.tts || turnFromPhone) return;
    // Never talk over the user, a reply, or a menu Claude is waiting on.
    if (engineSpeaking || ["listening", "transcribing", "followup"].includes(engineState)) return;
    const n = turnTools;
    const w = says(n);
    const steps = n > 1 ? ` ${w.charAt(0).toUpperCase() + w.slice(1)} steps so far.` : "";
    const lines = [
      `Still working on it, ${addr()}.${steps}`,
      `This one is taking a little while, ${addr()}.${steps}`,
      `Still at it, ${addr()}. I'll tell you the moment it's done.`,
    ];
    engineCmd({ cmd: "speak", text: lines[Math.floor(Math.random() * lines.length)], id: `c${Date.now()}`, kind: "notice" });
    send("hook", { type: "notice", message: `Check-in: still working after ${Math.round((Date.now() - turnStartedAt) / 1000)} s, ${n} tool calls` });
  }, Math.max(30, secs) * 1000);
}
function endTurnClock() {
  clearTimeout(checkinTimer);
  checkinTimer = null;
}

let appStartedAt = Date.now();
// Things Jarvis answers itself, instantly, without bothering Claude. Returns the spoken line, or "" to pass it on.
function instantAnswer(text) {
  const t = String(text || "").toLowerCase().replace(/^(hey |ok |okay )?jarvis[,.!]?\s*/, "").replace(/[.!?,]+/g, "").replace(/\s+/g, " ").trim();
  if (/^(what time is it|what's the time|what is the time|time check|the time|what time is it now)( please)?$/.test(t)) {
    return `It's ${saysTime()}, ${addr()}.`;
  }
  if (/^(what's the date|what is the date|what's today's date|what is today's date|what day is it|what day is it today|what's today)( please)?$/.test(t)) {
    const d = new Date();
    const day = d.toLocaleDateString("en-US", { weekday: "long" });
    const month = d.toLocaleDateString("en-US", { month: "long" });
    return `It's ${day}, ${month} ${ordinal(d.getDate())}, ${addr()}.`;
  }
  if (/^(status report|system status|systems check|status check|run a systems check|give me a status report|how are (we|you) doing|sitrep)( please)?$/.test(t)) {
    const memUsed = Math.round((1 - os.freemem() / os.totalmem()) * 100);
    const memLine = memUsed >= 90 ? `Memory is running hot at ${says(memUsed)} percent; I'd close something.` : `Memory at ${says(memUsed)} percent.`;
    const claude = !term ? "Claude Code is offline." : busy ? `Claude is mid-task, ${saysMinutes(Date.now() - turnStartedAt)} in, ${says(turnTools)} steps so far.` : "Claude is idle and awaiting instructions.";
    const parts = [engineStatus.mic && engineStatus.wake && engineStatus.stt && engineStatus.tts ? `All systems nominal, ${addr()}.` : `Running with a fault, ${addr()}; details on screen.`, memLine, claude, `I've been online for ${saysMinutes(Date.now() - appStartedAt)}.`];
    return `${parts.join(" ")}`;
  }
  return "";
}
function ordinal(n) {
  const special = { 1: "first", 2: "second", 3: "third", 5: "fifth", 8: "eighth", 9: "ninth", 12: "twelfth", 20: "twentieth", 30: "thirtieth" };
  if (special[n]) return special[n];
  if (n > 20 && n % 10) return `${TENS[Math.floor(n / 10)]}-${ordinal(n % 10)}`;
  return says(n) + "th";
}

// ------------------------------------------------------------------ Claude Code in a pty

let pty = null;
let term = null;
let termSize = { cols: 120, rows: 34 };
let ptyBuf = "";
let ptyFlush = null;

function writeClaudeSettings() {
  // Hooks run in Git Bash, whose PATH often lacks node, so call node.exe by absolute path.
  const nodeDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean)
    .concat(!WIN ? [] : [path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs"), path.join(process.env.LOCALAPPDATA || "", "Programs", "nodejs")]);
  const nodeExe = nodeDirs.map((d) => path.join(d, WIN ? "node.exe" : "node")).find((x) => fs.existsSync(x));
  const cmd = `${nodeExe ? `"${nodeExe.replace(/\\/g, "/")}"` : "node"} "${HOOK}"`;
  const h = [{ hooks: [{ type: "command", command: cmd, timeout: 5 }] }];
  const cfg = {
    hooks: {
      SessionStart: h,
      UserPromptSubmit: h,
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: 5 }] }],
      Stop: h,
      StopFailure: h,
      Notification: h,
    },
  };
  // The one-time "bypass permissions" warning cannot be answered by voice; the user chose this mode in settings.json.
  if (settings.claudeArgs.includes("--dangerously-skip-permissions")) cfg.skipDangerousModePermissionPrompt = true;
  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(cfg, null, 2));
  return CLAUDE_SETTINGS;
}

function claudeEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Never pass on a parent Claude session's identity (a child would then write no transcript).
    if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k.startsWith("ELECTRON_") || k === "NODE_OPTIONS") continue;
    if (k === "WT_SESSION" || k === "WT_PROFILE_ID" || k === "TERM_PROGRAM" || k === "TERM_PROGRAM_VERSION") continue;
    env[k] = v;
  }
  if (!WIN && !env.LANG && !env.LC_ALL) env.LANG = "en_US.UTF-8"; // missing when opened from the Finder
  return {
    ...env,
    TELEGRAM_NOTIFY: "0", // a notification hook (if any) stays quiet: the user is talking to this session live
    JARVIS_SESSION: "1",
    JARVIS_PORT: String(hookPort),
    JARVIS_TOKEN: hookToken,
    COLORTERM: "truecolor",
    FORCE_COLOR: "3",
  };
}

function startClaude(mode = "new") {
  if (!pty) pty = require("node-pty");
  stopClaude();
  const args = [...settings.claudeArgs, ...EXTRA_ARGS, "--settings", writeClaudeSettings(), "--append-system-prompt-file", writePersona()];
  if (mode === "resume" && settings.lastSessionId) args.push("--resume", settings.lastSessionId);
  const exe = findClaude();
  if (claudeCmd) args.unshift(...claudeCmd.pre);
  log(`spawn ${exe} ${args.join(" ")} in ${settings.cwd} (${termSize.cols}x${termSize.rows})`);
  try {
    term = pty.spawn(exe, args, {
      name: "xterm-256color",
      cols: termSize.cols,
      rows: termSize.rows,
      cwd: fs.existsSync(settings.cwd) ? settings.cwd : os.homedir(),
      env: claudeEnv(),
      useConptyDll: true,
    });
  } catch (e) {
    log(`pty spawn failed: ${e.stack || e}`);
    send("pty:exit", { exitCode: -1, error: String(e.message || e) });
    return;
  }
  const me = term;
  busy = false;
  resetMirror();
  send("pty:start", { mode, cwd: settings.cwd, args: settings.claudeArgs });
  remote.broadcast("session", { mode, cwd: settings.cwd });
  remote.broadcast("busy", { busy: false });
  me.onData((d) => {
    if (me !== term) return;
    mirrorWrite(d);
    ptyBuf += d;
    if (!ptyFlush) {
      ptyFlush = setTimeout(() => {
        ptyFlush = null;
        const out = ptyBuf;
        ptyBuf = "";
        send("pty:data", out);
      }, 6);
    }
  });
  me.onExit(({ exitCode }) => {
    log(`claude exited ${exitCode}`);
    if (me === term) {
      term = null;
      busy = false;
      send("pty:exit", { exitCode });
      remote.broadcast("ended", { exitCode });
    }
  });
}

function stopClaude() {
  if (term) {
    const t = term;
    term = null;
    try {
      t.kill();
    } catch {}
  }
}

function sendPrompt(text, via = "voice", cid = "") {
  if (!term) return false;
  let t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) return false;
  // "slash compact" -> "/compact"
  const slash = t.match(/^slash\s+([a-z][\w-]*)[.!?]*\s*(.*)$/i);
  if (slash) t = `/${slash[1].toLowerCase()}${slash[2] ? " " + slash[2] : ""}`;
  if (via === "phone") {
    lastPhoneSendAt = Date.now();
    lastPhoneCid = cid || "phone";
  } else lastVoiceSendAt = Date.now();
  term.write(t);
  setTimeout(() => term && term.write("\r"), 180);
  log(`${via} prompt: ${t.slice(0, 300)}`);
  return true;
}

// ------------------------------------------------------------------ terminal mirror (for the phone's SCREEN tab)

let mirror = null;
let mirrorSer = null;
function resetMirror() {
  try {
    const { Terminal } = require("@xterm/headless");
    const { SerializeAddon } = require("@xterm/addon-serialize");
    if (mirror) mirror.dispose();
    mirror = new Terminal({ cols: termSize.cols, rows: termSize.rows, scrollback: 1500, allowProposedApi: true });
    mirrorSer = new SerializeAddon();
    mirror.loadAddon(mirrorSer);
  } catch (e) {
    mirror = null;
    log(`terminal mirror unavailable: ${e.message}`);
  }
}
let mirrorOut = "";
let mirrorTimer = null;
function mirrorWrite(d) {
  if (mirror) mirror.write(d);
  mirrorOut += d;
  if (!mirrorTimer) {
    mirrorTimer = setTimeout(() => {
      mirrorTimer = null;
      const out = mirrorOut;
      mirrorOut = "";
      remote.broadcast("pty", { d: out }, { screenOnly: true });
    }, 40);
  }
}
function screenSnapshot() {
  let data = "";
  try {
    data = mirrorSer ? mirrorSer.serialize({ scrollback: 400 }) : "";
  } catch {}
  return { data, cols: termSize.cols, rows: termSize.rows };
}

// ------------------------------------------------------------------ phone companion

const pendingStt = new Map(); // id -> resolve
const pendingSynth = new Map(); // id -> resolve

function phoneTranscribe(buf) {
  return new Promise((resolve, reject) => {
    if (!engine) return reject(new Error("The voice engine is not running"));
    fs.mkdirSync(path.join(DATA, "tmp"), { recursive: true });
    const id = `p${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const file = path.join(DATA, "tmp", `${id}.wav`);
    fs.writeFileSync(file, buf);
    const timer = setTimeout(() => {
      pendingStt.delete(id);
      reject(new Error("Transcription timed out"));
    }, 90000);
    pendingStt.set(id, (ev) => {
      clearTimeout(timer);
      if (ev.error) reject(new Error(ev.error));
      else resolve(ev.text || "");
    });
    engineCmd({ cmd: "transcribe_file", path: file, id });
  });
}

function phoneSynth(text) {
  return new Promise((resolve) => {
    if (!engine || !text) return resolve("");
    fs.mkdirSync(PHONE_TMP, { recursive: true });
    const id = `s${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const file = path.join(PHONE_TMP, `${id}.wav`);
    const timer = setTimeout(() => {
      pendingSynth.delete(id);
      resolve("");
    }, 60000);
    pendingSynth.set(id, (ev) => {
      clearTimeout(timer);
      if (ev.ok) {
        remote.addAudio(id, file);
        resolve(id);
      } else resolve("");
    });
    engineCmd({ cmd: "synth_file", text, path: file, id });
  });
}

async function phoneAudio(replyId, spoken, cid) {
  const id = await phoneSynth(spoken);
  if (id) remote.broadcast("audio", { reply: replyId, url: `api/audio/${id}.wav`, cid });
}

const remote = createRemote({
  root: ROOT,
  dataDir: DATA,
  log,
  getState: () => ({ busy, alive: !!term, cwd: settings.cwd, args: settings.claudeArgs, cols: termSize.cols, rows: termSize.rows, version: PKG.version }),
  getScreen: screenSnapshot,
  onPrompt: (text, cid) => {
    const ok = sendPrompt(text, "phone", cid);
    if (ok) send("hook", { type: "phone", text: text.slice(0, 300) });
    return ok;
  },
  onKeys: (data) => {
    if (!term) return false;
    term.write(data);
    return true;
  },
  onSession: (mode) => {
    send("session:reset", mode);
    startClaude(mode);
  },
  transcribe: phoneTranscribe,
  speak: phoneSynth,
  onClients: (n) => send("remote", { clients: n }),
});

function startRemote() {
  if (settings.remote) remote.start(Number(settings.remotePort) || 8765, settings.remoteToken);
  else remote.stop();
}

async function remoteInfo() {
  const info = remote.info();
  info.enabled = !!settings.remote;
  info.phoneSpeakOnPc = !!settings.phoneSpeakOnPc;
  try {
    const QR = require("qrcode");
    const best = info.urls.find((u) => !u.tailscale) || info.urls[0];
    info.qrUrl = best ? best.url : "";
    info.qr = best ? await QR.toDataURL(best.url, { margin: 1, width: 240, errorCorrectionLevel: "M", color: { dark: "#02060cff", light: "#d6f6ffff" } }) : "";
  } catch (e) {
    log(`qr failed: ${e.message}`);
  }
  return info;
}

// ------------------------------------------------------------------ updates (scripts/update.ps1 writes the report)

function readUpdateReport() {
  try {
    return JSON.parse(fs.readFileSync(UPDATE_REPORT, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function announceUpdate(running) {
  const r = readUpdateReport();
  if (!r || r.seen || !r.applied || !r.applied.length) return;
  const kept = (r.kept || []).length;
  const msg =
    `Jarvis updated (${r.applied.length} file${r.applied.length === 1 ? "" : "s"}` +
    (kept ? `; kept your version of ${kept}` : "") +
    `)` +
    (running ? ". Restart Jarvis to use it." : ".");
  send("update", { message: msg, running });
  if (!running) {
    r.seen = true;
    try {
      fs.writeFileSync(UPDATE_REPORT, JSON.stringify(r, null, 2));
    } catch {}
  }
}

function runPendingSetup() {
  // An update changed the npm or Python dependencies while Jarvis was open; install them now, with Jarvis closed.
  if (!fs.existsSync(PENDING_SETUP) || ENGINE_TEST || SCREENSHOT) return false;
  log("pending dependency update: running setup (dependencies only), then restarting");
  if (!WIN) {
    spawn("/bin/bash", [path.join(ROOT, "scripts", "setup-mac.sh"), "--deps-only", "--relaunch"], { cwd: ROOT, detached: true, stdio: "ignore" }).unref();
    return true;
  }
  const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(ps, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Minimized", "-File", path.join(ROOT, "scripts", "setup.ps1"), "-DepsOnly", "-Relaunch"], {
    cwd: ROOT,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return true;
}

// ------------------------------------------------------------------ voice engine

let engine = null;
let engineReady = false;
let quitting = false;
let engineRestarts = 0;

function engineConfig() {
  return {
    cmd: "config",
    tts_engine: settings.ttsEngine,
    piper_quality: settings.piperQuality,
    voice: settings.voice,
    speed: Number(settings.speed),
    fx: !!settings.fx,
    mic: !!settings.mic,
    wake_threshold: Number(settings.wakeThreshold),
    endpoint_silence: Math.min(4, Math.max(0.6, Number(settings.endpointSilence) || DEFAULTS.endpointSilence)),
    mic_gain: Math.min(4, Math.max(1, Number(settings.micBoost) || 1)),
    stt_model: settings.sttModel,
  };
}

// The big STOP button: silence Jarvis, drop any recording, and interrupt Claude's current turn (Esc, as in Claude Code).
function stopEverything(via = "button") {
  engineCmd({ cmd: "stop", reason: via });
  engineCmd({ cmd: "cancel" });
  const wasBusy = busy;
  if (busy && term) {
    term.write("\x1b");
    busy = false; // Claude Code sends no Stop hook for an interrupted turn
    endTurnClock();
    turnFromVoice = false;
    turnFromPhone = "";
    remote.broadcast("busy", { busy: false });
  }
  log(`stop everything (${via}${wasBusy ? ", interrupted Claude" : ""})`);
  return { interrupted: wasBusy };
}

function engineCmd(obj) {
  if (!engine || !engine.stdin.writable) return;
  try {
    engine.stdin.write(JSON.stringify(obj) + "\n");
  } catch (e) {
    log(`engine write failed: ${e.message}`);
  }
}

function startEngine() {
  if (!fs.existsSync(PY)) {
    send("engine", { ev: "error", where: "engine", message: `Python venv missing: run ${WIN ? "scripts\\setup.ps1" : "scripts/setup-mac.sh"}` });
    return;
  }
  engine = spawn(PY, ["-u", ENGINE, ...(ENGINE_TEST ? ["--test"] : [])], {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: "utf-8", JARVIS_PARENT_PID: String(process.pid), JARVIS_DATA_DIR: DATA, TEMP: path.join(DATA, "tmp"), TMP: path.join(DATA, "tmp"), TMPDIR: path.join(DATA, "tmp") },
  });
  engineReady = false;
  const me = engine;
  readline.createInterface({ input: me.stdout }).on("line", (line) => {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    onEngine(ev);
  });
  me.stderr.on("data", (d) => log(`engine stderr: ${String(d).trim().slice(0, 800)}`));
  me.on("exit", (code) => {
    log(`engine exited ${code}`);
    if (me !== engine) return;
    engine = null;
    engineReady = false;
    send("engine", { ev: "engine_down", code });
    if (!quitting && engineRestarts < 5) {
      engineRestarts++;
      setTimeout(startEngine, 3000);
    }
  });
  engineCmd(engineConfig());
}

// macOS asks once for the microphone. Ask from the app itself, before the engine (a child process) opens it.
async function askForMic() {
  if (!MAC || ENGINE_TEST || SCREENSHOT) return;
  try {
    const ok = await systemPreferences.askForMediaAccess("microphone");
    log(`microphone access: ${ok ? "granted" : "denied"}`);
    if (!ok) send("engine", { ev: "error", where: "mic", message: "Microphone blocked: allow Electron in System Settings > Privacy & Security > Microphone, then restart Jarvis" });
  } catch (e) {
    log(`microphone request failed: ${e.message}`);
  }
}

let greeted = false;
const engineStatus = { mic: false, micDevice: "", wake: false, stt: false, tts: false };
let engineState = "idle";
let engineSpeaking = false;
function onEngine(ev) {
  switch (ev.ev) {
    case "state":
      engineState = ev.state || "idle";
      break;
    case "speak_start":
      engineSpeaking = true;
      break;
    case "speak_end":
      engineSpeaking = false;
      break;
    case "ready":
      engineReady = true;
      if (ENGINE_TEST && TEST_FEED.length) {
        setTimeout(() => TEST_FEED.forEach((p) => engineCmd({ cmd: "feed", path: p })), 6000);
      }
      break;
    case "mic_ready":
      engineStatus.mic = true;
      engineStatus.micDevice = ev.device || "";
      break;
    case "wake_ready":
      engineStatus.wake = true;
      break;
    case "stt_ready":
      engineStatus.stt = true;
      break;
    case "tts_ready":
      engineStatus.tts = true;
      if (settings.greeting && settings.tts && !greeted && !SCREENSHOT) {
        greeted = true;
        engineCmd({ cmd: "speak", text: greeting(), id: "greet", kind: "greeting" });
      }
      break;
    case "wake":
      summonWindow();
      break;
    case "file_transcript": {
      const r = pendingStt.get(ev.id);
      if (r) {
        pendingStt.delete(ev.id);
        r(ev);
      }
      return;
    }
    case "synth_done": {
      const r = pendingSynth.get(ev.id);
      if (r) {
        pendingSynth.delete(ev.id);
        r(ev);
      }
      return;
    }
  }
  send("engine", ev);
}

function greeting() {
  const h = new Date().getHours();
  const a = addr();
  if (!settings.userName) return `${h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"}. I'm Jarvis. Before we begin, what should I call you?`;
  const part = h < 5 ? `You're up late, ${a}.` : h < 12 ? `Good morning, ${a}.` : h < 18 ? `Good afternoon, ${a}.` : `Good evening, ${a}.`;
  const tails = ["All systems are online.", "Systems online and standing by.", "Claude Code is ready when you are.", "At your service."];
  return `${part} ${tails[Math.floor(Math.random() * tails.length)]}`;
}

function summonWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  if (!win.isFocused()) {
    win.setAlwaysOnTop(true);
    win.focus();
    setTimeout(() => win && !win.isDestroyed() && win.setAlwaysOnTop(false), 300);
  }
}

// ------------------------------------------------------------------ system stats

let lastCpu = os.cpus();
function cpuPercent() {
  const now = os.cpus();
  let idle = 0;
  let total = 0;
  now.forEach((c, i) => {
    const p = lastCpu[i] ? lastCpu[i].times : { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
    const t = c.times;
    const dt = t.user - p.user + t.nice - p.nice + t.sys - p.sys + t.idle - p.idle + t.irq - p.irq;
    total += dt;
    idle += t.idle - p.idle;
  });
  lastCpu = now;
  return total > 0 ? Math.round((1 - idle / total) * 100) : 0;
}

// ------------------------------------------------------------------ window

function createWindow() {
  const b = settings.bounds;
  const area = screen.getPrimaryDisplay().workAreaSize;
  const visible = b && screen.getAllDisplays().some((d) => {
    const r = d.workArea;
    return b.x < r.x + r.width - 80 && b.x + b.width > r.x + 80 && b.y >= r.y - 10 && b.y < r.y + r.height - 80;
  });
  win = new BrowserWindow({
    width: visible ? b.width : Math.min(1560, area.width - 60),
    height: visible ? b.height : Math.min(960, area.height - 40),
    x: visible ? b.x : undefined,
    y: visible ? b.y : undefined,
    minWidth: 980,
    minHeight: 620,
    frame: false,
    backgroundColor: "#02060c",
    title: "Jarvis",
    icon: fs.existsSync(ICON) ? ICON : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (visible && b.maximized) win.maximize();
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.once("ready-to-show", () => win.show());
  win.on("close", (e) => {
    if (busy && term && !SCREENSHOT) {
      const choice = dialog.showMessageBoxSync(win, {
        type: "warning",
        buttons: ["Close anyway", "Keep working"],
        defaultId: 1,
        cancelId: 1,
        title: "Jarvis",
        message: "Claude is still working.",
        detail: "Closing Jarvis ends this Claude Code session. You can pick it up again later with RESUME.",
      });
      if (choice === 1) {
        e.preventDefault();
        return;
      }
    }
    const nb = win.getNormalBounds();
    settings.bounds = { ...nb, maximized: win.isMaximized() };
    saveSettings();
  });
  win.on("maximize", () => send("win:state", { maximized: true }));
  win.on("unmaximize", () => send("win:state", { maximized: false }));
  // Repaint after the window comes back (restore / show / un-hide): on Windows, with the GPU compositor under memory
  // pressure, a stale tile of the old frame could stay on screen (a dark square over the reactor, Dec 2026).
  const repaint = () => {
    if (!win || win.isDestroyed()) return;
    win.webContents.invalidate();
    send("hud:repaint", {});
  };
  for (const ev of ["restore", "show", "focus"]) win.on(ev, repaint);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());

  if (SCREENSHOT) {
    if (process.env.JARVIS_TEST_JS) {
      setTimeout(() => win.webContents.executeJavaScript(process.env.JARVIS_TEST_JS).catch((e) => log(`test js: ${e.message}`)), 7000);
    }
    const times = (process.env.JARVIS_SCREENSHOT_AT || "9000").split(",").map(Number).filter((n) => n > 0);
    times.forEach((ms, i) => {
      setTimeout(async () => {
        const out = times.length > 1 ? SCREENSHOT.replace(/\.png$/i, `-${String(ms).padStart(6, "0")}.png`) : SCREENSHOT;
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(out, img.toPNG());
          log(`screenshot -> ${out}`);
        } catch (e) {
          log(`screenshot failed: ${e.message}`);
        }
        if (i === times.length - 1) app.quit();
      }, ms);
    });
  }
}

// ------------------------------------------------------------------ IPC

ipcMain.on("pty:write", (_e, d) => term && term.write(d));
ipcMain.on("pty:resize", (_e, { cols, rows }) => {
  if (!cols || !rows) return;
  termSize = { cols: Math.max(20, cols | 0), rows: Math.max(5, rows | 0) };
  try {
    term && term.resize(termSize.cols, termSize.rows);
  } catch {}
  try {
    mirror && mirror.resize(termSize.cols, termSize.rows);
  } catch {}
  remote.broadcast("resize", { cols: termSize.cols, rows: termSize.rows }, { screenOnly: true });
});
ipcMain.on("app:ready", (_e, size) => {
  if (size && size.cols) termSize = { cols: size.cols | 0, rows: size.rows | 0 };
  // First start: the renderer asks for the user's name, then starts the session (so Claude knows the name).
  if (!term && (settings.userName || ENGINE_TEST || SCREENSHOT)) startClaude(process.env.JARVIS_RESUME ? "resume" : "new");
});
ipcMain.handle("name:suggest", () => ({ userName: settings.userName, address: settings.address, suggested: suggestedName() }));
ipcMain.handle("name:set", (_e, { userName, address } = {}) => {
  const first = !settings.userName;
  settings.userName = String(userName || "").replace(/\s+/g, " ").trim().slice(0, 60);
  settings.address = ["sir", "ma'am", "name"].includes(address) ? address : "sir";
  saveSettings();
  log(`user name set (${settings.address})`);
  const hello = settings.address === "name" ? `Very good, ${settings.userName}. All systems are online.` : `Very good, ${addr()}. I'll remember you're ${settings.userName}. All systems are online.`;
  if (settings.tts) engineCmd({ cmd: "speak", text: hello, id: `n${Date.now()}`, kind: "greeting" });
  if (first || !term) startClaude("new");
  else writePersona(); // takes effect in the next session
  return { userName: settings.userName, address: settings.address, restartHint: !first };
});
ipcMain.on("session", (_e, mode) => startClaude(mode === "resume" ? "resume" : "new"));
ipcMain.on("voice:send", (_e, text) => {
  const quick = instantAnswer(text);
  if (quick) {
    log(`instant answer: ${String(text).slice(0, 80)}`);
    send("hook", { type: "stop", spoken: quick, text: quick, background: 0, phone: false });
    if (settings.tts) engineCmd({ cmd: "speak", text: quick, id: `q${Date.now()}`, kind: "reply", followup: settings.followupSeconds > 0 ? settings.followupSeconds : 0 });
    return;
  }
  const ok = sendPrompt(text);
  if (ok && settings.tts && settings.acks) {
    const acks = [`Right away, ${addr()}.`, `On it, ${addr()}.`, `Very good, ${addr()}.`, `Certainly, ${addr()}.`, "As you wish."];
    engineCmd({ cmd: "speak", text: acks[Math.floor(Math.random() * acks.length)], id: `a${Date.now()}`, kind: "ack" });
  }
});
ipcMain.on("engine", (_e, cmd) => {
  if (cmd && typeof cmd.cmd === "string" && ["ptt", "cancel", "stop", "mic", "speak"].includes(cmd.cmd)) engineCmd(cmd);
});
ipcMain.handle("stop:all", () => stopEverything("button"));
ipcMain.handle("settings:get", () => {
  const { remoteToken, ...pub } = settings; // the renderer never needs the phone token itself
  return { ...pub, hookPort, claudeExe: findClaude(), status: { ...engineStatus }, version: PKG.version, addr: addr() };
});
ipcMain.handle("settings:set", (_e, patch) => {
  const allowed = ["ttsEngine", "piperQuality", "voice", "speed", "fx", "tts", "mic", "acks", "greeting", "checkins", "followupSeconds", "countdownMs", "wakeThreshold", "endpointSilence", "micBoost", "sttModel", "fontSize", "phoneSpeakOnPc"];
  for (const k of allowed) if (patch && k in patch) settings[k] = patch[k];
  saveSettings();
  engineCmd(engineConfig());
  if (patch && "tts" in patch && !patch.tts) engineCmd({ cmd: "stop", reason: "voice off" });
  return settings;
});
ipcMain.handle("cwd:pick", async () => {
  const r = await dialog.showOpenDialog(win, { title: "Folder Claude Code works in", defaultPath: settings.cwd, properties: ["openDirectory", "createDirectory"] });
  if (r.canceled || !r.filePaths[0]) return settings.cwd;
  settings.cwd = r.filePaths[0];
  saveSettings();
  return settings.cwd;
});
ipcMain.handle("remote:info", () => remoteInfo());
ipcMain.handle("remote:set", async (_e, patch = {}) => {
  if ("enabled" in patch) settings.remote = !!patch.enabled;
  if ("phoneSpeakOnPc" in patch) settings.phoneSpeakOnPc = !!patch.phoneSpeakOnPc;
  if (patch.newLink) settings.remoteToken = crypto.randomBytes(24).toString("hex");
  saveSettings();
  if ("enabled" in patch || patch.newLink) startRemote();
  await new Promise((r) => setTimeout(r, 200));
  return remoteInfo();
});
ipcMain.handle("clipboard:read", () => clipboard.readText());
ipcMain.on("clipboard:write", (_e, t) => clipboard.writeText(String(t || "")));
ipcMain.on("open-external", (_e, url) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});
ipcMain.on("open-path", (_e, which) => {
  const p = which === "data" ? DATA : which === "cwd" ? settings.cwd : ROOT;
  shell.openPath(p);
});
ipcMain.on("win", (_e, action) => {
  if (!win) return;
  if (action === "min") win.minimize();
  else if (action === "max") win.isMaximized() ? win.unmaximize() : win.maximize();
  else if (action === "close") win.close();
});

// ------------------------------------------------------------------ lifecycle

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => summonWindow());
  app.setAppUserModelId("Jarvis.ClaudeCode");
  // On a Mac, Cmd+C / Cmd+V / Cmd+Q only work through a menu.
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }]) : null);

  // A crashed or restarted GPU process can leave stale tiles behind: log it and repaint the HUD.
  app.on("child-process-gone", (_e, d) => {
    if (d.type !== "GPU") return;
    log(`gpu process gone (${d.reason}, exit ${d.exitCode}); repainting`);
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        win.webContents.invalidate();
        send("hud:repaint", {});
      }
    }, 800);
  });

  app.whenReady().then(() => {
    log(`--- Jarvis ${PKG.version} start (pid ${process.pid}) in ${ROOT}`);
    if (runPendingSetup()) {
      app.quit();
      return;
    }
    saveSettings(); // keeps a newly made phone-link token
    server.listen(0, "127.0.0.1", () => {
      hookPort = server.address().port;
      log(`hook server on 127.0.0.1:${hookPort}`);
      createWindow();
      askForMic().then(startEngine);
      startRemote();
      win.webContents.once("did-finish-load", () => setTimeout(() => announceUpdate(false), 4000));
    });
    fs.watchFile(UPDATE_REPORT, { interval: 60000 }, () => announceUpdate(true));
    setInterval(() => {
      const total = os.totalmem();
      const free = os.freemem();
      send("stats", { cpu: cpuPercent(), memUsed: total - free, memTotal: total, busy, uptime: process.uptime() });
    }, 2000);
    try {
      globalShortcut.register(settings.hotkey, () => {
        summonWindow();
        engineCmd({ cmd: "ptt" });
      });
    } catch (e) {
      log(`hotkey failed: ${e.message}`);
    }
  });

  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", () => {
    quitting = true;
    globalShortcut.unregisterAll();
    stopClaude();
    remote.stop();
    fs.unwatchFile(UPDATE_REPORT);
    if (engine) {
      engineCmd({ cmd: "quit" });
      const e = engine;
      setTimeout(() => {
        try {
          e.kill();
        } catch {}
      }, 800);
    }
    server.close();
  });
}
