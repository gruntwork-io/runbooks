import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { trackedText, unreadTopLevel } from "./tracked-text.ts"

/** A scratch folder, with git's config emptied for the commands run in it, removed after `check`. */
function inScratch(check: (root: string, env: Record<string, string>) => void): void {
  const root = mkdtempSync(path.join(tmpdir(), "runbooks-tracked-"))
  try {
    const empty = path.join(root, ".gitconfig")
    writeFileSync(empty, "")
    check(root, {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: root,
      GIT_CONFIG_GLOBAL: empty,
      GIT_CONFIG_NOSYSTEM: "1",
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("trackedText", () => {
  it("throws where git can't list the files, as outside a repository, rather than list none", () => {
    inScratch((root, env) => {
      expect(() => trackedText(root, env)).toThrow(`git ls-files -z failed in ${root}`)
    })
  })
})

describe("unreadTopLevel", () => {
  it("names each top folder and root file holding a tracked text file that a read left out", () => {
    inScratch((root, env) => {
      const files: Record<string, string | Buffer> = {
        "a/x.ts": "export {}\n",
        "a/deep/y.ts": "export {}\n",
        "b/z.md": "# z\n",
        "c/image.png": Buffer.from([0x89, 0x50, 0x00, 0x01]),
        "README.md": "# r\n",
        "empty.txt": "",
      }
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
        writeFileSync(path.join(root, file), text)
      }
      writeFileSync(path.join(root, "untracked.md"), "# u\n")
      for (const args of [
        ["init", "-q"],
        ["add", "--", ...Object.keys(files)],
      ])
        expect(Bun.spawnSync(["git", ...args], { cwd: root, env }).exitCode).toBe(0)

      expect(unreadTopLevel(root, trackedText(root, env), env)).toEqual([])
      expect(unreadTopLevel(root, [["a/deep/y.ts", ""]], env)).toEqual([
        "README.md",
        "b",
        "empty.txt",
      ])
    })
  })
})
