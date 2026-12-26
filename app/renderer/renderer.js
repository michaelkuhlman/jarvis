// Jarvis HUD page: terminal, voice flow, activity feed, telemetry, settings, boot sequence.
"use strict";

const $ = (s) => document.querySelector(s);
const api = window.jarvis;
const WIN = api.platform === "win32";

const VOICES = [
  ["bm_george", "George · British male"], ["bm_fable", "Fable · British male"], ["bm_daniel", "Daniel · British male"], ["bm_lewis", "Lewis · British male"],
  ["am_michael", "Michael · American male"], ["am_adam", "Adam · American male"], ["am_eric", "Eric · American male"], ["am_onyx", "Onyx · American male"],
  ["am_liam", "Liam · American male"], ["am_echo", "Echo · American male"], ["am_fenrir", "Fenrir · American male"], ["am_puck", "Puck · American male"],
  ["bf_emma", "Emma · British female"], ["bf_isabella", "Isabella · British female"], ["bf_alice", "Alice · British female"], ["bf_lily", "Lily · British female"],
  ["af_heart", "Heart · American female"], ["af_bella", "Bella · American female"], ["af_nicole", "Nicole · American female"], ["af_sarah", "Sarah · American female"],
];
const CANCEL_WORDS = /^(cancel|never ?mind|nevermind|forget it|stop|nothing|no thanks|scratch that|ignore that)[.!]*$/i;

let settings = {};
const ui = {
  engineState: "idle", speaking: false, speakKind: "", busy: false, confirm: null, editing: false,
  micOn: true, ttsOn: true, ptyAlive: false, lastSpoken: "", micLevel: 0, ttsLevel: 0, wake: 0,
  followup: null, toolCount: 0, error: "", flash: "", flashUntil: 0, status: {},
};

// ------------------------------------------------------------------ terminal
const term = new Terminal({
  fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, Menlo, "Courier New", monospace',
  fontSize: 14,
  lineHeight: 1.1,
  cursorBlink: true,
  cursorStyle: "bar",
  scrollback: 8000,
  allowProposedApi: true,
  ...(WIN ? { windowsPty: { backend: "conpty", buildNumber: 26100 } } : {}),
  theme: {
    background: "#03090f", foreground: "#d6ecf5", cursor: "#4fd8ff", cursorAccent: "#03090f",
    selectionBackground: "rgba(79,216,255,0.32)",
    black: "#0b1620", red: "#ff6b7a", green: "#5ee0a0", yellow: "#ffc861", blue: "#58a6ff", magenta: "#c792ea", cyan: "#4fd8ff", white: "#cfe3ee",
    brightBlack: "#4b6676", brightRed: "#ff8d99", brightGreen: "#86f0bd", brightYellow: "#ffd98c", brightBlue: "#86c1ff", brightMagenta: "#dcb2f5", brightCyan: "#93e8ff", brightWhite: "#ffffff",
  },
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, uri) => api.send("open-external", uri)));
try {
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = "11";
} catch {}
term.open($("#terminal"));
term.onData((d) => api.send("pty:write", d));
term.onResize(({ cols, rows }) => api.send("pty:resize", { cols, rows }));

term.attachCustomKeyEventHandler((e) => {
  if (e.type !== "keydown") return true;
  if (ui.confirm && !ui.editing) {
    if (e.key === "Enter") { commitConfirm(); return false; }
    if (e.key === "Escape") { cancelConfirm("Cancelled"); return false; }
  }
  if (e.key === "Escape" && (ui.engineState === "listening" || ui.engineState === "followup")) {
    api.send("engine", { cmd: "cancel" });
    return false;
  }
  if (e.key === "Escape" && ui.speaking) {
    api.send("engine", { cmd: "stop", reason: "esc" });
    return false;
  }
  // Copy and paste with Ctrl on Windows; a Mac uses Cmd (the app menu), and Ctrl+C / Ctrl+V go to Claude Code.
  if (WIN && e.ctrlKey && !e.altKey && (e.key === "c" || e.key === "C") && term.hasSelection()) {
    api.send("clipboard:write", term.getSelection());
    term.clearSelection();
    return false;
  }
  if (WIN && e.ctrlKey && !e.altKey && (e.key === "v" || e.key === "V")) {
    // Returning false only stops xterm's key handling; the browser would still fire its own native "paste"
    // event on xterm's textarea, and xterm pastes that too (the double paste). preventDefault cancels it.
    e.preventDefault();
    pasteClipboard();
    return false;
  }
  if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey) {
    api.send("pty:write", "\x1b\r");
    return false;
  }
  return true;
});
// One paste path for Ctrl+V and right-click. A native paste event that still slips through within a moment of our own
// paste (some Electron builds fire it on keyup) is dropped, so a link can never land twice.
let lastPasteAt = 0;
function pasteClipboard() {
  lastPasteAt = Date.now();
  api.invoke("clipboard:read").then((t) => t && term.paste(t));
}
$("#terminal").addEventListener("paste", (e) => {
  if (Date.now() - lastPasteAt < 600) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);
$("#terminal").addEventListener("contextmenu", (e) => {
  e.preventDefault();
  if (term.hasSelection()) {
    api.send("clipboard:write", term.getSelection());
    term.clearSelection();
  } else {
    pasteClipboard();
  }
});

let fitTimer = null;
function refit() {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    try { fit.fit(); } catch {}
  }, 40);
}
new ResizeObserver(refit).observe($("#terminal"));

