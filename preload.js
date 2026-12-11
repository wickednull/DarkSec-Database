/* Minimal, sandboxed bridge. The renderer never receives Node or ipcRenderer. */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("darksecDesktop", {
  info: () => ipcRenderer.invoke("darksec:info"),
  openExternal: (url) => ipcRenderer.invoke("darksec:open-external", url),
  openPath: (target) => ipcRenderer.invoke("darksec:open-path", target),
  pickPath: (kind) => ipcRenderer.invoke("darksec:pick-path", kind),
  setZoom: (factor) => ipcRenderer.invoke("darksec:set-zoom", factor),
});
