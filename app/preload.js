// Narrow bridge between the HUD page and the main process.
"use strict";
const { contextBridge, ipcRenderer } = require("electron");

const LISTEN = new Set(["pty:data", "pty:exit", "pty:start", "engine", "hook", "stats", "win:state", "update", "remote", "session:reset", "hud:repaint"]);
const SEND = new Set(["pty:write", "pty:resize", "app:ready", "session", "voice:send", "engine", "clipboard:write", "open-external", "open-path", "win"]);
const INVOKE = new Set(["settings:get", "settings:set", "clipboard:read", "cwd:pick", "remote:info", "remote:set", "name:suggest", "name:set", "stop:all"]);

contextBridge.exposeInMainWorld("jarvis", {
  platform: process.platform,
  on(channel, fn) {
    if (!LISTEN.has(channel)) throw new Error(`blocked channel ${channel}`);
    const h = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
  send(channel, payload) {
    if (!SEND.has(channel)) throw new Error(`blocked channel ${channel}`);
    ipcRenderer.send(channel, payload);
  },
  invoke(channel, payload) {
    if (!INVOKE.has(channel)) throw new Error(`blocked channel ${channel}`);
    return ipcRenderer.invoke(channel, payload);
  },
});
