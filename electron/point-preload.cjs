const { contextBridge, ipcRenderer } = require("electron");

// What arrives before the page listens is kept, in order, for its first listener.
const CHANNELS = ["point-card:capture", "point-card:picture", "point-card:access", "point-card:reset"];
const waiting = [];
let listener = null;
for (const channel of CHANNELS) {
  ipcRenderer.on(channel, (_event, value) => {
    const message = { kind: channel.slice("point-card:".length), value };
    if (listener) listener(message);
    else waiting.push(message);
  });
}

const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The Point and ask input's bridge (src/point.tsx): captures and their pictures in, and what the input asks of the app. */
contextBridge.exposeInMainWorld("pointCard", {
  listen: (callback) => {
    listener = (message) => callback(message);
    for (const message of waiting.splice(0)) listener(message);
    return () => { listener = null; };
  },
  close: () => ipcRenderer.send("point-card:close"),
  size: (width, height) => ipcRenderer.send("point-card:size", { width: number(width), height: number(height) }),
  mode: (chat, busy) => ipcRenderer.send("point-card:mode", { chat: chat === true, busy: busy === true }),
  drag: (dx, dy) => ipcRenderer.send("point-card:drag", { dx: number(dx), dy: number(dy) }),
  look: (accent, dark, bot) => ipcRenderer.send("point-card:look", { accent: String(accent), dark: dark === true, bot: String(bot) }),
  allowScreen: () => ipcRenderer.send("point-card:allow-screen"),
  openInApp: (botId, threadId) => ipcRenderer.send("point-card:open-in-app", { botId: String(botId), threadId: String(threadId) }),
});
