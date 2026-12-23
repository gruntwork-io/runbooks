import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron"
import type { EngineBridge } from "@runbooks/core/pageBridge"
import { BRIDGE, makeBridge, ZOOM_BRIDGE } from "./bridge.ts"
import { DROPPED, type DropTarget, followDrops } from "./dropped.ts"

declare const window: DropTarget

contextBridge.exposeInMainWorld(BRIDGE, makeBridge(ipcRenderer) satisfies EngineBridge)
contextBridge.exposeInMainWorld(ZOOM_BRIDGE, { level: () => webFrame.getZoomLevel() })
followDrops(
  window,
  (file) => webUtils.getPathForFile(file),
  (dropped) => ipcRenderer.send(DROPPED, dropped),
)