api.on("pty:data", (d) => term.write(d));
api.on("pty:start", ({ mode, cwd }) => {
  ui.ptyAlive = true;
  $("#session-over").classList.add("hidden");
  $("#term-path").textContent = cwd;
  boot.mark("claude", true, mode === "resume" ? "RESUMED" : "ONLINE");
  addActivity("note", mode === "resume" ? "Resumed the last Jarvis session." : "New Claude Code session started.");
  setTimeout(() => term.focus(), 50);
  updateVisual();
});
api.on("pty:exit", ({ exitCode, error }) => {
  ui.ptyAlive = false;
  ui.busy = false;
  $("#so-sub").textContent = error ? `Could not start Claude Code: ${error}` : `Claude Code exited (code ${exitCode}).`;
  $("#session-over").classList.remove("hidden");
  updateVisual();
});

// ------------------------------------------------------------------ reactor + visual state
const reactor = new Reactor($("#reactor"));
// main asks for a repaint after restore / show / a GPU process restart: rebuild the canvas backing store too
api.on("hud:repaint", () => reactor.repaint());
document.addEventListener("visibilitychange", () => { if (!document.hidden) reactor.repaint(); });

function visualState() {
  if (ui.error && Date.now() < ui.errorUntil) return "error";
  if (ui.engineState === "listening") return "listening";
  if (ui.engineState === "transcribing") return "transcribing";
  if (ui.confirm) return "confirm";
  if (ui.speaking && ui.speakKind !== "ack") return "speaking";
  if (ui.engineState === "followup") return "followup";
  if (ui.busy) return "working";
  if (!ui.micOn) return "off";
  return "idle";
}

const LABELS = {
  idle: ["STANDBY", () => "Say “Jarvis”"],
  listening: ["LISTENING", () => `Go ahead, ${settings.addr || "sir"}.`],
  transcribing: ["PROCESSING", () => "Transcribing…"],
  confirm: ["CONFIRM", () => (settings.countdownMs > 0 ? "Sending shortly · Esc to cancel" : "Sending…")],
  speaking: ["SPEAKING", () => ""],
  followup: ["AWAITING", () => "Follow-up? Just speak, no wake word needed."],
  working: ["WORKING", () => ui.lastTool || "Claude is on it…"],
  off: ["MUTED", () => "Not listening · click MUTED to listen again"],
  error: ["FAULT", () => ui.error],
};

function updateVisual() {
  const vs = visualState();
  document.body.dataset.vs = vs;
  document.body.dataset.speaking = ui.speaking && ui.speakKind !== "ack" ? "1" : "0";
  reactor.setState(vs);
  const [label, sub] = LABELS[vs] || LABELS.idle;
  $("#state-label").textContent = label;
  let s = sub();
  if (ui.flash && Date.now() < ui.flashUntil) s = ui.flash;
  if (vs === "speaking") s = "";
  $("#state-sub").textContent = s;
  const sb = {
    idle: "LISTENING FOR “JARVIS”", listening: "RECORDING", transcribing: "TRANSCRIBING", confirm: "AWAITING CONFIRMATION",
    speaking: "SPEAKING", followup: "LISTENING FOR A FOLLOW-UP", working: "CLAUDE IS WORKING", off: "MIC OFF", error: "FAULT",
  }[vs];
  $("#sb-status").textContent = sb;
  const live = $("#term-live");
  live.className = "live" + (ui.ptyAlive ? (ui.busy ? " busy" : " up") : "");
  live.lastChild.textContent = ui.ptyAlive ? (ui.busy ? "WORKING" : "LINKED") : "OFFLINE";
  $("#chip-mic").className = "chip " + (ui.micOn ? "on" : "off");
  $("#chip-voice").className = "chip " + (ui.ttsOn ? "on" : "off");
  const mute = $("#btn-mute");
  mute.classList.toggle("muted", !ui.micOn);
  $("#btn-mute-lbl").textContent = ui.micOn ? "MUTE" : "MUTED";
  mute.title = ui.micOn ? "Mute: stop listening for “Jarvis” (Ctrl+Alt+M)" : "Muted. Click to listen again (Ctrl+Alt+M)";
  $("#btn-stop").classList.toggle("armed", !!(ui.busy || ui.speaking || ui.confirm || ["listening", "transcribing", "followup"].includes(ui.engineState)));
}

function toggleMute() {
  setSetting({ mic: !ui.micOn });
}

async function stopAll() {
  if (ui.confirm) cancelConfirm("Stopped");
  const r = await api.invoke("stop:all");
  if (r && r.interrupted) {
    ui.busy = false;
    ui.lastTool = "";
    addActivity("note", "Stopped. Claude's current task was interrupted.");
  }
  flash("Stopped");
}

function flash(text, ms = 2500) {
  ui.flash = text;
  ui.flashUntil = Date.now() + ms;
  updateVisual();
  setTimeout(updateVisual, ms + 50);
}

