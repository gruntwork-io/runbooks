/** Builds the app with one fault of faults.json swapped in, plays the test queue.json names on it, and writes a line. */
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { Option, Schema } from "effect"

const ROOT = path.join(import.meta.dirname, "..")
const MAIN = path.join(ROOT, "app-out", "main")
const LIMIT_SECONDS = 120
const MOST_BYTES = 6 * 1024 ** 3
/** All that a build and a test get of the machine's variables. */
const PASSED_ON = ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM"]

const Swap = Schema.Struct({ file: Schema.String, text: Schema.String, becomes: Schema.String })
const Faults = Schema.Array(
  Schema.Struct({ number: Schema.Int, swaps: Schema.Array(Swap).check(Schema.isMinLength(1)) }),
)
const Queue = Schema.Array(
  Schema.Struct({
    number: Schema.Int,
    spec: Schema.String,
    title: Schema.String,
    /** The id of a step that the walk is played to at least. */
    until: Schema.optionalKey(Schema.String),
  }),
)
type Test = Omit<(typeof Queue.Type)[number], "number">
const Told = Schema.Struct({ status: Schema.String, errors: Schema.Array(Schema.String) })
const RecordLine = Schema.Struct({
  step: Schema.optionalKey(Schema.String),
  wrong: Schema.optionalKey(Schema.Array(Schema.String)),
})
const Said = Schema.Struct({
  passed: Schema.Boolean,
  wrong: Schema.Array(Schema.Struct({ step: Schema.String, parts: Schema.Array(Schema.String) })),
  errors: Schema.Array(Schema.String),
})
const Line = Schema.Struct({
  /** 0 for a test played with no fault. */
  number: Schema.Int,
  title: Schema.String,
  seconds: Schema.Number,
  /** Why there is no result, and null where there is one. */
  why: Schema.NullOr(Schema.String),
  said: Schema.NullOr(Said),
})

class NoResult extends Error {
  readonly said: typeof Said.Type | null
  constructor(why: string, said: typeof Said.Type | null = null) {
    super(why)
    this.said = said
  }
}

const read = <A>(name: string, schema: Schema.Codec<A, unknown>): A =>
  Schema.decodeUnknownSync(schema)(
    JSON.parse(fs.readFileSync(path.join(import.meta.dirname, name), "utf8")),
  )
const linesOf = <A>(file: string, schema: Schema.Codec<A, unknown>): ReadonlyArray<A> =>
  textLinesOf(file).map((line) => Schema.decodeUnknownSync(schema)(JSON.parse(line)))
const textLinesOf = (file: string): ReadonlyArray<string> =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []

function settings() {
  const { PART, PARTS, RESULTS } = process.env
  const [part, parts] = [Number(PART), Number(PARTS)]
  if (!RESULTS || !(Number.isInteger(part) && part >= 1 && part <= parts))
    throw new Error(
      "Set RESULTS to a folder, PARTS to how many parts there are, PART to one of them.",
    )
  const queue = read("queue.json", Queue)
  if (new Set(queue.map(({ number }) => number)).size !== queue.length)
    throw new Error("queue.json has a number twice.")
  const mine = queue.filter((_, at) => at % parts === part - 1)
  if (mine.length === 0) throw new Error(`Part ${part} of ${parts} has no fault.`)
  const clean = [...new Map(mine.map(({ spec, title }) => [`${spec} ${title}`, { spec, title }]))]
  const results = path.resolve(RESULTS)
  return { part, parts, mine, clean, results, lines: path.join(results, "lines.jsonl") }
}

function swapped(number: number) {
  const fault = read("faults.json", Faults).find((one) => one.number === number)
  if (fault === undefined) throw new NoResult(`faults.json has no number ${number}`)
  const files = new Map<string, { readonly file: string; readonly contents: string }>()
  for (const { file, text, becomes } of fault.swaps) {
    const at = path.join(ROOT, file)
    if (!fs.existsSync(at)) throw new NoResult(`there is no ${file}`)
    const parts = (files.get(at)?.contents ?? fs.readFileSync(at, "utf8")).split(text)
    if (text === "" || parts.length !== 2)
      throw new NoResult(`a text to swap stands ${parts.length - 1} times in ${file}, not once`)
    files.set(at, { file, contents: parts.join(becomes) })
  }
  return files
}

