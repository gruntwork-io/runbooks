/**
 * An invisible character written literally in a file shows as nothing, or
 * reorders the line around it, so a reviewer reads other code than the
 * one that runs (Trojan Source, CVE-2021-42574). A file writes each as an
 * escape, such as `\u200b`, which anyone reading it sees. oxlint reads no
 * shell script, markdown, .mjs, .mdx, .json or .yml file, so this scans
 * every tracked text file itself.
 */
import { describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { INVISIBLE_CHARACTER } from "@runbooks/core/document/invisible"

const REPO = path.resolve(import.meta.dirname, "../..")

/**
 * The core's rule (`INVISIBLE_CHARACTER`), which a next run's scripts are
 * scanned with too: format characters and default-ignorable code points,
 * but U+FE0F, which asks for an emoji's colour form, as after ⚠, and passes.
 */
const INVISIBLE = new RegExp(INVISIBLE_CHARACTER.source, "gu")

/** Each invisible character written literally in `text`, as `line:column U+XXXX`. */
const invisibleIn = (text: string): string[] =>
  text.split("\n").flatMap((line, at) =>
    Array.from(line.matchAll(INVISIBLE), (found) => {
      const code = (found[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")
      return `${at + 1}:${found.index + 1} U+${code}`
    }),
  )

/** Whether `bytes` are a binary file's: a NUL in its first 8000 bytes, as git tells. */
const isBinary = (bytes: Buffer): boolean => bytes.subarray(0, 8000).includes(0)

/** Each text file git tracks in `root`, by its path there, with its text. A binary file is left out. */
function trackedText(root: string, env?: Record<string, string>): Array<[string, string]> {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root, ...(env && { env }) })
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed in ${root}`)
  return listed.stdout
    .toString()
    .split("\0")
    .filter((file) => file !== "" && statSync(path.join(root, file)).isFile())
    .flatMap((file): Array<[string, string]> => {
      const bytes = readFileSync(path.join(root, file))
      return isBinary(bytes) ? [] : [[file, bytes.toString("utf8")]]
    })
}

/** Each invisible character written literally in `files`, as `file:line:column U+XXXX`. */
const invisibleInFiles = (files: ReadonlyArray<[string, string]>): string[] =>
  files.flatMap(([file, text]) => invisibleIn(text).map((at) => `${file}:${at}`))

describe("invisible format characters in source", () => {
  it("are found written literally, each by its line and column", () => {
    expect(invisibleIn("a\nb\u200bc\u202ed\ufeff")).toEqual([
      "2:2 U+200B",
      "2:4 U+202E",
      "2:6 U+FEFF",
    ])
    expect(invisibleIn("\u2066x\u2069")).toEqual(["1:1 U+2066", "1:3 U+2069"])
    expect(invisibleIn("\u00ad\u2060\u206a \u{e0041}")).toEqual([
      "1:1 U+00AD",
      "1:2 U+2060",
      "1:3 U+206A",
      "1:5 U+E0041",
    ])
    // Default-ignorable, no format character: drawn as nothing all the same.
    expect(invisibleIn("\u3164=\u034f\ufe00 \u{e0100}")).toEqual([
      "1:1 U+3164",
      "1:3 U+034F",
      "1:4 U+FE00",
      "1:6 U+E0100",
    ])
  })

  it("pass written as an escape, as do the characters that are visible, and U+FE0F", () => {
    expect(invisibleIn("a\\u200bc \\u202e \\u{feff}")).toEqual([])
    expect(invisibleIn("\u200a\u2010\u2029\u2030\ufefe\uff00 \u00e9 \u2764\ufe0f")).toEqual([])
  })

  // Review of #1126 at 2adbfdfe: a U+202E in
  // .github/scripts/release/merge-mac-latest.mjs or e2e/start-gate.mjs
  // passed, as the scan read only .ts, .tsx, .mdx, .json and .yml files.
  it("are found in every tracked text file, a script's or a page's too, and not in a binary or an untracked file", () => {
    const root = mkdtempSync(path.join(tmpdir(), "runbooks-invisible-"))
    try {
      const empty = path.join(root, ".gitconfig")
      writeFileSync(empty, "")
      const env = {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_GLOBAL: empty,
        GIT_CONFIG_NOSYSTEM: "1",
      }
      const files: Record<string, string | Buffer> = {
        "release.mjs": "const a = 1 // \u202e\n",
        "fetch.sh": "#!/usr/bin/env bash\necho \u2066x\n",
        "README.md": "a\u200bb\n",
        "page.html": "<p>\u00ad</p>\n",
        "clean.css": "a { color: red }\n",
        "image.png": Buffer.from([0x89, 0x50, 0x00, 0xe2, 0x80, 0xae]),
        "loose.js": "\u202e\n",
      }
      for (const [file, text] of Object.entries(files)) writeFileSync(path.join(root, file), text)
      for (const args of [
        ["init", "-q"],
        ["add", "--", ...Object.keys(files).filter((f) => f !== "loose.js")],
      ])
        expect(Bun.spawnSync(["git", ...args], { cwd: root, env }).exitCode).toBe(0)
      expect(invisibleInFiles(trackedText(root, env)).sort()).toEqual([
        "README.md:1:2 U+200B",
        "fetch.sh:2:6 U+2066",
        "page.html:1:4 U+00AD",
        "release.mjs:1:16 U+202E",
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("are in no tracked text file: write each as an escape, such as \\u200b", () => {
    const files = trackedText(REPO)
    expect(files.length).toBeGreaterThan(2000)
    expect(invisibleInFiles(files)).toEqual([])
  })
})