// level feed + follow-up ring
function tick() {
  requestAnimationFrame(tick);
  const vs = visualState();
  if (vs === "speaking") reactor.setLevel(ui.ttsLevel);
  else if (vs === "listening" || vs === "followup") reactor.setLevel(ui.micLevel);
  else reactor.setLevel(ui.micLevel * 0.3);
  if (ui.confirm && !ui.editing && ui.confirm.ms > 0) {
    const f = (performance.now() - ui.confirm.start) / ui.confirm.ms;
    $("#vi-bar-fill").style.transform = `scaleX(${Math.max(0, 1 - f)})`;
    reactor.setProgress(Math.max(0, 1 - f));
    if (f >= 1) commitConfirm();
  } else if (ui.engineState === "followup" && ui.followup) {
    const f = (performance.now() - ui.followup.start) / (ui.followup.secs * 1000);
    reactor.setProgress(Math.max(0, 1 - f));
  } else {
    reactor.setProgress(null);
  }
}
requestAnimationFrame(tick);

// ------------------------------------------------------------------ chimes
let actx = null;
function chime(kind) {
  try {
    actx = actx || new AudioContext();
    const t = actx.currentTime;
    const notes = {
      wake: [[880, 0], [1320, 0.075]],
      send: [[990, 0], [1480, 0.06]],
      cancel: [[520, 0], [370, 0.09]],
      none: [[440, 0]],
    }[kind] || [];
    for (const [f, d] of notes) {
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.type = "sine";
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + d);
      g.gain.exponentialRampToValueAtTime(0.06, t + d + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.17);
      o.connect(g).connect(actx.destination);
      o.start(t + d);
      o.stop(t + d + 0.2);
    }
  } catch {}
}

// ------------------------------------------------------------------ voice input panel
function renderVoice(mode, text = "") {
  const el = $("#vi-text");
  el.className = "vi-text";
  el.contentEditable = "false";
  ui.editing = false;
  $("#vi-bar").classList.toggle("hidden", mode !== "confirm" || !(settings.countdownMs > 0));
  $("#vi-btns").classList.toggle("hidden", mode !== "confirm");
  $("#vi-bar-fill").style.transform = "scaleX(1)";
  const tag = $("#vi-tag");
  tag.className = "tag";
  tag.textContent = "";
  switch (mode) {
    case "idle":
      el.classList.add("placeholder");
      el.textContent = "Say “Jarvis”, then your request. Or press Ctrl+Alt+J.";
      break;
    case "rec":
      el.classList.add("rec");
      el.textContent = "RECORDING";
      tag.textContent = "MIC";
      break;
    case "stt":
      el.classList.add("placeholder");
      el.textContent = "Transcribing…";
      break;
    case "confirm":
      el.classList.add("quote");
      el.textContent = text;
      tag.textContent = "HEARD";
      break;
    case "sent":
      el.classList.add("quote", "dim");
      el.textContent = text;
      tag.textContent = "✓ SENT";
      tag.classList.add("sent");
      break;
    case "note":
      el.classList.add("placeholder");
      el.textContent = text;
      tag.textContent = "—";
      tag.classList.add("cancel");
      break;
  }
}

function beginConfirm(text) {
  ui.confirm = { text, start: performance.now(), ms: Number(settings.countdownMs) || 0 };
  renderVoice("confirm", text);
  updateVisual();
  if (ui.confirm.ms <= 0) commitConfirm();
}

function commitConfirm() {
  const c = ui.confirm;
  if (!c) return;
  const text = (ui.editing ? $("#vi-text").textContent : c.text).replace(/\s+/g, " ").trim();
  ui.confirm = null;
  ui.editing = false;
  if (!text) return cancelConfirm("Nothing to send.");
  if (!ui.ptyAlive) {
    renderVoice("note", "Claude Code isn't running. Start a new session first.");
    updateVisual();
    return;
  }
  chime("send");
  api.send("voice:send", text);
  renderVoice("sent", text);
  updateVisual();
  term.focus();
}

function cancelConfirm(note) {
  ui.confirm = null;
  ui.editing = false;
  renderVoice("note", note);
  chime("cancel");
  updateVisual();
  term.focus();
}

$("#vi-send").onclick = commitConfirm;
$("#vi-cancel").onclick = () => cancelConfirm("Cancelled");
$("#vi-edit").onclick = startEdit;
$("#vi-text").addEventListener("click", () => ui.confirm && !ui.editing && startEdit());
function startEdit() {
  if (!ui.confirm) return;
  ui.editing = true;
  const el = $("#vi-text");
  el.classList.remove("quote");
  el.contentEditable = "true";
  el.focus();
  document.getSelection().selectAllChildren(el);
  document.getSelection().collapseToEnd();
  $("#vi-bar").classList.add("hidden");
  reactor.setProgress(null);
}
$("#vi-text").addEventListener("keydown", (e) => {
  if (!ui.editing) return;
  if (e.key === "Enter") { e.preventDefault(); commitConfirm(); }
  if (e.key === "Escape") { e.preventDefault(); cancelConfirm("Cancelled"); }
});
document.addEventListener("keydown", (e) => {
  if (document.activeElement && document.activeElement.closest(".xterm")) return; // terminal has its own handler
  if (ui.confirm && !ui.editing) {
    if (e.key === "Enter") { e.preventDefault(); commitConfirm(); }
    if (e.key === "Escape") { e.preventDefault(); cancelConfirm("Cancelled"); }
  } else if (e.key === "Escape" && !$("#drawer").classList.contains("hidden")) {
    closeDrawer();
  }
});

