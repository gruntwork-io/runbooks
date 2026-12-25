import path from "node:path"
import type { ElectronApplication } from "@playwright/test"
import { readFromMain, runInMain } from "../main-process.ts"

/** Stands in for the file manager and the browser, before the window can be pressed: the real ones take the focus. */
export const standInForOthers = (app: ElectronApplication): Promise<void> =>
  runInMain(
    app,
    ({ shell }) => {
      const asked: string[][] = []
      Object.assign(globalThis, { askedOfOthers: asked })
      shell.showItemInFolder = (file) => void asked.push(["show", file])
      shell.openPath = async (opened) => {
        asked.push(["open", opened])
        return ""
      }
      shell.openExternal = async (url) => void asked.push(["browse", url])
    },
    undefined,
  )

/** All that was asked of them since the app opened, with a file of the runbook's named from its folder. */
export async function askedOfOthers(
  app: ElectronApplication,
  folder: string,
): Promise<ReadonlyArray<string>> {
  const asked = await readFromMain(
    app,
    () => Reflect.get(globalThis, "askedOfOthers") as string[][],
    undefined,
  )
  return asked.map(([what = "", it = ""]) =>
    [what, it.startsWith(folder) ? path.relative(folder, it) || "its folder" : it].join(" "),
  )
}
