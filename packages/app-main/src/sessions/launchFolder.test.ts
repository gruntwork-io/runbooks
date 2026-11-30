import { describe, expect, it } from "bun:test"
import os from "node:os"
import path from "node:path"
import { LIMITS } from "@runbooks/core/protocol"
import { desktopFolders, launchFolder } from "./launchFolder.ts"

describe("launchFolder", () => {
  const desktop = { home: "/home/me", appFolder: "/opt/Runbooks" }

  it("is the folder `runbooks` was run in", () => {
    expect(launchFolder("/home/me/project", desktop)).toBe("/home/me/project")
    expect(launchFolder("/home/me/project/", desktop)).toBe("/home/me/project")
    expect(launchFolder("/home/me/project/../infra", desktop)).toBe("/home/me/infra")
    const longest = `/${"a".repeat(LIMITS.maxLaunchFolderLength - 1)}`
    expect(launchFolder(longest, desktop)).toBe(longest)
  })

  it.each([
    ["the file system's root, where macOS starts an app opened from the dock", "/"],
    ["the home folder, where Linux desktops start an app", "/home/me"],
    ["the home folder with a trailing slash", "/home/me/"],
    ["the app's own folder, where a Windows shortcut starts it", "/opt/Runbooks"],
    ["a folder that is not absolute", "project"],
    ["a folder that can't be read", undefined],
    ["a folder longer than the engine takes", `/${"a".repeat(LIMITS.maxLaunchFolderLength)}`],
  ])("is none for %s", (_name, folder) => {
    expect(launchFolder(folder, desktop)).toBeUndefined()
  })

  it("knows this machine's home folder and the app's own", () => {
    expect(launchFolder(os.homedir(), desktopFolders())).toBeUndefined()
    expect(launchFolder(path.dirname(process.execPath), desktopFolders())).toBeUndefined()
    expect(launchFolder(path.join(os.homedir(), "project"), desktopFolders())).toBe(
      path.join(os.homedir(), "project"),
    )
  })
})
