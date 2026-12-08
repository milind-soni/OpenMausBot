const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("notch", {
  stop: () => ipcRenderer.send("notch:stop"),
});
