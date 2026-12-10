import { expect, it } from "bun:test"
import path from "node:path"

const REPO = path.resolve(import.meta.dirname, "../..")

const OLD_TREE = ["cli", "electron", "src", "test", "web"]

it("tracks no file in the released app's folders: electron, src, cli, web and test", () => {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", ...OLD_TREE], { cwd: REPO })
  expect(listed.exitCode).toBe(0)
  expect(listed.stdout.toString().split("\0").filter(Boolean)).toEqual([])
})