// ------------------------------------------------------------------ activity feed
let actN = 0;
function addActivity(kind, text, tool = "") {
  const ol = $("#activity");
  const li = document.createElement("li");
  li.className = kind;
  const time = document.createElement("time");
  time.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const what = document.createElement("div");
  what.className = "what";
  if (tool) {
    const s = document.createElement("span");
    s.className = "tool";
    s.textContent = tool;
    what.appendChild(s);
  }
  what.appendChild(document.createTextNode(text));
  what.title = (tool ? tool + " " : "") + text;
  li.append(time, what);
  ol.appendChild(li);
  while (ol.children.length > 120) ol.removeChild(ol.firstChild);
  ol.scrollTop = ol.scrollHeight;
  $("#act-count").textContent = String(++actN);
}

// ------------------------------------------------------------------ engine events
api.on("engine", (ev) => {
  switch (ev.ev) {
    case "level":
      ui.micLevel = ev.mic;
      ui.wake = Math.max(ev.wake, ui.wake * 0.9);
      break;
    case "tts_level":
      ui.ttsLevel = ev.v;
      break;
    case "mic_ready":
      ui.status.mic = ev.device;
      boot.mark("mic", true, "ONLINE");
      break;
    case "wake_ready":
      boot.mark("wake", true, "ARMED");
      break;
    case "stt_ready":
      boot.mark("stt", true, "ONLINE");
      $("#v-stt").textContent = (settings.sttModel || "base.en").toUpperCase();
      break;
    case "tts_ready":
      boot.mark("tts", true, "ONLINE");
      break;
    case "wake":
      chime("wake");
      reactor.pulse(1);
      break;
    case "state":
      ui.engineState = ev.state;
      if (ev.state === "listening") renderVoice("rec");
      else if (ev.state === "transcribing") renderVoice("stt");
      else if (ev.state === "followup") ui.followup = { start: performance.now(), secs: ev.seconds || 8 };
      else if (ev.state === "idle" && ev.reason === "cancelled") renderVoice("note", "Cancelled");
      updateVisual();
      break;
    case "transcript": {
      const text = ev.text.trim();
      if (nameOpen) {
        fillNameFromSpeech(text);
        break;
      }
      if (CANCEL_WORDS.test(text)) {
        api.send("engine", { cmd: "stop", reason: "voice cancel" });
        cancelConfirm(`“${text}”: cancelled`);
        break;
      }
      beginConfirm(text);
      break;
    }
    case "heard_nothing":
      if (ev.source !== "followup") {
        renderVoice("note", "I didn't catch that.");
        flash("I didn't catch that.");
        chime("none");
      } else {
        renderVoice("idle");
      }
      break;
    case "speak_start":
      ui.speaking = true;
      ui.speakKind = ev.kind;
      if (ev.kind !== "ack") {
        $("#rp-text").textContent = ev.text;
        if (ev.kind === "reply" || ev.kind === "greeting") ui.lastSpoken = ev.text;
      } else {
        flash(ev.text, 1800);
      }
      updateVisual();
      break;
    case "speak_end":
      if (nameOpen && ev.kind === "greeting" && !ev.interrupted) api.send("engine", { cmd: "ptt" }); // answer by voice, no wake word
      ui.speaking = false;
      ui.ttsLevel = 0;
      updateVisual();
      break;
    case "mic_state":
      ui.micOn = ev.on;
      updateVisual();
      break;
    case "error":
      ui.error = ev.message || "Error";
      ui.errorUntil = Date.now() + 5000;
      addActivity("err", `${ev.where || "engine"}: ${ev.message}`);
      if (ev.where) boot.mark(ev.where === "tts" ? "tts" : ev.where === "stt" ? "stt" : ev.where === "mic" ? "mic" : "wake", false, "FAULT");
      updateVisual();
      setTimeout(updateVisual, 5100);
      break;
    case "engine_down":
      addActivity("err", "Voice engine stopped; restarting…");
      break;
  }
});

// ------------------------------------------------------------------ Claude hook events
let sessionId = "";
api.on("hook", (ev) => {
  switch (ev.type) {
    case "session":
      sessionId = ev.id || "";
      $("#sb-session").textContent = "SESSION " + (sessionId ? sessionId.slice(0, 8).toUpperCase() : "——");
      break;
    case "prompt":
      ui.busy = true;
      ui.lastTool = "";
      ui.toolCount = 0;
      addActivity("prompt", (ev.phone ? "📱 " : ev.voice ? "🎙 " : "⌨ ") + ev.prompt);
      if (!ev.voice && ui.confirm) cancelConfirm("Cancelled (you typed instead)");
      updateVisual();
      break;
    case "tool":
      ui.toolCount++;
      ui.lastTool = `${ev.tool}${ev.detail ? " · " + ev.detail : ""}`;
      addActivity("tool", ev.detail || "", ev.tool);
      updateVisual();
      break;
    case "stop":
      ui.busy = false;
      ui.lastTool = "";
      addActivity("done", ev.spoken ? `✓ ${ev.spoken}` : "✓ Done");
      if (!settings.tts && ev.spoken) $("#rp-text").textContent = ev.spoken;
      if (ev.spoken) ui.lastSpoken = ev.spoken;
      if (ui.engineState !== "listening" && !ui.confirm) renderVoice("idle");
      updateVisual();
      break;
    case "failure":
      ui.busy = false;
      addActivity("err", ev.error);
      updateVisual();
      break;
    case "notice":
      addActivity("note", ev.message);
      break;
    case "phone":
      renderVoice("sent", ev.text);
      $("#vi-tag").textContent = "📱 PHONE";
      break;
  }
});

