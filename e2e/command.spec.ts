import path from "node:path"
import { expect, expectCleanRunbook, filesNamed, test, trust } from "./fixtures.ts"
import { readFromMain } from "./main-process.ts"
import { seenAs } from "./seenAs.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

test.describe("Command in the window", () => {
  test(
    "runs a script under the bash on PATH on Windows, not a bash.exe in the folder it runs in",
    { tag: "@packaged-only" },
    async ({ launch, userDataDir }) => {
      test.skip(process.platform !== "win32", "only Windows looks for a program in its folder")
      const hostname = path.join(process.env["SystemRoot"]!, "System32", "hostname.exe")
      const { app, page } = await launch({
        args: [runbook("windows-programs")],
        env: { PLANTED_PROGRAM: hostname.replaceAll("\\", "/") },
      })
      await expectCleanRunbook(page)
      await trust(page)
      for (const id of ["plant", "run"]) {
        const block = page.locator(`#runbook-block-${id}`)
        await block.getByRole("button", seenAs("Run")).click()
        await expect(block).toHaveAttribute("data-status", "Done")
        await expect(block).toHaveAttribute("data-outcome", "success")
      }
      await expect(
        page.locator("#runbook-block-run").getByLabel("Outputs", { exact: true }).locator("dd"),
      ).toHaveText(["bash"])

      const planted = filesNamed(userDataDir, "bash.exe")
      expect(planted).toHaveLength(1)
      const ran = await readFromMain(
        app,
        (_electron, cwd) => {
          const { spawnSync: run } = process.getBuiltinModule("node:child_process")
          const bash = (program: string) =>
            run(program, [], {
              cwd,
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
              encoding: "utf8",
            }).stdout
          const name = "NoDefaultCurrentDirectoryInExePath"
          const asItIs = bash("bash")
          const before = process.env[name]
          try {
            delete process.env[name]
            return { asItIs, unset: bash("bash"), copy: bash(`${cwd}\\bash.exe`) }
          } finally {
            if (before !== undefined) process.env[name] = before
          }
        },
        path.join(userDataDir, path.dirname(planted[0]!)),
      )
      expect(ran.copy.trim()).not.toBe("")
      expect(ran).toEqual({ asItIs: "", unset: ran.copy, copy: ran.copy })
    },
  )
})
