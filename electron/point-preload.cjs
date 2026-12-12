const { contextBridge, ipcRenderer } = require("electron");

// The first view can arrive before the page has drawn and listened: it is kept for the first listener.
let latest = null;
const listeners = new Set();
ipcRenderer.on("point-card:show", (_event, view) => {
  latest = view;
  for (const listener of listeners) listener(view);
});

/** The Point and ask input's bridge (src/point.tsx): what was pointed at, and closing the input. */
contextBridge.exposeInMainWorld("pointCard", {
  onShow: (callback) => {
    const listener = (view) => callback(view);
    listeners.add(listener);
    if (latest) queueMicrotask(() => { if (listeners.has(listener)) listener(latest); });
    return () => listeners.delete(listener);
  },
  close: () => ipcRenderer.send("point-card:close"),
});
