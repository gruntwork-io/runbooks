/**
 * The window's preload. It runs sandboxed, before the page, and gives the
 * page the engine bridge (`bridge.ts`) as `window.engine`: a send and a
 * listener, over one IPC message per protocol message. The page gets no
 * `ipcRenderer`, no IPC event and nothing else of Electron's. It takes a
 * runbook dropped onto the window itself (`dropped.ts`), as only it can
 * read a dropped file's path, and sends main the path and how many files
 * were dropped.
 *
 * electron-vite builds it as CommonJS (`app-out/preload/index.cjs`): a
 * sandboxed preload is a script, and may require only electron.
 */
import { contextBridge, ipcRenderer, webUtils } from "electron"
import { BRIDGE, makeBridge } from "./bridge.ts"
import { DROPPED, type DropTarget, followDrops } from "./dropped.ts"

// A preload runs in its page's window, which main's code, with no DOM types, does not declare.
declare const window: DropTarget

contextBridge.exposeInMainWorld(BRIDGE, makeBridge(ipcRenderer))
followDrops(
  window,
  (file) => webUtils.getPathForFile(file),
  (dropped) => ipcRenderer.send(DROPPED, dropped),
)