api.on("session:reset", () => term.reset());
api.on("update", (u) => {
  addActivity("note", u.message);
  flash(u.message, 6000);
});
api.on("remote", ({ clients }) => {
  const b = $("#phone-count");
  b.textContent = String(clients);
  b.classList.toggle("hidden", !clients);
  if (!$("#phone-drawer").classList.contains("hidden")) buildPhone();
});

// ------------------------------------------------------------------ first start: the user's name
let nameOpen = false;
let nameAddr = "sir";
async function openName(first) {
  const s = await api.invoke("name:suggest");
  nameOpen = true;
  nameAddr = s.address || "sir";
  $("#nm-q").textContent = first ? "Good day. I'm Jarvis. Before we begin, what should I call you?" : "What should I call you?";
  $("#nm-input").value = s.userName || s.suggested || "";
  $("#nm-hint").textContent = s.userName || !s.suggested ? "Type it, or just say it after the chime." : "Is that right? Press Enter to confirm, or type or say your name.";
  [...$("#nm-addr").children].forEach((b) => b.classList.toggle("on", b.dataset.a === nameAddr));
  $("#name-drawer").classList.remove("hidden");
  setTimeout(() => {
    $("#nm-input").focus();
    $("#nm-input").select();
  }, 50);
}
function fillNameFromSpeech(text) {
  const t = text
    .replace(/^(you can |just )?(call me|my name is|my name's|it's|it is|i'm|i am|this is|name's)\s+/i, "")
    .replace(/[.!?,]+$/g, "")
    .trim();
  if (!t || /^(yes|yeah|yep|correct|that's right|that is right|right)$/i.test(t)) {
    if ($("#nm-input").value.trim()) saveName();
    return;
  }
  $("#nm-input").value = t.split(" ").slice(0, 4).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  $("#nm-hint").textContent = "Got it. Press Enter to confirm, or fix the spelling first.";
}
async function saveName() {
  const userName = $("#nm-input").value.trim();
  if (!userName) {
    $("#nm-hint").textContent = "I'll need at least a first name.";
    return;
  }
  nameOpen = false;
  $("#name-drawer").classList.add("hidden");
  const r = await api.invoke("name:set", { userName, address: nameAddr });
  settings = await api.invoke("settings:get");
  applySettings();
  addActivity("note", `Hello, ${r.userName}.${r.restartHint ? " New sessions will use the new name." : ""}`);
  term.focus();
}
$("#nm-ok").onclick = saveName;
$("#nm-input").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Enter") {
    e.preventDefault();
    saveName();
  }
});
$("#nm-addr").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  nameAddr = b.dataset.a;
  [...$("#nm-addr").children].forEach((c) => c.classList.toggle("on", c === b));
});

// ------------------------------------------------------------------ phone pairing
$("#btn-phone").onclick = () => ($("#phone-drawer").classList.contains("hidden") ? openPhone() : closePhone());
$("#ph-close").onclick = closePhone;
$("#phone-drawer").addEventListener("mousedown", (e) => e.target.id === "phone-drawer" && closePhone());
function openPhone() {
  $("#phone-drawer").classList.remove("hidden");
  buildPhone();
}
function closePhone() {
  $("#phone-drawer").classList.add("hidden");
  term.focus();
}
async function buildPhone(info) {
  info = info || (await api.invoke("remote:info"));
  const body = $("#ph-body");
  body.textContent = "";
  const sec = (t) => {
    const d = document.createElement("div");
    d.className = "dr-sec";
    d.textContent = t;
    body.appendChild(d);
  };
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const rowEl = (label, hint, control) => {
    const r = el("div", "dr-row");
    const l = el("div");
    l.append(el("span", "lbl", label), el("span", "hint", hint || ""));
    r.append(l, control);
    body.appendChild(r);
  };
  const tgl = (on, fn) => {
    const b = el("button", "toggle" + (on ? " on" : ""));
    b.onclick = fn;
    return b;
  };

  rowEl("Phone access", info.enabled ? (info.running ? `On · port ${info.port} · ${info.clients} connected` : "Starting…") : "Off", tgl(info.enabled, async () => buildPhone(await api.invoke("remote:set", { enabled: !info.enabled }))));
  if (info.error) body.appendChild(el("div", "ph-note ph-err", info.error));
  if (!info.enabled) return;

  sec("PAIR");
  const qr = el("div", "ph-qr");
  if (info.qr) {
    const img = el("img");
    img.src = info.qr;
    img.alt = "Pairing QR code";
    qr.appendChild(img);
  }
  const ol = el("ol", "ph-steps");
  for (const html of [
    "Connect the phone to the <b>same Wi-Fi</b> as this PC.",
    "Open the <b>camera</b> and point it at the code, then tap the link.",
    "iPhone: <b>Share → Add to Home Screen</b>. Android: <b>⋮ → Add to Home screen</b>.",
    "Open <b>Jarvis</b> from the home screen. Jarvis must be running on this PC.",
  ]) {
    const li = el("li");
    li.innerHTML = html;
    ol.appendChild(li);
  }
  qr.appendChild(ol);
  body.appendChild(qr);

  sec("LINKS");
  for (const u of info.urls) {
    const r = el("div", "ph-url");
    const b = el("button", "btn", "COPY");
    b.onclick = () => {
      api.send("clipboard:write", u.url);
      flash("Link copied: treat it like a password", 2500);
    };
    r.append(el("span", "lbl", u.label), el("code", "", u.url), b);
    body.appendChild(r);
  }

  sec("OPTIONS");
  rowEl("Speak phone replies on the PC too", "Off: replies to phone requests play only on the phone", tgl(info.phoneSpeakOnPc, async () => buildPhone(await api.invoke("remote:set", { phoneSpeakOnPc: !info.phoneSpeakOnPc }))));
  const nl = el("button", "btn", "NEW LINK");
  nl.onclick = async () => buildPhone(await api.invoke("remote:set", { newLink: true }));
  rowEl("Make a new link", "Old links and home-screen icons stop working", nl);
  body.appendChild(
    el(
      "div",
      "ph-note",
      "Anyone with the link can control Claude Code on this PC, so share it with nobody. Away from home: install Tailscale on the PC and the phone (see README). The in-app microphone needs HTTPS (Tailscale serve); on plain Wi-Fi, use the microphone key on the phone's keyboard."
    )
  );
}

