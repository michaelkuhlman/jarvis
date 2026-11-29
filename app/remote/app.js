// Jarvis phone companion. Served by the Jarvis app on the PC under /r/<token>/, so every URL here is relative.
"use strict";

const $ = (s) => document.querySelector(s);
const API = "api/";
const store = {
  get: (k, d) => {
    try {
      const v = localStorage.getItem("jarvis-" + k);
      return v == null ? d : v;
    } catch {
      return d;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem("jarvis-" + k, String(v));
    } catch {}
  },
};
const cid = store.get("cid", "") || "c" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
store.set("cid", cid);

const ui = { busy: false, alive: false, online: false, lastTool: "", voice: store.get("voice", "1") === "1", sending: false, countdown: null };

// ------------------------------------------------------------------ status
function render() {
  const state = !ui.online ? "offline" : !ui.alive ? "nosession" : ui.busy ? "working" : "idle";
  document.body.dataset.state = state;
  $("#status").textContent = { offline: "PC NOT REACHABLE", nosession: "NO SESSION · MENU ⋯ NEW", working: "WORKING", idle: "LINKED" }[state];
  $("#working").classList.toggle("hidden", !ui.busy);
  $("#working-text").textContent = ui.lastTool || "Claude is working…";
  $("#empty").classList.toggle("hidden", $("#feed").children.length > 0);
}

