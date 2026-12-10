import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const REPO = path.resolve(import.meta.dirname, "../..")
const TURNS_VERIFICATION_OFF = new RegExp(
  [
    "rejectUnauthorized",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "GIT_SSL_NO_VERIFY",
    "ssl" + "Verify",
    "--insec" + "ure",
    "InsecureSkip" + "Verify",
  ].join("|"),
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
    .filter((file) => !/\.test\.tsx?$|\/test-utils\/|\/integration\/|\/testdata\//.test(file))
}

it("turns certificate checks off in no source of the packages or the blocks", () => {
  const files = sources()
  expect(files.length).toBeGreaterThan(0)
  const turning = files.flatMap((file) =>
    readFileSync(path.join(REPO, file), "utf8")
      .split("\n")
      .flatMap((line, at) =>
        TURNS_VERIFICATION_OFF.test(line) ? [`${file}:${at + 1}: ${line.trim()}`] : [],
      ),
  )
  expect(turning).toEqual([])
})
