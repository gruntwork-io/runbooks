/** A sandboxed preload may require only electron, so the built embed.cjs requires nothing else. */
import { ipcRenderer } from "electron"
import { installEmbedRelay, type RelayWindow } from "./embedRelay.ts"

declare const window: RelayWindow

installEmbedRelay(window, ipcRenderer)