/** What still runs of `mine`, and all that those started: a program whose parent has ended stays in it. */
function running(mine: Set<number>) {
  const columns = ["pid=", "ppid=", "rss=", "args="].flatMap((column) => ["-o", column])
  const ps = spawnSync("ps", ["-A", "-ww", ...columns], { encoding: "utf8", maxBuffer: 2 ** 26 })
  const rows = ps.stdout.split("\n").flatMap((line) => {
    const found = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line)
    if (found === null) return []
    const [, pid, parent, kilobytes, command = ""] = found
    return [{ pid: Number(pid), parent: Number(parent), bytes: Number(kilobytes) * 1024, command }]
  })
  if (rows.length === 0) throw new Error(`ps gave no table: ${ps.stderr}`)
  const found = new Set(rows.filter(({ pid, command }) => mine.has(pid) || command.includes(MAIN)))
  for (const { pid } of found) for (const row of rows) if (row.parent === pid) found.add(row)
  mine.clear()
  for (const { pid } of found) mine.add(pid)
  return [...found]
}

async function stop(mine: Set<number>) {
  for (let round = 0; round < 25; round++) {
    const left = running(mine)
    if (left.length === 0) return
    for (const { pid } of left)
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // It ended meanwhile, or the next round tries again.
      }
    await sleep(200)
  }
  throw new NoResult("a program that it started could not be stopped")
}

async function run(
  args: ReadonlyArray<string>,
  log: string,
  ends: number,
  more: Readonly<Record<string, string>>,
) {
  const passed = PASSED_ON.flatMap((name) => {
    const value = process.env[name]
    return value === undefined ? [] : [[name, value]]
  })
  const to = fs.openSync(log, "a")
  const env = { ...Object.fromEntries(passed), ...more }
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", to, to] })
  fs.closeSync(to)
  const ended = once(child, "exit")
  const mine = new Set(child.pid === undefined ? [] : [child.pid])
  try {
    while (child.exitCode === null && child.signalCode === null) {
      await Promise.race([ended, sleep(500)])
      const bytes = running(mine).reduce((sum, row) => sum + row.bytes, 0)
      if (bytes > MOST_BYTES) throw new NoResult("stopped over 6 GB of memory")
      if (Date.now() > ends) throw new NoResult(`stopped after ${LIMIT_SECONDS} seconds`)
    }
  } finally {
    await stop(mine)
  }
  return child.exitCode
}

const inside = (folder: string) => ({
  swaps: path.join(folder, "swaps.json"),
  served: path.join(folder, "served.log"),
  told: path.join(folder, "told.jsonl"),
  started: path.join(folder, "started.log"),
  crashed: path.join(folder, "crashed.log"),
  left: path.join(folder, "left"),
})

async function build(folder: string, files: ReturnType<typeof swapped>, ends: number) {
  const { swaps, served } = inside(folder)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(swaps, JSON.stringify([...files]))
  const vite = "node_modules/electron-vite/bin/electron-vite.js"
  const args = [vite, "build", "-c", ".faults/electron.vite.config.ts"]
  if (
    (await run(args, path.join(folder, "build.log"), ends, { SWAPS: swaps, SERVED: served })) !== 0
  )
    throw new NoResult("the build failed")
  const loaded = new Set(textLinesOf(served))
  for (const { file } of files.values())
    if (!loaded.has(file)) throw new NoResult(`the build never loaded ${file}`)
}

/** Has the build in app-out tell that it started, and end at an uncaught error, where Electron would show a box and wait. */
function watchMain({ started, crashed }: ReturnType<typeof inside>) {
  fs.writeFileSync(
    path.join(MAIN, "started.js"),
    `import { appendFileSync } from "node:fs"
appendFileSync(${JSON.stringify(started)}, "started\\n")
process.on("uncaughtException", (error) => {
  appendFileSync(${JSON.stringify(crashed)}, String(error?.stack ?? error).split("\\n").slice(0, 4).join(" | ") + "\\n")
  process.exit(1)
})
`,
  )
  const index = path.join(MAIN, "index.js")
  const first = 'import "./started.js"\n'
  const code = fs.readFileSync(index, "utf8")
  if (!code.startsWith(first)) fs.writeFileSync(index, first + code)
}

async function play(folder: string, { spec, title, until }: Test, ends: number) {
  const { told, started, crashed, left } = inside(folder)
  fs.mkdirSync(folder, { recursive: true })
  watchMain(inside(folder))
  const playwright = "node_modules/@playwright/test/cli.js"
  // Playwright matches a title with the test's own tags behind it.
  const pattern = `${title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?: @\\S+)*$`
  const args = [playwright, "test", "--config", ".faults/playwright.config.ts", spec, "-g", pattern]
  await run([...args, "--workers=1", "--output", left], path.join(folder, "play.log"), ends, {
    TOLD: told,
    UNTIL: until ?? "",
  })
  const tests = linesOf(told, Told)
  if (tests.some(({ status }) => status === "outside"))
    throw new NoResult("Playwright found no such test, or failed outside it")
  const [test] = tests
  if (test === undefined || tests.length > 1 || test.status === "skipped")
    throw new NoResult(`Playwright played ${tests.length} tests of that title, not one to its end`)
  if (textLinesOf(started).length === 0) throw new NoResult("the app never started")
  const records = fs.globSync("**/record.jsonl", { cwd: left })
  const steps = records.flatMap((file) => linesOf(path.join(left, file), RecordLine))
  const said = {
    passed: test.status === "passed",
    wrong: steps.flatMap(({ step, wrong = [] }) =>
      step === undefined || wrong.length === 0 ? [] : [{ step, parts: wrong }],
    ),
    errors: [...textLinesOf(crashed).map((crash) => `main crashed: ${crash}`), ...test.errors],
  }
  if (test.status === "timedOut") throw new NoResult("the test ran past its own time limit", said)
  if (until !== undefined && !steps.some(({ step }) => step === until))
    throw new NoResult("the walk never came to the step that queue.json names", said)
  return said
}

