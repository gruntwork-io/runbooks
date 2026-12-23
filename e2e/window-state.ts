import fs from "node:fs"
import path from "node:path"
import { type ElectronApplication, expect, type Page } from "@playwright/test"
import { sizeWindow } from "./fixtures.ts"
import { readFromMain } from "./main-process.ts"

export const stateFile = (userDataDir: string) => path.join(userDataDir, "Local State")

const savedIn = (userDataDir: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(stateFile(userDataDir), "utf8")).windowStates?.main
  } catch {
    return undefined
  }
}

export const saves = (userDataDir: string, state: Readonly<Record<string, number | boolean>>) =>
  expect.poll(() => savedIn(userDataDir), { timeout: 30_000 }).toMatchObject(state)

export const placed = ({
  x,
  y,
  width,
  height,
}: {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}) => ({ left: x, top: y, right: x + width, bottom: y + height })

/** Sizes the window, and waits until the next start would open it so. */
export async function sizeForNextStart(
  app: ElectronApplication,
  page: Page,
  userDataDir: string,
  width: number,
  height: number,
) {
  await sizeWindow(app, page, width, height)
  const bounds = await readFromMain(
    app,
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBounds(),
    undefined,
  )
  if (bounds === undefined) throw new Error("There is no window.")
  await saves(userDataDir, placed(bounds))
}
