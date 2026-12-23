import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { CHECKED_TEST_SUPPORT } from "../checked-test-support.ts"

const REPO = path.resolve(import.meta.dirname, "../..")
const FAILURE = "packages/core/src/domain/git/failure.ts"
const RUNS_GIT = /\/(git|gitAuth|git-clone|git-pull-request|git-auth)\/|GitCliClient|remoteRunbook/
const MATCHING = String.raw`\.(?:includes|match|matchAll|test|startsWith|endsWith|search|replace)\(`
const READS_STDERR = new RegExp(
  String.raw`\bstderr\b[^;\n]*${MATCHING}|${MATCHING}[^;\n]*\bstderr\b`,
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

it("matches git's stderr, on the line that reads it, in no source of a git, gitAuth, git-clone, git-pull-request or git-auth folder, nor in GitCliClient or remoteRunbook, but in gitFailureOf's", () => {
  const files = sources().filter((file) => file !== FAILURE && RUNS_GIT.test(file))
  expect(files.length).toBeGreaterThan(0)
  const reading = files.flatMap((file) =>
    readFileSync(path.join(REPO, file), "utf8")
      .split("\n")
      .flatMap((line, at) =>
        READS_STDERR.test(line) ? [`${file}:${at + 1}: ${line.trim()}`] : [],
      ),
  )
  expect(reading).toEqual([])
})
