import { describe, expect, it } from "bun:test"
import { win32 } from "node:path"
import { wslBash } from "./wslBash.ts"

const GIT = "C:\\Program Files\\Git\\usr\\bin"
const SYSTEM32 = "C:\\Windows\\System32"
const APPS = "C:\\Users\\ada\\AppData\\Local\\Microsoft\\WindowsApps"

const files = new Set(
  [GIT, SYSTEM32, "C:\\Windows\\Sysnative", "C:\\Windows\\SysWOW64", APPS, "D:\\Win\\System32"].map(
    (folder) => `${folder}\\bash.exe`.toLowerCase(),
  ),
)
const isThere = (file: string) => files.has(win32.normalize(file).toLowerCase())
const LOCAL = { LocalAppData: "C:\\Users\\ada\\AppData\\Local" }

describe("wslBash", () => {
  it.each<[string, Record<string, string>, string | undefined]>([
    ["System32", { PATH: '"c:/windows/SYSTEM32"' }, "c:\\windows\\SYSTEM32\\bash.exe"],
    ["Sysnative", { PATH: '"C:/WINDOWS/sysnative"' }, "C:\\WINDOWS\\sysnative\\bash.exe"],
    ["SysWOW64", { PATH: '"c:/Windows/syswow64"' }, "c:\\Windows\\syswow64\\bash.exe"],
    [
      "the alias in WindowsApps",
      { ...LOCAL, PATH: `"${APPS.toUpperCase().replaceAll("\\", "/")}"` },
      `${APPS.toUpperCase()}\\bash.exe`,
    ],
    [
      "under the SystemRoot of the environment",
      { systemroot: "D:\\Win\\", PATH: "D:\\Win\\System32" },
      "D:\\Win\\System32\\bash.exe",
    ],
    ["Git's first and WSL's after", { PATH: `${GIT};${SYSTEM32}` }, undefined],
    ["WSL's first and Git's after", { PATH: `${SYSTEM32};${GIT}` }, `${SYSTEM32}\\bash.exe`],
    [
      "a folder with no bash, and a relative one, before WSL's",
      { PATH: `.;C:\\tools;${SYSTEM32}` },
      `${SYSTEM32}\\bash.exe`,
    ],
    ["no bash", { PATH: "C:\\tools" }, undefined],
    ["no PATH", {}, undefined],
    ["both Path and PATH, PATH taken", { Path: SYSTEM32, PATH: GIT }, undefined],
    ["both Path and PATH, PATH WSL's", { Path: GIT, PATH: SYSTEM32 }, `${SYSTEM32}\\bash.exe`],
  ])("%s", (_name, env, expected) => {
    expect(wslBash(env, isThere)).toBe(expected)
  })
})