// ------------------------------------------------------------------ telemetry
api.on("stats", (s) => {
  $("#m-cpu").style.width = s.cpu + "%";
  $("#m-cpu").parentElement.classList.toggle("hot", s.cpu > 85);
  $("#v-cpu").textContent = s.cpu + "%";
  const pct = Math.round((s.memUsed / s.memTotal) * 100);
  $("#m-mem").style.width = pct + "%";
  $("#m-mem").parentElement.classList.toggle("hot", pct > 88);
  $("#v-mem").textContent = `${(s.memUsed / 2 ** 30).toFixed(1)}/${Math.round(s.memTotal / 2 ** 30)}G`;
});
setInterval(() => {
  const w = Math.min(1, ui.wake);
  $("#m-wake").style.width = (w * 100).toFixed(0) + "%";
  $("#v-wake").textContent = w.toFixed(2);
  $("#sb-clock").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}, 120);

// ------------------------------------------------------------------ buttons
$("#win-min").onclick = () => api.send("win", "min");
$("#win-max").onclick = () => api.send("win", "max");
$("#win-close").onclick = () => api.send("win", "close");
$("#btn-new").onclick = () => newSession("new");
$("#btn-resume").onclick = () => newSession("resume");
$("#so-new").onclick = () => newSession("new");
$("#so-resume").onclick = () => newSession("resume");
function newSession(mode) {
  term.reset();
  api.send("session", mode);
}
$("#btn-talk").onclick = () => api.send("engine", { cmd: "ptt" });
$("#chip-mic").onclick = () => setSetting({ mic: !ui.micOn });
$("#chip-voice").onclick = () => setSetting({ tts: !ui.ttsOn });
$("#rp-replay").onclick = () => ui.lastSpoken && api.send("engine", { cmd: "speak", text: ui.lastSpoken, id: "replay", kind: "replay" });
$("#rp-stop").onclick = () => api.send("engine", { cmd: "stop", reason: "button" });
$("#btn-mute").onclick = toggleMute;
$("#btn-stop").onclick = stopAll;
document.addEventListener("keydown", (e) => {
  if (!e.ctrlKey || !e.altKey || e.shiftKey || (e.getModifierState && e.getModifierState("AltGraph"))) return;
  const k = e.code; // layout-independent
  if (k !== "KeyM" && k !== "KeyS") return;
  e.preventDefault();
  e.stopPropagation(); // keep it out of the terminal
  if (e.repeat) return;
  if (k === "KeyM") toggleMute();
  else stopAll();
}, true);
$("#btn-settings").onclick = () => ($("#drawer").classList.contains("hidden") ? openDrawer() : closeDrawer());
$("#dr-close").onclick = closeDrawer;
$("#drawer").addEventListener("mousedown", (e) => e.target.id === "drawer" && closeDrawer());

async function setSetting(patch) {
  settings = await api.invoke("settings:set", patch);
  applySettings();
}

function applySettings() {
  const flags = $("#flags");
  flags.textContent = "";
  const args = settings.claudeArgs || [];
  for (const [arg, label, warn] of [["--dangerously-skip-permissions", "SKIP-PERMISSIONS", true], ["--chrome", "CHROME", false]]) {
    if (!args.includes(arg)) continue;
    const d = document.createElement("div");
    d.className = "chip flag" + (warn ? " warn" : "");
    d.title = `Claude Code runs with ${arg}`;
    d.textContent = label;
    flags.appendChild(d);
  }
  ui.micOn = !!settings.mic;
  ui.ttsOn = !!settings.tts;
  if (term.options.fontSize !== settings.fontSize) {
    term.options.fontSize = settings.fontSize;
    refit();
  }
  $("#m-wake-th").style.left = `calc(${(settings.wakeThreshold * 100).toFixed(0)}% - 1px)`;
  $("#v-stt").textContent = (settings.sttModel || "base.en").toUpperCase();
  const v = VOICES.find((x) => x[0] === settings.voice);
  $("#v-voice").textContent =
    settings.ttsEngine === "piper" ? `JARVIS ${String(settings.piperQuality || "high").toUpperCase()}` : v ? v[1].split(" · ")[0].toUpperCase() : settings.voice;
  updateVisual();
}

