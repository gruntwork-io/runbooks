import { expect, it } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { CHECKED_TEST_SUPPORT } from "./checked-test-support.ts"

const REPO = path.resolve(import.meta.dirname, "..")

it("names only files that are there, each under a test-utils folder", () => {
  const wrong = [...CHECKED_TEST_SUPPORT].filter(
    (file) => !file.includes("/test-utils/") || !existsSync(path.join(REPO, file)),
  )
  expect(wrong).toEqual([])
})
