import { expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { sourceOf } from "./declared.ts"

const ROOT = path.resolve(import.meta.dirname, "..")

const mainInputs = (): Record<string, string> => {
  const ran = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import(${JSON.stringify(path.join(ROOT, "electron.vite.app.config.ts"))}).then((m) => console.log(JSON.stringify(m.default.main.build.rolldownOptions.input)))`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
  return JSON.parse(ran.stdout.toString()) as Record<string, string>
}

it("each worker file main starts is an input of the main build, built from the source of its name", () => {
  const started = [
    ...sourceOf("packages/app-main/src/main.ts").matchAll(
      /import\.meta\.dirname, "(\w+Worker)\.js"\)/g,
    ),
  ].map(([, name]) => name ?? "")
  const { index: _main, ...workers } = mainInputs()
  expect(started.length).toBeGreaterThan(0)
  expect(Object.keys(workers).toSorted()).toEqual(started.toSorted())
  for (const [name, source] of Object.entries(workers)) {
    expect(path.basename(source)).toBe(`${name}.ts`)
    expect(fs.existsSync(source)).toBe(true)
  }
})