// ------------------------------------------------------------------ settings drawer
function openDrawer() {
  buildDrawer();
  $("#drawer").classList.remove("hidden");
}
function closeDrawer() {
  $("#drawer").classList.add("hidden");
  term.focus();
}

function buildDrawer() {
  const body = $("#dr-body");
  body.textContent = "";
  const sec = (t) => {
    const d = document.createElement("div");
    d.className = "dr-sec";
    d.textContent = t;
    body.appendChild(d);
  };
  const row = (label, hint, control) => {
    const r = document.createElement("div");
    r.className = "dr-row";
    const l = document.createElement("div");
    l.innerHTML = `<span class="lbl"></span><span class="hint"></span>`;
    l.firstChild.textContent = label;
    l.lastChild.textContent = hint || "";
    r.append(l, control);
    body.appendChild(r);
  };
  const toggle = (key) => {
    const b = document.createElement("button");
    b.className = "toggle" + (settings[key] ? " on" : "");
    b.onclick = async () => {
      await setSetting({ [key]: !settings[key] });
      b.classList.toggle("on", !!settings[key]);
    };
    return b;
  };
  const slider = (key, min, max, step, fmt) => {
    const wrap = document.createElement("div");
    const i = document.createElement("input");
    i.type = "range";
    Object.assign(i, { min, max, step, value: settings[key] });
    const o = document.createElement("output");
    o.textContent = fmt(settings[key]);
    i.oninput = () => (o.textContent = fmt(Number(i.value)));
    i.onchange = () => setSetting({ [key]: Number(i.value) });
    wrap.append(i, o);
    return wrap;
  };
  const seg = (key, options) => {
    const s = document.createElement("div");
    s.className = "seg";
    for (const [val, label] of options) {
      const b = document.createElement("button");
      b.textContent = label;
      b.className = settings[key] === val ? "on" : "";
      b.onclick = async () => {
        await setSetting({ [key]: val });
        [...s.children].forEach((c) => c.classList.toggle("on", c === b));
      };
      s.appendChild(b);
    }
    return s;
  };

  sec("VOICE");
  const engSeg = seg("ttsEngine", [["piper", "JARVIS · PIPER"], ["kokoro", "KOKORO"]]);
  engSeg.addEventListener("click", () => setTimeout(() => { buildDrawer(); applySettings(); }, 150));
  row("Voice engine", "Piper = the Jarvis voice · Kokoro = the voice list below", engSeg);
  if (settings.ttsEngine === "piper") {
    row("Piper quality", "High sounds best · Medium is about 4× faster", seg("piperQuality", [["high", "HIGH"], ["medium", "MEDIUM"]]));
  }
  const sel = document.createElement("select");
  for (const [id, label] of VOICES) {
    const o = document.createElement("option");
    o.value = id;
    o.textContent = label;
    if (id === settings.voice) o.selected = true;
    sel.appendChild(o);
  }
  sel.onchange = async () => {
    await setSetting({ voice: sel.value });
    preview();
  };
  sel.disabled = settings.ttsEngine === "piper";
  row("Kokoro voice", settings.ttsEngine === "piper" ? "Used when the engine is Kokoro" : "All offline", sel);
  row("Speaking speed", "", slider("speed", 0.8, 1.3, 0.05, (v) => v.toFixed(2) + "×"));
  row("AI voice effect", "Light console reverb and shimmer", toggle("fx"));
  const pv = document.createElement("button");
  pv.className = "btn";
  pv.textContent = "PREVIEW";
  pv.onclick = preview;
  row("Hear it", "", pv);
  row("Spoken replies", "Say Claude's short summary out loud", toggle("tts"));
  row("Acknowledgements", `“Right away, ${settings.addr || "sir"}.” when a voice request is sent`, toggle("acks"));
  row("Greeting at start-up", "", toggle("greeting"));
  row("Check-ins", "A spoken “still working on it” when a task runs past two minutes", toggle("checkins"));

  sec("LISTENING");
  row("Wake word", "“Jarvis” or “Hey Jarvis” · lower = more sensitive", slider("wakeThreshold", 0.3, 0.8, 0.05, (v) => v.toFixed(2)));
  row("Send countdown", "Time to cancel before a voice request is sent", slider("countdownMs", 0, 5000, 250, (v) => (v ? (v / 1000).toFixed(2) + "s" : "instant")));
  row("Follow-up window", "Listen without the wake word after a voice reply", slider("followupSeconds", 0, 15, 1, (v) => (v ? v + "s" : "off")));
  row("Pause before I stop listening", "How long you can pause mid-sentence · longer = fewer cut-offs", slider("endpointSilence", 0.8, 3, 0.1, (v) => v.toFixed(1) + "s"));
  row("Mic boost", "For quiet microphones · raises speech detection, not the wake word", slider("micBoost", 1, 4, 0.25, (v) => (v > 1 ? v.toFixed(2) + "×" : "off")));
  row("Speech recognition", "Fast ≈1 s · Accurate ≈3 s (whisper.cpp, offline)", seg("sttModel", [["base.en", "FAST"], ["small.en", "ACCURATE"]]));

  sec("YOU");
  const nmBtn = document.createElement("button");
  nmBtn.className = "btn";
  nmBtn.textContent = "CHANGE";
  nmBtn.onclick = () => {
    closeDrawer();
    openName(false);
  };
  row("Your name", `${settings.userName || "not set"} · addressed as “${settings.addr || "sir"}”`, nmBtn);

  sec("CLAUDE CODE");
  const cwdBtn = document.createElement("button");
  cwdBtn.className = "btn";
  cwdBtn.textContent = "CHANGE";
  cwdBtn.onclick = async () => {
    settings.cwd = await api.invoke("cwd:pick");
    buildDrawer();
    flash("New sessions start in " + settings.cwd, 3000);
  };
  row("Working folder", settings.cwd + " · used by NEW sessions", cwdBtn);
  row("Font size", "", slider("fontSize", 11, 20, 1, (v) => v + "px"));

  const links = document.createElement("div");
  links.className = "dr-links";
  for (const [label, which] of [["OPEN JARVIS FOLDER", "root"], ["LOGS + PRONUNCIATIONS", "data"], ["WORKING FOLDER", "cwd"]]) {
    const b = document.createElement("button");
    b.className = "btn";
    b.textContent = label;
    b.onclick = () => api.send("open-path", which);
    links.appendChild(b);
  }
  body.appendChild(links);
  const foot = document.createElement("div");
  foot.className = "dr-foot";
  foot.textContent = `Jarvis ${settings.version || ""}\nclaude ${settings.claudeArgs.join(" ")}\nin ${settings.cwd}\nHotkey ${settings.hotkey.replace("Control", "Ctrl").replace("Alt", WIN ? "Alt" : "Option")} · Mic: ${ui.status.mic || "—"}`;
  foot.style.whiteSpace = "pre-line";
  body.appendChild(foot);
}

