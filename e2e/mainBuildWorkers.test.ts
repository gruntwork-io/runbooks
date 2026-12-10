import { expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { sourceOf } from "./declared.ts"

const ROOT = path.resolve(import.meta.dirname, "..")
const APP_MAIN = "packages/app-main/src"
const NAMED_BY_DIRNAME = /import\.meta\.dirname((?:,\s*(["'`])[^"'`]*\2)+)/g
const NAMED_BY_URL = /new URL\(\s*(["'`])([^"'`]+)\1\s*,\s*import\.meta\.url/g

const builtName = (relative: string): string[] => {
  const file = path.posix.normalize(relative)
  return file.endsWith(".js") && !file.startsWith("..") ? [file.slice(0, -".js".length)] : []
}

const startedIn = (source: string): string[] => [
  ...[...source.matchAll(NAMED_BY_DIRNAME)].flatMap(([, segments = ""]) =>
    builtName(
      path.posix.join(
        ...[...segments.matchAll(/(["'`])([^"'`]*)\1/g)].map(([, , text = ""]) => text),
      ),
    ),
  ),
  ...[...source.matchAll(NAMED_BY_URL)].flatMap(([, , text = ""]) => builtName(text)),
]

const startedByMain = (): string[] =>
  fs
    .readdirSync(path.join(ROOT, APP_MAIN), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .flatMap((file) => startedIn(sourceOf(`${APP_MAIN}/${file}`)))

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
    expect(path.basename(source)).toBe(`${path.basename(name)}.ts`)
    expect(fs.existsSync(source)).toBe(true)
  }
})

it("finds a worker file in each way main names it, and no other file", () => {
  for (const [text, name] of [
    ['path.join(import.meta.dirname, "x.js")', "x"],
    ["path.join(import.meta.dirname, './x.js')", "x"],
    ['path.join(import.meta.dirname, "workers", "x.js")', "workers/x"],
    ['path.join(import.meta.dirname, "workers/x.js")', "workers/x"],
    ["path.resolve(import.meta.dirname, `./workers/x.js`)", "workers/x"],
    ['new URL("./x.js", import.meta.url)', "x"],
    ["new Worker(new URL('workers/x.js', import.meta.url))", "workers/x"],
    ['fileURLToPath(new URL("./workers/x.js", import.meta.url))', "workers/x"],
  ] as const)
    expect(startedIn(text), text).toEqual([name])
  for (const text of [
    'path.join(import.meta.dirname, "../renderer")',
    'path.join(import.meta.dirname, "../preload/index.cjs")',
    'path.join(import.meta.dirname, "..", "x.js")',
    'path.join(import.meta.dirname, "x.ts")',
    'new URL("./x.ts", import.meta.url)',
    "new URL(devServerUrl)",
    'new URL("https://example.com/x.js")',
  ])
    expect(startedIn(text), text).toEqual([])
})
