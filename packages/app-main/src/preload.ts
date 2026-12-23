import { contextBridge, ipcRenderer, webUtils } from "electron"
import type { EngineBridge } from "@runbooks/core/pageBridge"
import { BRIDGE, makeBridge } from "./bridge.ts"
import { DROPPED, type DropTarget, followDrops } from "./dropped.ts"

declare const window: DropTarget

contextBridge.exposeInMainWorld(BRIDGE, makeBridge(ipcRenderer) satisfies EngineBridge)
followDrops(
  window,
  (file) => webUtils.getPathForFile(file),
  (dropped) => ipcRenderer.send(DROPPED, dropped),
)
