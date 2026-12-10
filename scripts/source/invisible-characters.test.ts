import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { invisibleCharactersIn } from "@runbooks/core/document/invisible"
import { trackedText, unreadText } from "./tracked-text.ts"

const REPO = path.resolve(import.meta.dirname, "../..")

const invisibleIn = (text: string): string[] =>
  Array.from(invisibleCharactersIn(text), ({ line, column, codePoint }) => {
    const code = codePoint.toString(16).toUpperCase().padStart(4, "0")
    return `${line}:${column} U+${code}`
  })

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
    expect(invisibleIn("a\u2028b\u2029c\u2800")).toEqual(["1:2 U+2028", "1:4 U+2029", "1:6 U+2800"])
    expect(invisibleIn("\u3164=\u034f\ufe00 \u{e0100}")).toEqual([
      "1:1 U+3164",
      "1:3 U+034F",
      "1:4 U+FE00",
      "1:6 U+E0100",
    ])
  })

  it("pass written as an escape, as do the characters that are visible, and U+FE0F", () => {
    expect(invisibleIn("a\\u200bc \\u202e \\u{feff}")).toEqual([])
    expect(invisibleIn("\u200a\u2010\u2030\ufefe\uff00 \u00e9 \u2764\ufe0f")).toEqual([])
  })

  it("pass U+200D and tag characters where they are in a recommended emoji sequence, as in a family or a flag, and find them anywhere else", () => {
    const flag = String.fromCodePoint(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)
    const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
    const england = String.fromCodePoint(
      0x1f3f4,
      0xe0067,
      0xe0062,
      0xe0065,
      0xe006e,
      0xe0067,
      0xe007f,
    )
    const joiner = String.fromCodePoint(0x200d)
    const smile = String.fromCodePoint(0x1f600)
    expect(invisibleIn(`a ${flag} b\n${family} ${england}`)).toEqual([])
    expect(invisibleIn(`a${joiner}b\n${family}${joiner}`)).toEqual(["1:2 U+200D", "2:9 U+200D"])
    expect(invisibleIn(`${smile}${joiner}${smile}`)).toEqual(["1:3 U+200D"])
    expect(
      invisibleIn(england.replace(String.fromCodePoint(0xe0065), String.fromCodePoint(0xe0061))),
    ).toEqual([
      "1:3 U+E0067",
      "1:5 U+E0062",
      "1:7 U+E0061",
      "1:9 U+E006E",
      "1:11 U+E0067",
      "1:13 U+E007F",
    ])
  })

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
    expect(unreadText(REPO, files)).toEqual([])
    expect(invisibleInFiles(files)).toEqual([])
  })
})
