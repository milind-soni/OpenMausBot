const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("follow", {
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("follow:state", listener);
    return () => ipcRenderer.removeListener("follow:state", listener);
  },
  openChat: () => ipcRenderer.send("follow:open-chat"),
  menu: () => ipcRenderer.send("follow:menu"),
  report: (kind, detail) => ipcRenderer.send("follow:report", kind, detail),
});
