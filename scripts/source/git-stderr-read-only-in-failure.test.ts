import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { CHECKED_TEST_SUPPORT } from "../checked-test-support.ts"

const REPO = path.resolve(import.meta.dirname, "../..")
const FAILURE = "packages/core/src/domain/git/failure.ts"
const RUNS_GIT = /\/(git|gitAuth|git-clone|git-pull-request|git-auth)\/|GitCliClient|remoteRunbook/
const NAMES_GIT = /\bGit(?:Client|Error|CliClient)\b/
const MATCHING = String.raw`\.(?:includes|match|matchAll|test|startsWith|endsWith|search|replace)\(`
const TAKING_APART = String.raw`\.(?:split|filter|at|slice|indexOf|lastIndexOf|exec)\(`
const near = (word: string, call: string) => `${word}[^;\\n]*${call}|${call}[^;\\n]*${word}`
const READS_STDERR = new RegExp(
  `${near(String.raw`\bstderr\b`, MATCHING)}|${near(String.raw`(?<!")\bstderr\b(?!")`, TAKING_APART)}`,
)

/** Each line, with a chain of calls written over several lines on the line it starts at. */
const statements = (source: string) => {
  const joined: { at: number; text: string }[] = []
  for (const [index, line] of source.split("\n").entries()) {
    const last = joined.at(-1)
    if (last !== undefined && /^\s*[.?]/.test(line)) last.text += line.trim()
    else joined.push({ at: index + 1, text: line })
  }
  return joined
}

const reading = (file: string, source: string) =>
  statements(source).flatMap(({ at, text }) =>
    READS_STDERR.test(text) ? [`${file}:${at}: ${text.trim()}`] : [],
  )

const sources = (): string[] => {
  const listed = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "-z",
      "--",
      "packages/*.ts",
      "packages/*.tsx",
      "blocks/*.ts",
      "blocks/*.tsx",
    ],
    { cwd: REPO },
  )
  expect(listed.exitCode).toBe(0)
  return listed.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .filter(
      (file) =>
        CHECKED_TEST_SUPPORT.has(file) ||
        !/\.test\.tsx?$|\/test-utils\/|\/integration\/|\/testdata\//.test(file),
    )
}

describe("git's stderr", () => {
  it("is matched and taken apart in no source but gitFailureOf's", () => {
    const files = sources()
      .filter((file) => file !== FAILURE)
      .map((file) => ({ file, source: readFileSync(path.join(REPO, file), "utf8") }))
      .filter(({ file, source }) => RUNS_GIT.test(file) || NAMES_GIT.test(source))
    expect(files.length).toBeGreaterThan(0)
    expect(files.flatMap(({ file, source }) => reading(file, source))).toEqual([])
  })

  it("is found read on one line, with the call first, of a stream's lines, over several lines, and of a list of lines", () => {
    for (const source of [
      `const at = error.stderr.indexOf("fatal")`,
      `const found = /^fatal/.test(stderr)`,
      `if (cut.source === "stderr" && line.includes("fatal")) return`,
      `const last = error.stderr\n  .split("\\n")\n  .at(-1)`,
      `const last = stderr.filter((line) => line !== "").at(-1)`,
    ])
      expect(reading("sample.ts", source), source).toHaveLength(1)
  })

  it("is not found read where a stream is named, where lastLineOf takes it, or where it is only redacted", () => {
    for (const source of [
      `const kept = cut.source === "stderr" ? seen.slice(1) : seen`,
      `const said = lastLineOf({ stderr })`,
      `const said = redactSecrets(error.stderr.trim(), [secret])`,
    ])
      expect(reading("sample.ts", source), source).toEqual([])
  })
})