// ------------------------------------------------------------------ tiny, safe markdown
function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function md(text) {
  const parts = String(text || "").split(/```[^\n]*\n?/);
  let html = "";
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      html += `<pre>${esc(part.replace(/\n$/, ""))}</pre>`;
      return;
    }
    const lines = esc(part).split("\n");
    for (let line of lines) {
      line = line
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
        .replace(/^#{1,6}\s+(.*)$/, "<b class='h'>$1</b>")
        .replace(/^\s*[-*]\s+/, "• ");
      html += line + "\n";
    }
  });
  return html.trim();
}

// ------------------------------------------------------------------ feed
const feed = $("#feed");
let steps = null; // the tool list of the current turn

function scrollDown(force) {
  const chat = $("#chat");
  const near = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 220;
  if (force || near) requestAnimationFrame(() => (chat.scrollTop = chat.scrollHeight));
}

function li(cls) {
  const el = document.createElement("li");
  el.className = cls;
  feed.appendChild(el);
  while (feed.children.length > 120) feed.removeChild(feed.firstChild);
  return el;
}

function addPrompt(p) {
  const el = li("msg me");
  const via = { phone: p.cid === cid ? "" : "📱 ", voice: "🎙 ", keyboard: "⌨ " }[p.via] || "";
  el.textContent = via + p.text;
  steps = null;
  scrollDown(true);
}

function addTool(t) {
  if (!steps) {
    const el = li("steps");
    const sum = document.createElement("div");
    sum.className = "steps-sum";
    const list = document.createElement("ol");
    el.append(sum, list);
    el.onclick = () => el.classList.toggle("open");
    steps = { el, sum, list, n: 0 };
  }
  steps.n++;
  const item = document.createElement("li");
  const b = document.createElement("b");
  b.textContent = t.tool;
  item.append(b, document.createTextNode(t.detail ? " " + t.detail : ""));
  steps.list.appendChild(item);
  steps.sum.textContent = `${steps.n} step${steps.n === 1 ? "" : "s"} · ${t.tool}${t.detail ? " · " + t.detail : ""}`;
  scrollDown();
}

function addReply(r) {
  steps = null;
  const el = li("msg jarvis");
  el.dataset.reply = r.id || "";
  if (r.spoken) {
    const s = document.createElement("div");
    s.className = "spoken";
    s.textContent = r.spoken;
    const play = document.createElement("button");
    play.className = "play";
    play.setAttribute("aria-label", "Say it");
    play.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/></svg>';
    play.onclick = (e) => {
      e.stopPropagation();
      speakText(r.spoken);
    };
    s.appendChild(play);
    el.appendChild(s);
  }
  if (r.text) {
    const body = document.createElement("div");
    body.className = "body";
    body.innerHTML = md(r.text);
    el.appendChild(body);
    if (r.text.length > 700) {
      el.classList.add("long");
      const more = document.createElement("button");
      more.className = "more";
      more.textContent = "Show all";
      more.onclick = () => {
        el.classList.toggle("long");
        more.textContent = el.classList.contains("long") ? "Show all" : "Show less";
      };
      el.appendChild(more);
    }
  }
  scrollDown(true);
}

function addNote(text, cls = "note") {
  const el = li(cls);
  el.textContent = text;
  scrollDown();
}

function renderHistory(history) {
  feed.textContent = "";
  steps = null;
  for (const h of history || []) {
    if (h.type === "prompt") addPrompt(h);
    else if (h.type === "reply") addReply(h);
    else if (h.type === "failure") addNote("⚠ " + h.error, "note err");
    else if (h.type === "notice") addNote(h.message);
  }
  scrollDown(true);
  render();
}

// ------------------------------------------------------------------ live events
let es = null;
function connect() {
  if (es) es.close();
  es = new EventSource(`${API}events?cid=${encodeURIComponent(cid)}`);
  es.addEventListener("hello", (e) => {
    const s = JSON.parse(e.data);
    ui.online = true;
    ui.busy = s.busy;
    ui.alive = s.alive;
    $("#menu-foot").textContent = `Jarvis ${s.version || ""} · ${s.cwd || ""}`;
    renderHistory(s.history);
  });
  const on = (type, fn) => es.addEventListener(type, (e) => fn(JSON.parse(e.data)));
  on("prompt", (p) => {
    addPrompt(p);
    ui.busy = true;
    render();
  });
  on("tool", (t) => {
    ui.lastTool = `${t.tool}${t.detail ? " · " + t.detail : ""}`;
    addTool(t);
    render();
  });
  on("reply", (r) => {
    ui.lastTool = "";
    addReply(r);
  });
  on("audio", (a) => {
    if (a.cid === cid && ui.voice) playUrl(a.url);
  });
  on("busy", (b) => {
    ui.busy = b.busy;
    if (!b.busy) ui.lastTool = "";
    render();
  });
  on("failure", (f) => addNote("⚠ " + f.error, "note err"));
  on("notice", (n) => addNote(n.message));
  on("session", (s) => {
    ui.alive = true;
    addNote(s.mode === "resume" ? "Resumed the last session." : "New Claude Code session.");
    render();
  });
  on("ended", () => {
    ui.alive = false;
    ui.busy = false;
    addNote("Claude Code exited. Menu ⋯ → New session.");
    render();
  });
  es.onopen = () => {
    ui.online = true;
    render();
  };
  es.onerror = () => {
    ui.online = false;
    render();
  };
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && (!es || es.readyState === 2 || !ui.online)) connect();
});
window.addEventListener("online", connect);

async function post(path, body, raw) {
  const r = await fetch(API + path, {
    method: "POST",
    headers: { "content-type": raw ? "audio/wav" : "application/json" },
    body: raw ? body : JSON.stringify(body || {}),
  });
  let data = {};
  try {
    data = await r.json();
  } catch {}
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

// ------------------------------------------------------------------ audio out
let actx = null;
let playing = null;
function audioCtx() {
  if (!actx) {
    const C = window.AudioContext || window.webkitAudioContext;
    if (!C) return null;
    actx = new C();
  }
  if (actx.state === "suspended") actx.resume();
  return actx;
}
function unlockAudio() {
  const ctx = audioCtx();
  if (!ctx) return;
  // iOS only lets a page play sound after a tap; a silent buffer during a tap unlocks it for later replies.
  const b = ctx.createBuffer(1, 1, 22050);
  const s = ctx.createBufferSource();
  s.buffer = b;
  s.connect(ctx.destination);
  s.start(0);
}
async function playUrl(url) {
  const ctx = audioCtx();
  if (!ctx) return;
  try {
    const buf = await (await fetch(url)).arrayBuffer();
    const audio = await new Promise((res, rej) => ctx.decodeAudioData(buf, res, rej));
    stopAudio();
    const src = ctx.createBufferSource();
    src.buffer = audio;
    src.connect(ctx.destination);
    src.onended = () => {
      if (playing === src) playing = null;
      document.body.classList.remove("speaking");
    };
    src.start(0);
    playing = src;
    document.body.classList.add("speaking");
  } catch (e) {
    console.warn("play failed", e);
  }
}
function stopAudio() {
  if (playing) {
    try {
      playing.stop();
    } catch {}
    playing = null;
  }
  document.body.classList.remove("speaking");
}
async function speakText(text) {
  unlockAudio();
  try {
    const r = await post("speak", { text });
    if (r.url) playUrl(r.url);
  } catch (e) {
    hint("Couldn't make the voice: " + e.message);
  }
}

// ------------------------------------------------------------------ composer
const input = $("#input");
function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 150) + "px";
}
input.addEventListener("input", () => {
  autosize();
  cancelCountdown();
});
input.addEventListener("focus", cancelCountdown);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendNow();
  }
});
$("#send").onclick = sendNow;

let hintTimer = null;
function hint(text, ms = 6000) {
  const h = $("#hint");
  h.textContent = text;
  h.classList.toggle("hidden", !text);
  clearTimeout(hintTimer);
  if (text) hintTimer = setTimeout(() => h.classList.add("hidden"), ms);
}

async function sendNow() {
  cancelCountdown();
  const text = input.value.trim();
  if (!text || ui.sending) return;
  unlockAudio();
  stopAudio();
  ui.sending = true;
  $("#send").classList.add("busy");
  try {
    await post("prompt", { text, cid });
    input.value = "";
    autosize();
    hint("");
  } catch (e) {
    hint(e.message);
  } finally {
    ui.sending = false;
    $("#send").classList.remove("busy");
  }
}

function startCountdown(ms = 2000) {
  cancelCountdown();
  const bar = $("#send-bar");
  bar.style.transition = "none";
  bar.style.transform = "scaleX(1)";
  requestAnimationFrame(() => {
    bar.style.transition = `transform ${ms}ms linear`;
    bar.style.transform = "scaleX(0)";
  });
  $("#send").classList.add("counting");
  ui.countdown = setTimeout(sendNow, ms);
  hint("Sending… tap the text to edit it first.", ms + 200);
}
function cancelCountdown() {
  if (!ui.countdown) return;
  clearTimeout(ui.countdown);
  ui.countdown = null;
  $("#send").classList.remove("counting");
  $("#send-bar").style.transform = "scaleX(0)";
}

$("#stop-btn").onclick = () => post("keys", { key: "esc" }).catch((e) => hint(e.message));

// ------------------------------------------------------------------ microphone (needs HTTPS)
const canRecord = window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia;
const rec = { on: false, stream: null, proc: null, src: null, chunks: [], rate: 48000, timer: null };
$("#mic").classList.toggle("unavailable", !canRecord);
$("#mic").onclick = async () => {
  unlockAudio();
  if (!canRecord) {
    input.focus();
    hint("Use the 🎤 on your keyboard to dictate. (The in-app mic needs a secure https link, see the README: Tailscale.)", 9000);
    return;
  }
  if (rec.on) return stopRecording(true);
  try {
    stopAudio();
    const ctx = audioCtx();
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    rec.src = ctx.createMediaStreamSource(rec.stream);
    rec.proc = ctx.createScriptProcessor(4096, 1, 1);
    rec.chunks = [];
    rec.rate = ctx.sampleRate;
    rec.proc.onaudioprocess = (e) => rec.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    rec.src.connect(rec.proc);
    rec.proc.connect(ctx.destination);
    rec.on = true;
    document.body.classList.add("recording");
    hint("Listening… tap the mic again when you're done.", 46000);
    rec.timer = setTimeout(() => stopRecording(true), 45000);
  } catch (e) {
    hint("Microphone blocked: " + e.message);
  }
};

function stopRecording(send) {
  clearTimeout(rec.timer);
  rec.on = false;
  document.body.classList.remove("recording");
  try {
    rec.src && rec.src.disconnect();
    rec.proc && rec.proc.disconnect();
  } catch {}
  if (rec.stream) rec.stream.getTracks().forEach((t) => t.stop());
  rec.stream = null;
  if (!send) return;
  const wav = encodeWav(downsample(rec.chunks, rec.rate, 16000), 16000);
  rec.chunks = [];
  hint("Transcribing…", 60000);
  post("transcribe", wav, true)
    .then((r) => {
      if (!r.text) return hint("I didn't catch that.");
      input.value = (input.value ? input.value + " " : "") + r.text;
      autosize();
      startCountdown(2000);
    })
    .catch((e) => hint(e.message));
}

function downsample(chunks, from, to) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const all = new Float32Array(n);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  if (from === to) return all;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(all.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.min(all.length, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = a; j < b; j++) s += all[j];
    out[i] = s / Math.max(1, b - a);
  }
  return out;
}

function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

// ------------------------------------------------------------------ menu
$("#menu-btn").onclick = (e) => {
  e.stopPropagation();
  $("#menu").classList.toggle("hidden");
};
document.addEventListener("click", (e) => {
  if (!e.target.closest("#menu")) $("#menu").classList.add("hidden");
});
$("#opt-voice").checked = ui.voice;
$("#opt-voice").onchange = (e) => {
  ui.voice = e.target.checked;
  store.set("voice", ui.voice ? "1" : "0");
  if (ui.voice) unlockAudio();
  else stopAudio();
};
document.querySelectorAll("#menu [data-act]").forEach((b) => {
  b.onclick = () => {
    $("#menu").classList.add("hidden");
    post("session", { mode: b.dataset.act }).catch((e) => hint(e.message));
  };
});

// ------------------------------------------------------------------ SCREEN tab: the live Claude Code terminal
let term = null;
let screenEs = null;
let fontSize = Number(store.get("font", "9")) || 9;
function ensureTerm() {
  if (term || !window.Terminal) return;
  term = new Terminal({
    fontFamily: 'Menlo, "Cascadia Mono", Consolas, "Roboto Mono", monospace',
    fontSize,
    lineHeight: 1.05,
    scrollback: 2000,
    cursorBlink: false,
    theme: { background: "#03090f", foreground: "#d6ecf5", cursor: "#4fd8ff", selectionBackground: "rgba(79,216,255,0.32)", cyan: "#4fd8ff", brightBlack: "#4b6676" },
  });
  term.open($("#term"));
  term.onData((d) => post("keys", { text: d }).catch(() => {}));
}
function openScreen() {
  ensureTerm();
  if (screenEs) screenEs.close();
  screenEs = new EventSource(`${API}events?screen=1&cid=${encodeURIComponent(cid)}`);
  screenEs.addEventListener("snapshot", (e) => {
    const s = JSON.parse(e.data);
    term.reset();
    if (s.cols && s.rows) term.resize(s.cols, s.rows);
    term.write(s.data || "");
    setTimeout(() => ($("#term-wrap").scrollTop = $("#term-wrap").scrollHeight), 60);
  });
  screenEs.addEventListener("pty", (e) => term.write(JSON.parse(e.data).d));
  screenEs.addEventListener("resize", (e) => {
    const s = JSON.parse(e.data);
    term.resize(s.cols, s.rows);
  });
}
function closeScreen() {
  if (screenEs) screenEs.close();
  screenEs = null;
}
function showTab(which) {
  const screen = which === "screen";
  $("#tab-chat").classList.toggle("on", !screen);
  $("#tab-screen").classList.toggle("on", screen);
  $("#chat").classList.toggle("hidden", screen);
  $("#screen").classList.toggle("hidden", !screen);
  document.body.classList.toggle("on-screen", screen);
  if (screen) openScreen();
  else closeScreen();
}
$("#tab-chat").onclick = () => showTab("chat");
$("#tab-screen").onclick = () => showTab("screen");
document.querySelectorAll("#keys [data-k]").forEach((b) => {
  b.onclick = () => post("keys", { key: b.dataset.k }).catch((e) => hint(e.message));
});
function zoom(d) {
  fontSize = Math.max(6, Math.min(16, fontSize + d));
  store.set("font", fontSize);
  if (term) term.options.fontSize = fontSize;
}
$("#zoom-in").onclick = () => zoom(1);
$("#zoom-out").onclick = () => zoom(-1);

// ------------------------------------------------------------------ start
if (window.isSecureContext && "serviceWorker" in navigator) navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(() => {});
render();
connect();
