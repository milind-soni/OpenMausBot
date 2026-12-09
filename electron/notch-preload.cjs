const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("notch", {
  stop: () => ipcRenderer.send("notch:stop"),
  mark: () => ipcRenderer.send("notch:mark"),
  pause: () => ipcRenderer.send("notch:pause"),
  open: () => ipcRenderer.send("notch:open"),
  close: () => ipcRenderer.send("notch:close"),
});
