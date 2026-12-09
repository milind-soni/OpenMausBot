const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("notch", {
  stop: () => ipcRenderer.send("notch:stop"),
  mark: () => ipcRenderer.send("notch:mark"),
  open: () => ipcRenderer.send("notch:open"),
});
