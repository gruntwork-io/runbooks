import { expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { sourceOf } from "./declared.ts"

const ROOT = path.resolve(import.meta.dirname, "..")
const APP_MAIN = "packages/app-main/src"
const STARTS_A_FILE = /import\.meta\.dirname,\s*["'`](\w+)\.js["'`]/g

const startedByMain = (): string[] =>
  fs
    .readdirSync(path.join(ROOT, APP_MAIN), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .flatMap((file) =>
      [...sourceOf(`${APP_MAIN}/${file}`).matchAll(STARTS_A_FILE)].map(([, name]) => name ?? ""),
    )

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
  const started = startedByMain()
  const { index: _main, ...workers } = mainInputs()
  expect(started.length).toBeGreaterThan(0)
  expect(Object.keys(workers).toSorted()).toEqual(started.toSorted())
  for (const [name, source] of Object.entries(workers)) {
    expect(path.basename(source)).toBe(`${name}.ts`)
    expect(fs.existsSync(source)).toBe(true)
  }
})
