const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bubble", {
  open: () => ipcRenderer.send("chat-bubble:open"),
  hide: () => ipcRenderer.send("chat-bubble:hide"),
});
