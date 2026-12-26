const { contextBridge, ipcRenderer } = require("electron");

const paired = typeof process !== "undefined" && process.argv?.includes("--paired-point");

// A paired reset discards pending input but keeps permission and voice model progress. Each listener stops only itself: React
// can end an earlier subscription after a newer one began, which must not leave the page deaf.
const CHANNELS = ["point-card:visible", "point-card:capture", "point-card:picture", "point-card:access", "point-card:reset", "point-card:words", "point-card:voice-ready", "point-card:voice-error", "point-card:recording"];
let waiting = [];
const listeners = new Set();
for (const channel of CHANNELS) {
  ipcRenderer.on(channel, (_event, value) => {
    const message = { kind: channel.slice("point-card:".length), value };
    if (listeners.size) for (const listener of listeners) listener(message);
    else {
      if (paired && message.kind === "reset") {
        waiting = waiting.filter(({ kind, value }) => kind === "access" || kind === "voice-ready" ||
          (kind === "picture" && value?.error === "no-access" && !value.bytes));
      }
      waiting.push(message);
    }
  });
}

// The input's own mic: its words while it listens, and why it stopped.
for (const [channel, kind] of [["speech:transcript", "dictation"], ["speech:end", "dictation-end"]]) {
  ipcRenderer.on(channel, (_event, value) => { for (const listener of listeners) listener({ kind, value }); });
}

const pressed = () => location.protocol === "http:" || navigator.userActivation?.isActive === true;
const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The Show and tell input's bridge (src/point.tsx): captures and their pictures in, and what the input asks of the app. */
contextBridge.exposeInMainWorld("pointCard", {
  ...(paired ? {
    paired: {
      scope: process.argv.find(arg => /^--point-scope=[a-f0-9]{64}$/.test(arg))?.split("=")[1] ?? crypto.randomUUID(),
      ...(process.argv.includes("--signed-in-point") ? {
        replies: () => ipcRenderer.invoke("point-card:replies"),
        list: () => ipcRenderer.invoke("point-card:list"),
        create: (botId, sendId) => ipcRenderer.invoke("point-card:create", botId, sendId),
      } : {}),
      send: draft => ipcRenderer.invoke("point-card:send", draft),
      cancel: () => ipcRenderer.send("point-card:cancel-send"),
    },
  } : {}),
  listen: (callback) => {
    const listener = (message) => callback(message);
    listeners.add(listener);
    for (const message of waiting.splice(0)) listener(message);
    return () => { listeners.delete(listener); };
  },
  retain: (ids, through) => ipcRenderer.send("point-card:retain", { ids: Array.isArray(ids) ? ids.filter(Number.isSafeInteger).slice(0, 32) : [], through: Number.isSafeInteger(through) ? through : 0 }),
  close: () => ipcRenderer.send("point-card:close"),
  size: (width, height) => ipcRenderer.send("point-card:size", { width: number(width), height: number(height) }),
  mode: (chat, busy) => ipcRenderer.send("point-card:mode", { chat: chat === true, busy: busy === true }),
  drag: (dx, dy) => ipcRenderer.send("point-card:drag", { dx: number(dx), dy: number(dy) }),
  look: (accent, dark, bot) => ipcRenderer.send("point-card:look", { accent: String(accent), dark: dark === true, bot: String(bot) }),
  allowScreen: () => { if (pressed()) ipcRenderer.send("point-card:allow-screen"); },
  cancelVoiceDownload: () => ipcRenderer.send("point-card:voice-cancel"),
  dictate: (on) => { if (!on || pressed()) ipcRenderer.send("point-card:dictate", on === true); },
  openInApp: (botId, threadId) => ipcRenderer.send("point-card:open-in-app", { botId: String(botId), threadId: String(threadId) }),
});