function preview() {
  api.send("engine", { cmd: "stop", reason: "preview" });
  api.send("engine", { cmd: "speak", text: `Good evening, ${settings.addr || "sir"}. This is how I'll sound. Shall we begin?`, id: "preview", kind: "preview" });
}

// ------------------------------------------------------------------ boot sequence
const boot = (() => {
  const steps = [
    ["core", "CORE INTERFACE"],
    ["mic", "AUDIO CAPTURE"],
    ["wake", "WAKE WORD · JARVIS"],
    ["stt", "SPEECH RECOGNITION · WHISPER"],
    ["tts", "VOICE SYNTHESIS"],
    ["claude", "CLAUDE CODE LINK"],
  ];
  const state = {};
  const els = {};
  const log = $("#boot-log");
  const r = new Reactor($("#boot-reactor"), { state: "boot" });
  const t0 = performance.now();
  let done = false;
  steps.forEach(([k, label], i) => {
    setTimeout(() => {
      const li = document.createElement("li");
      li.className = state[k] === true ? "ok" : state[k] === false ? "bad" : "wait";
      li.innerHTML = `<span class="k"></span><span class="v"></span>`;
      li.firstChild.textContent = label;
      li.lastChild.textContent = state[k] === true ? els[k + "_v"] || "ONLINE" : state[k] === false ? "FAULT" : "STANDBY";
      log.appendChild(li);
      els[k] = li;
      if (k === "core") mark("core", true, "OK");
    }, 180 + i * 170);
  });
  function mark(k, ok, text) {
    state[k] = ok;
    els[k + "_v"] = text;
    const li = els[k];
    if (li) {
      li.className = ok ? "ok" : "bad";
      li.lastChild.textContent = text;
    }
    r.pulse(0.5);
    maybeFinish();
  }
  function maybeFinish() {
    if (done) return;
    const all = steps.every(([k]) => state[k] !== undefined);
    const elapsed = performance.now() - t0;
    if (all && elapsed > 2200) finish();
    else if (all) setTimeout(maybeFinish, 2250 - elapsed);
  }
  function finish() {
    if (done) return;
    done = true;
    $("#boot").classList.add("out");
    setTimeout(() => {
      $("#boot").remove();
      refit();
      term.focus();
    }, 800);
  }
  setTimeout(finish, 9000); // never block the app on a slow model
  $("#boot").addEventListener("click", finish);
  return { mark, finish };
})();

// ------------------------------------------------------------------ start
(async () => {
  settings = await api.invoke("settings:get");
  term.options.fontSize = settings.fontSize || 14;
  applySettings();
  const st = settings.status || {};
  if (st.mic) { ui.status.mic = st.micDevice; boot.mark("mic", true, "ONLINE"); }
  if (st.wake) boot.mark("wake", true, "ARMED");
  if (st.stt) boot.mark("stt", true, "ONLINE");
  if (st.tts) boot.mark("tts", true, "ONLINE");
  renderVoice("idle");
  await document.fonts.ready;
  try { fit.fit(); } catch {}
  api.send("app:ready", { cols: term.cols, rows: term.rows });
  term.focus();
  if (!settings.userName) setTimeout(() => openName(true), 2600);
})();