async function playAll() {
  const { mine, clean, results, lines } = settings()
  if (fs.existsSync(lines)) throw new Error(`${lines} is there already: set another RESULTS.`)
  fs.mkdirSync(results, { recursive: true })
  const attempt = async (
    number: number,
    title: string,
    folder: string,
    does: (ends: number) => Promise<typeof Said.Type | null>,
  ) => {
    const began = Date.now()
    const got = await does(began + LIMIT_SECONDS * 1000).then(
      (said) => ({ why: null, said }),
      (error: unknown) => {
        if (error instanceof NoResult) return { why: error.message, said: error.said }
        fs.mkdirSync(folder, { recursive: true })
        fs.writeFileSync(
          path.join(folder, "tool.log"),
          error instanceof Error ? `${error.stack}\n` : String(error),
        )
        return { why: "the tool itself failed", said: null }
      },
    )
    return { number, title, seconds: Math.round((Date.now() - began) / 100) / 10, ...got }
  }
  const write = (line: typeof Line.Type) => fs.appendFileSync(lines, `${JSON.stringify(line)}\n`)

  const red = new Set<string>()
  const cleanFolder = path.join(results, "clean")
  const built = await attempt(0, "", cleanFolder, (ends) =>
    build(cleanFolder, new Map(), ends).then(() => null),
  )
  for (const [at, [key, test]] of clean.entries()) {
    const folder = path.join(cleanFolder, String(at + 1))
    const line = await attempt(0, test.title, folder, async (ends) => {
      if (built.why !== null) throw new NoResult(built.why)
      const said = await play(folder, test, ends)
      if (!said.passed) throw new NoResult("it is red with no fault", said)
      return said
    })
    if (line.why !== null) red.add(key)
    write(line)
  }
  for (const { number, ...test } of mine) {
    const folder = path.join(results, String(number))
    write(
      await attempt(number, test.title, folder, async (ends) => {
        if (red.has(`${test.spec} ${test.title}`))
          throw new NoResult("its test has no result with no fault, so it was not played")
        await build(folder, swapped(number), ends)
        return play(folder, test, ends)
      }),
    )
  }
}

function whyNone(one: {
  readonly title: string
  readonly due: number
  readonly got: ReadonlyArray<typeof Line.Type>
}): string | null {
  const { title, due, got } = one
  if (got.length === 0) return "the tool wrote no line"
  if (got.length !== due) return `the tool wrote ${got.length} lines, not ${due}`
  if (got.some((line) => line.title !== title)) return "its line is of another test"
  if (got.some(({ why, said }) => why === null && said === null))
    return "its line has neither a reason nor a result"
  return got.find(({ why }) => why !== null)?.why ?? null
}

/** Tells which faults have a result, and why the others have none. */
function tellAll(): boolean {
  const { part, parts, mine, clean, lines } = settings()
  // A line that can't be read counts as none.
  const readLine = Schema.decodeUnknownOption(Schema.fromJsonString(Line))
  const written = textLinesOf(lines).flatMap((line) => Option.toArray(readLine(line)))
  const told = [
    ...clean.map(([, { title }]) => ({
      name: `none, ${title}`,
      title,
      due: clean.filter(([, test]) => test.title === title).length,
      got: written.filter((line) => line.number === 0 && line.title === title),
    })),
    ...mine.map(({ number, title }) => ({
      name: String(number),
      title,
      due: 1,
      got: written.filter((line) => line.number === number),
    })),
  ].map(({ name, ...one }) => ({ name, why: whyNone(one) }))
  console.log(`### Part ${part} of ${parts}\n\n| Fault | |\n|---|---|`)
  for (const { name, why } of told)
    console.log(`| ${name} | ${why === null ? "has a result" : `**no result:** ${why}`} |`)
  return told.every(({ why }) => why === null)
}

const [does] = process.argv.slice(2)
if (does === "play") await playAll()
else if (does === "tell") process.exitCode = tellAll() ? 0 : 1
else throw new Error("usage: node .faults/faults.ts play|tell")
