import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { Trash } from "@runbooks/core/services/Trash"
import { appTrash, testTrashFolderOn } from "./trash.ts"

let root: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-trash-"))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

/** A session's folder with a file in it, as the engine leaves one. */
const sessionFolder = () => {
  const folder = path.join(root, "dirs", "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")
  fs.mkdirSync(path.join(folder, "repo"), { recursive: true })
  fs.writeFileSync(path.join(folder, "repo", "main.tf"), "terraform {}")
  return folder
}

const move = (layer: ReturnType<typeof appTrash>, folder: string) =>
  Effect.runPromise(
    Effect.flatMap(Trash, (trash) => trash.move(folder)).pipe(Effect.provide(layer), Effect.result),
  )

describe("the app's trash", () => {
  it("gives the folder to Electron's trashItem", async () => {
    const folder = sessionFolder()
    const given: string[] = []
    const moved = await move(
      appTrash(async (item) => void given.push(item), undefined),
      folder,
    )
    expect(moved._tag).toBe("Success")
    expect(given).toEqual([folder])
  })

  it("moves nothing for a folder that is not there", async () => {
    const given: string[] = []
    const moved = await move(
      appTrash(async (item) => void given.push(item), undefined),
      path.join(root, "dirs", "gone"),
    )
    expect(moved._tag).toBe("Success")
    expect(given).toEqual([])
  })

  it("trashes a session folder that is a link to nothing, the link itself, not as a folder that is not there", async () => {
    const folder = path.join(root, "dirs", "0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")
    fs.mkdirSync(path.dirname(folder), { recursive: true })
    fs.symlinkSync(path.join(root, "nowhere"), folder)
    const given: string[] = []
    const moved = await move(
      appTrash(async (item) => void given.push(item), undefined),
      folder,
    )
    expect(moved._tag).toBe("Success")
    expect(given).toEqual([folder])
    // Into the test folder, the link goes, still a link to nothing.
    const testFolder = path.join(root, "trash")
    fs.mkdirSync(testFolder)
    expect(
      (
        await move(
          appTrash(async () => {}, testFolder),
          folder,
        )
      )._tag,
    ).toBe("Success")
    expect(() => fs.lstatSync(folder)).toThrow()
    const taken = path.join(testFolder, path.basename(folder))
    expect(fs.lstatSync(taken).isSymbolicLink()).toBe(true)
    expect(fs.readlinkSync(taken)).toBe(path.join(root, "nowhere"))
  })

  it("fails with why when the trash refuses the folder", async () => {
    const folder = sessionFolder()
    const moved = await move(
      appTrash(() => Promise.reject(new Error("The trash is full.")), undefined),
      folder,
    )
    expect(moved._tag === "Failure" && moved.failure).toMatchObject({
      _tag: "TrashError",
      path: folder,
      cause: new Error("The trash is full."),
    })
  })

  it("moves the folder, files and all, into the test folder instead, keeping its name", async () => {
    const folder = sessionFolder()
    const testFolder = path.join(root, "trash")
    fs.mkdirSync(testFolder)
    const given: string[] = []
    const moved = await move(
      appTrash(async (item) => void given.push(item), testFolder),
      folder,
    )
    expect(moved._tag).toBe("Success")
    expect(given).toEqual([])
    expect(fs.existsSync(folder)).toBe(false)
    expect(fs.readdirSync(testFolder)).toEqual([path.basename(folder)])
    expect(
      fs.readFileSync(path.join(testFolder, path.basename(folder), "repo", "main.tf"), "utf8"),
    ).toBe("terraform {}")
  })
})

describe("the folder that stands in for the trash", () => {
  it("is RUNBOOKS_TEST_TRASH_DIR only in an app that is not packaged", () => {
    expect(testTrashFolderOn(false, { RUNBOOKS_TEST_TRASH_DIR: "/tmp/trash" })).toBe("/tmp/trash")
    expect(testTrashFolderOn(true, { RUNBOOKS_TEST_TRASH_DIR: "/tmp/trash" })).toBeUndefined()
    expect(testTrashFolderOn(false, { RUNBOOKS_TEST_TRASH_DIR: "" })).toBeUndefined()
    expect(testTrashFolderOn(false, {})).toBeUndefined()
  })
})
