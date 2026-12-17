import { ipcRenderer } from "electron"
import { installEmbedRelay, type RelayWindow } from "./embedRelay.ts"

declare const window: RelayWindow

installEmbedRelay(window, ipcRenderer)
