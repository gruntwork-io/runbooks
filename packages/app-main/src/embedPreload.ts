/**
 * The preload of the `<webview>` guests that show a page from a runbook's
 * assets folder: the relay (`embedRelay.ts`). vetAttach gives it to those
 * guests only, and a site's guest gets none.
 *
 * electron-vite builds it as CommonJS (`app-out/preload/embed.cjs`): a
 * sandboxed preload is a script, and may require only electron.
 */
import { ipcRenderer } from "electron"
import { installEmbedRelay, type RelayWindow } from "./embedRelay.ts"

// A preload runs in its page's window, which main's code, with no DOM types, does not declare.
declare const window: RelayWindow

installEmbedRelay(window, ipcRenderer)
