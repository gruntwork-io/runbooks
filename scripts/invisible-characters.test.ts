/**
 * A format character written literally in source shows as nothing, or
 * reorders the line around it, so a reviewer reads other code than the
 * one that runs (Trojan Source, CVE-2021-42574). Source writes each as an
 * escape, such as `\u200b`, which anyone reading it sees. oxlint reads no
 * .mdx, .json or .yml file, so this scans the tracked files itself.
 */
import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const REPO = path.resolve(import.meta.dirname, "..")

/** The tracked files this holds to it, by their extension. */
const SOURCE = ["*.ts", "*.tsx", "*.mdx", "*.json", "*.yml", "*.yaml"]

/**
 * Zero-width characters and direction marks (U+200B-U+200F), bidi
 * embeddings and overrides (U+202A-U+202E), bidi isolates (U+2066-U+2069)
 * and the byte order mark (U+FEFF).
 */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu

/** Each invisible character written literally in `text`, as `line:column U+XXXX`. */
const invisibleIn = (text: string): string[] =>
  text.split("\n").flatMap((line, at) =>
    Array.from(line.matchAll(INVISIBLE), (found) => {
      const code = found[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")
      return `${at + 1}:${found.index + 1} U+${code}`
    }),
  )

describe("invisible format characters in source", () => {
  it("are found written literally, each by its line and column", () => {
    expect(invisibleIn("a\nb\u200bc\u202ed\ufeff")).toEqual([
      "2:2 U+200B",
      "2:4 U+202E",
      "2:6 U+FEFF",
    ])
    expect(invisibleIn("\u2066x\u2069")).toEqual(["1:1 U+2066", "1:3 U+2069"])
  })

  it("pass written as an escape, as do the characters around their ranges", () => {
    expect(invisibleIn("a\\u200bc \\u202e \\u{feff}")).toEqual([])
    expect(invisibleIn("\u200a\u2010\u2029\u2030\u2065\u206a\ufefe\uff00 \u00e9")).toEqual([])
  })

  it("are in no tracked .ts, .tsx, .mdx, .json or .yml file: write each as an escape, such as \\u200b", () => {
    const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", ...SOURCE], { cwd: REPO })
    expect(listed.exitCode).toBe(0)
    const files = listed.stdout.toString().split("\0").filter(Boolean)
    expect(files.length).toBeGreaterThan(1000)
    const found = files.flatMap((file) =>
      invisibleIn(readFileSync(path.join(REPO, file), "utf8")).map((at) => `${file}:${at}`),
    )
    expect(found).toEqual([])
  })
})
