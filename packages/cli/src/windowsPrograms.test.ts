import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, cpSync, existsSync } from "node:fs"
import path from "node:path"
import { tempFolder } from "./test-utils/runCliForTest.ts"

setDefaultTimeout(60_000)

const NAME = "NoDefaultCurrentDirectoryInExePath"
const CLI = path.resolve(import.meta.dirname, "../../../resources/bin/runbooks-test.exe")
const FIXTURE = path.resolve(import.meta.dirname, "../../../e2e/runbooks/windows-programs")
const hostname = () => path.join(process.env["SystemRoot"]!, "System32", "hostname.exe")

describe.skipIf(process.platform !== "win32")(
  "a bash.exe in the folder a program starts in",
  () => {
    let folder: ReturnType<typeof tempFolder>

    beforeEach(() => {
      folder = tempFolder()
    })

    afterEach(() => {
      folder.remove()
    })

    it("runs in place of the bash on PATH only while NoDefaultCurrentDirectoryInExePath is unset", () => {
      copyFileSync(hostname(), path.join(folder.path, "bash.exe"))
      const bash = (program = "bash") => {
        const ran = spawnSync(program, [], {
          cwd: folder.path,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          encoding: "utf8",
        })
        return { status: ran.status, stdout: ran.stdout }
      }
      const computer = bash(hostname())
      expect(computer.stdout.trim()).not.toBe("")
      const before = process.env[NAME]
      try {
        delete process.env[NAME]
        expect(bash()).toEqual(computer)
        process.env[NAME] = "1"
        expect(bash()).toEqual({ status: 0, stdout: "" })
      } finally {
        if (before === undefined) delete process.env[NAME]
        else process.env[NAME] = before
      }
    })

    it("does not run a script under it through the compiled runbooks test", () => {
      if (!existsSync(CLI))
        throw new Error(`No compiled CLI at ${CLI}: run \`just compile-test-cli\`.`)
      cpSync(FIXTURE, folder.path, { recursive: true })
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => name.toLowerCase() !== NAME.toLowerCase()),
      )
      const ran = spawnSync(CLI, ["test", folder.path], {
        env: { ...env, PLANTED_PROGRAM: hostname().replaceAll("\\", "/") },
        encoding: "utf8",
        timeout: 50_000,
      })
      expect(ran.stdout).toContain("✓ planted")
      expect(ran.status).toBe(0)
    })
  },
)
