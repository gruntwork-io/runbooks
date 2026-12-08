import { afterAll, describe, expect, it } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { importGraph } from "../../scripts/import-graph.ts"
import { E2E_COUNTERPARTS, proofsOf } from "./e2eSpecs.ts"
import { ENTRIES, GUARDED, SWITCHES } from "./fakes.ts"
import { putToysIn, toysIn } from "./toyBlock.ts"

/**
 * The gates run as `just` runs them: `bun baseline/gate/<gate>.ts`, a
 * process of its own, read by its exit code and its lines. A gate takes the
 * tree's root from its own folder, so a case that changes the tree runs a
 * copy of the gate in a tree of its own, and this tree is only read.
 */
const ROOT = path.resolve(import.meta.dir, "../..")

/** How long a gate's run may take before it is killed. Each takes about a second. */
const RUN_WITHIN = 20_000
/** How long a test may take: its runs, in parallel, and the copy. */
const TEST_WITHIN = RUN_WITHIN + 10_000

const trees: Array<string> = []
afterAll(() => {
  for (const root of trees) rmSync(root, { recursive: true, force: true })
})

/** The folders on the way to `file` from the root: "", "a" and "a/b" for "a/b/c.ts". */
function foldersOf(file: string): ReadonlyArray<string> {
  const folders = [""]
  for (let folder = path.dirname(file); folder !== "."; folder = path.dirname(folder))
    folders.push(folder)
  return folders
}

/**
 * A tree in a folder of its own for a run of `entry`: a copy of it, of each
 * file of this tree it loads and of `also`, of the tsconfig files in each
 * folder on the way to them (Bun resolves the packages' names, such as
 * `@runbooks/cli/contract`, through them), and a link to this tree's
 * node_modules.
 */
function treeFor(entry: string, also: ReadonlyArray<string> = []): string {
  const root = mkdtempSync(path.join(tmpdir(), "baseline-gate-run-"))
  trees.push(root)
  const files = [...importGraph(ROOT, entry).files.map(({ name }) => name), ...also]
  const configs = [...new Set(files.flatMap(foldersOf))].flatMap((folder) =>
    readdirSync(path.join(ROOT, folder))
      .filter((name) => /^tsconfig.*\.json$/u.test(name))
      .map((name) => path.join(folder, name)),
  )
  for (const file of new Set([...files, ...configs])) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    copyFileSync(path.join(ROOT, file), path.join(root, file))
  }
  symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"))
  return root
}

/** Writes `files`, by path, into the tree at `root`. */
function write(root: string, files: Readonly<Record<string, string>>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
}

/** Runs the gate at `root`/`gate` from `root`, killed at RUN_WITHIN: its exit code, or the signal that killed it, and its lines. */
async function run(root: string, gate: string, ...args: ReadonlyArray<string>) {
  const ran = Bun.spawn({
    cmd: [process.execPath, path.join(root, gate), ...args],
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: RUN_WITHIN,
  })
  const [out, stderr] = await Promise.all([
    new Response(ran.stdout).text(),
    new Response(ran.stderr).text(),
  ])
  await ran.exited
  return { exit: ran.exitCode, signal: ran.signalCode, lines: out.split("\n"), stderr }
}

describe("bun baseline/gate/e2eSpecs.ts", () => {
  const GATE = "baseline/gate/e2eSpecs.ts"
  /** The specs in e2e/, which the gate reads for each credit and citation. */
  const specs = [...new Bun.Glob("e2e/*.ts").scanSync({ cwd: ROOT })]

  it(
    "exits 0 and names nothing stale on a copy of this tree",
    async () => {
      const ran = await run(treeFor(GATE, specs), GATE)
      expect(ran).toMatchObject({ exit: 0 })
      expect(ran.lines.filter((line) => line.startsWith("STALE "))).toEqual([])
    },
    TEST_WITHIN,
  )

  it(
    "exits 1 once a spec the map credits is emptied, printing a STALE line for each credit and citation of it",
    async () => {
      const proofs = proofsOf(E2E_COUNTERPARTS)
      const emptied = proofs[0]?.proof.file ?? ""
      expect(emptied).toStartWith("e2e/")
      const root = treeFor(GATE, specs)
      write(root, { [emptied]: "" })
      const ran = await run(root, GATE)
      expect(ran).toMatchObject({ exit: 1 })
      const expected = proofs
        .filter(({ proof }) => proof.file === emptied)
        .map(({ spec, proof }) => `STALE ${spec}: ${proof.file}'s "${proof.test}" `)
      const stale = ran.lines
        .filter((line) => line.startsWith("STALE "))
        .map((line) => expected.find((start) => line.startsWith(start)) ?? line)
      expect(stale.sort()).toEqual(expected.sort())
    },
    TEST_WITHIN,
  )
})

describe("bun baseline/gate/toyBlock.ts count", () => {
  const GATE = "baseline/gate/toyBlock.ts"

  /** A toy's patch that adds a file of each length at each path: one in its folder, `folder`, and `outside`. */
  const patchAdding = (outside: Readonly<Record<string, number>>, folder = "blocks/toy/"): string =>
    Object.entries({ [`${folder}block.ts`]: 5, ...outside })
      .flatMap(([file, lines]) => [
        `diff --git a/${file} b/${file}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${file}`,
        `@@ -0,0 +1,${lines} @@`,
        ...Array.from({ length: lines }, (_, at) => `+export const line${at} = ${at}`),
      ])
      .join("\n")
      .concat("\n")

  /** Runs the count in a tree whose toys are a patch of each of `toys`, by its folder's name. */
  const counted = (toys: Readonly<Record<string, Readonly<Record<string, number>>>>) => {
    const root = treeFor(GATE)
    write(
      root,
      Object.fromEntries(
        Object.entries(toys).map(([name, outside]) => [
          `baseline/gate/toys/${name}.patch`,
          patchAdding(outside, `blocks/${name}/`),
        ]),
      ),
    )
    return run(root, GATE, "count")
  }

  it(
    "exits 0 for a block that adds its line to blocks/index.ts, or that and one to blocks/views.ts",
    async () => {
      const [one, two] = await Promise.all([
        counted({ toy: { "blocks/index.ts": 1 } }),
        counted({ toy: { "blocks/index.ts": 1, "blocks/views.ts": 1 } }),
      ])
      expect([one, two]).toMatchObject([{ exit: 0 }, { exit: 0 }])
      expect(two.lines).toContain("blocks/views.ts: 1 added")
    },
    TEST_WITHIN,
  )

  it(
    "exits 1 for a block that adds three lines outside its folder, naming each file it adds to",
    async () => {
      const ran = await counted({ toy: { "blocks/index.ts": 1, "blocks/views.ts": 2 } })
      expect(ran).toMatchObject({ exit: 1 })
      expect(ran.lines.filter((line) => line.endsWith(" added"))).toEqual([
        "blocks/index.ts: 1 added",
        "blocks/views.ts: 2 added",
      ])
    },
    TEST_WITHIN,
  )

  it(
    "counts each toy's own lines, and exits 1 when one adds three though another fits",
    async () => {
      const ran = await counted({
        toy: { "blocks/index.ts": 1, "blocks/views.ts": 1 },
        "toy-wide": { "blocks/index.ts": 1, "blocks/views.ts": 1, "docs/blocks.md": 1 },
      })
      expect(ran).toMatchObject({ exit: 1 })
      expect(ran.lines.filter((line) => line.startsWith("The toy block in "))).toEqual([
        "The toy block in blocks/toy-wide/ adds 3 lines outside it; a block may add at most 2.",
        "The toy block in blocks/toy/ adds 2 lines outside it; a block may add at most 2.",
      ])
    },
    TEST_WITHIN,
  )
})

describe("bun baseline/gate/toyBlock.ts covered", () => {
  const GATE = "baseline/gate/toyBlock.ts"
  const TOYS = "baseline/gate/toys"
  /** The toys' patches, in name order, as covered reads them. */
  const PATCHES = readdirSync(path.join(ROOT, TOYS))
    .sort()
    .map((name) => `${TOYS}/${name}`)
  /** What covered reads besides its imports: the registry's files, the toys' patches, and package.json, whose version the toys' fixtures are parsed for. */
  const READ = [
    "blocks/index.ts",
    "blocks/views.ts",
    "blocks/inProcess.ts",
    ...PATCHES,
    "package.json",
  ]

  /**
   * A copy of what covered reads of this tree, each of `patches` written
   * into the toys' folder by name, or taken out of it for null.
   */
  function treeWith(patches: Readonly<Record<string, string | null>> = {}): string {
    const root = treeFor(GATE, READ)
    for (const [name, text] of Object.entries(patches))
      if (text === null) rmSync(path.join(root, TOYS, name))
      else write(root, { [`${TOYS}/${name}`]: text })
    return root
  }

  /** `root` with its toys put in, as `run` puts them in before covered. */
  function withToysIn(root: string): string {
    expect(putToysIn(root, toysIn(path.join(root, TOYS)))).toBeUndefined()
    return root
  }

  const errorsOf = (stderr: string) => stderr.split("\n").filter((line) => line !== "")

  it(
    "exits 1 for a class with no toy, naming it",
    async () => {
      const ran = await run(withToysIn(treeWith({ "toy-auth.patch": null })), GATE, "covered")
      expect({ exit: ran.exit, errors: errorsOf(ran.stderr) }).toEqual({
        exit: 1,
        errors: ["No toy is credential."],
      })
    },
    TEST_WITHIN,
  )

  it(
    "exits 1 for a toy whose block it can't read from the registry, though every class has a toy, naming it",
    async () => {
      // A sixth toy: a folder with a block.ts, and no line in blocks/index.ts.
      const bare = [
        "diff --git a/blocks/toy-bare/block.ts b/blocks/toy-bare/block.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/blocks/toy-bare/block.ts",
        "@@ -0,0 +1 @@",
        "+export {}",
        "",
      ].join("\n")
      const ran = await run(withToysIn(treeWith({ "toy-bare.patch": bare })), GATE, "covered")
      expect({ exit: ran.exit, errors: errorsOf(ran.stderr) }).toEqual({
        exit: 1,
        errors: [
          "blocks/toy-bare/: its patch adds 0 lines to blocks/index.ts that export its folder's block.ts; a toy adds 1",
        ],
      })
    },
    TEST_WITHIN,
  )

  it(
    "exits 1 for a toy whose block is of another class than its patch's name says, reading the class from the registry",
    async () => {
      const auth = readFileSync(path.join(ROOT, TOYS, "toy-auth.patch"), "utf8")
      const asTask = auth.replace('\n+  class: "credential",\n', '\n+  class: "task",\n')
      expect(asTask).not.toBe(auth)
      const ran = await run(withToysIn(treeWith({ "toy-auth.patch": asTask })), GATE, "covered")
      expect({
        exit: ran.exit,
        auth: ran.lines.filter((line) => line.startsWith("blocks/toy-auth/: ")),
        errors: errorsOf(ran.stderr),
      }).toEqual({
        exit: 1,
        auth: [
          "blocks/toy-auth/: ToyAuth, a task block that names no block, gives no outputs and is not expected blocked",
        ],
        errors: ["No toy is credential."],
      })
    },
    TEST_WITHIN,
  )

  it(
    "exits 1 when the toys are not in the tree, naming each toy's folder and how to put them in",
    async () => {
      const ran = await run(treeWith(), GATE, "covered")
      const folders = PATCHES.map((patch) => `blocks/${path.basename(patch, ".patch")}/`)
      expect({
        exit: ran.exit,
        notIn: errorsOf(ran.stderr).filter((line) =>
          line.endsWith(
            " is not in the tree. `bun baseline/gate/toyBlock.ts run` puts the toys in first.",
          ),
        ),
      }).toEqual({
        exit: 1,
        notIn: folders.map(
          (folder) =>
            `${folder} is not in the tree. \`bun baseline/gate/toyBlock.ts run\` puts the toys in first.`,
        ),
      })
    },
    TEST_WITHIN,
  )
})

describe("bun baseline/gate/toyBlock.ts run", () => {
  const GATE = "baseline/gate/toyBlock.ts"
  const REGISTRY = ["blocks/index.ts", "blocks/views.ts", "blocks/inProcess.ts"]
  const PATCHES = readdirSync(path.join(ROOT, "baseline/gate/toys")).map(
    (name) => `baseline/gate/toys/${name}`,
  )
  const FOLDERS = PATCHES.map((patch) => `blocks/${path.basename(patch, ".patch")}/`)
  /** This tree's version, which the toys' fixtures are parsed for: covered passes in a copy with it. */
  const { version } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    readonly version: string
  }

  /** A copy of what the gate reads of this tree, with a package.json of this version and `scripts`. */
  function treeRunning(scripts: Readonly<Record<string, string>>): string {
    const root = treeFor(GATE, [...REGISTRY, ...PATCHES])
    write(root, { "package.json": JSON.stringify({ private: true, version, scripts }) })
    return root
  }

  /** What the run at `root` changed of the registry's files, given them `before`, and the toys' folders it left. */
  const leftIn = (root: string, before: ReadonlyArray<string>) => ({
    changed: REGISTRY.filter(
      (file, at) => readFileSync(path.join(root, file), "utf8") !== before[at],
    ),
    left: FOLDERS.filter((folder) => existsSync(path.join(root, folder))),
  })
  const registryOf = (root: string) =>
    REGISTRY.map((file) => readFileSync(path.join(root, file), "utf8"))

  /** `stream`'s text, read until `done` holds for it or the stream ends. */
  async function readUntil(
    stream: ReadableStream<Uint8Array>,
    done: (text: string) => boolean,
  ): Promise<string> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let text = ""
    while (!done(text)) {
      const read = await reader.read()
      if (read.done) break
      text += decoder.decode(read.value, { stream: true })
    }
    reader.releaseLock()
    return text
  }

  /**
   * The gate's run at `root` once its lint step has started: the copy's own
   * `lint` script, which waits, so a signal comes while a step runs. It
   * waits past RUN_WITHIN, so a gate that left the step running is killed.
   */
  async function runningLint(root: string) {
    const gate = Bun.spawn({
      cmd: [process.execPath, path.join(root, GATE), "run", "--no-window"],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: RUN_WITHIN,
    })
    const out = await readUntil(gate.stdout, (text) => text.includes("\n== lint: "))
    expect(out).toContain("\n== lint: ")
    return gate
  }

  // GitHub's cancel sends SIGINT, then SIGTERM.
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "on %s while a step runs, takes the toys out and exits %d",
    async (signal, code) => {
      const root = treeRunning({ lint: "sleep 60" })
      const before = registryOf(root)
      const gate = await runningLint(root)
      gate.kill(signal)
      await gate.exited
      expect({ exit: gate.exitCode, signal: gate.signalCode, ...leftIn(root, before) }).toEqual({
        exit: code,
        signal: null,
        changed: [],
        left: [],
      })
    },
    TEST_WITHIN,
  )

  // A folder git can't remove files from, as a locked file is, keeps
  // ToyForm in the tree. The other toys come out.
  it(
    "on SIGINT with a toy it can't take out, says that toy is still in the tree and how to take it out by hand, and exits 3, not 130",
    async () => {
      const root = treeRunning({ lint: "sleep 60" })
      const before = registryOf(root)
      const gate = await runningLint(root)
      const form = path.join(root, "blocks/toy-form")
      chmodSync(form, 0o555)
      gate.kill("SIGINT")
      const [stderr] = await Promise.all([new Response(gate.stderr).text(), gate.exited])
      chmodSync(form, 0o755)
      const said = stderr.split("\n")
      expect({
        exit: gate.exitCode,
        stillIn: said.filter((line) => line.startsWith("Still in the tree")),
        byHand: stderr.includes("`rm -rf blocks/toy-form`"),
        takenOut: stderr.includes("the toys were taken out"),
        left: leftIn(root, before).left,
      }).toEqual({
        exit: 3,
        stillIn: [expect.stringContaining("blocks/toy-form/")],
        byHand: true,
        takenOut: false,
        left: ["blocks/toy-form/"],
      })
    },
    TEST_WITHIN,
  )
  // In the copy, the steps with the toys in fail: it has no tests, and its
  // own `lint` script fails.
  it(
    "exits 1 when a step with the toys in fails, naming the recipes that remake a toy's patch, and takes the toys out",
    async () => {
      const root = treeRunning({ lint: "exit 1" })
      const before = registryOf(root)
      const ran = await run(root, GATE, "run", "--no-window")
      expect({
        exit: ran.exit,
        covered: ran.lines.includes("PASS covered"),
        lint: ran.lines.includes("FAIL lint"),
        takenOut: ran.lines.includes("PASS taken out"),
        remake: ran.stderr.includes("`just gate-toy-block-patch <name>` remakes the patch"),
        ...leftIn(root, before),
      }).toEqual({
        exit: 1,
        covered: true,
        lint: true,
        takenOut: true,
        remake: true,
        changed: [],
        left: [],
      })
    },
    TEST_WITHIN,
  )

  // ToyAuth goes in. ToyDisplay can't, as blocks/views.ts can't be read,
  // and so can't be taken out: the tree may hold its line there.
  it(
    "exits 3 when a toy that can't go in can't be taken out either, naming it as still in, and takes out the toys it put in",
    async () => {
      const root = treeRunning({ lint: "exit 1" })
      const before = registryOf(root)
      const views = path.join(root, "blocks/views.ts")
      chmodSync(views, 0o000)
      const ran = await run(root, GATE, "run", "--no-window")
      chmodSync(views, 0o644)
      expect({
        exit: ran.exit,
        summary: ran.lines.filter((line) => /^(?:PASS|FAIL) /u.test(line)),
        stillIn: ran.stderr.split("\n").filter((line) => line.startsWith("Still in the tree")),
        ...leftIn(root, before),
      }).toEqual({
        exit: 3,
        summary: ["FAIL toys put in"],
        stillIn: [expect.stringContaining("blocks/toy-display/")],
        changed: [],
        left: [],
      })
    },
    TEST_WITHIN,
  )

  // With no credential toy, covered fails. Each step after it fails in the
  // copy too, so a run that went on would print each one's `== <step>: exit`.
  it(
    "runs covered first, and once it fails runs no other step, takes the toys out and exits 1, naming no recipe that remakes a patch",
    async () => {
      const root = treeRunning({ lint: "exit 1" })
      rmSync(path.join(root, "baseline/gate/toys/toy-auth.patch"))
      const before = registryOf(root)
      const ran = await run(root, GATE, "run", "--no-window")
      expect({
        exit: ran.exit,
        steps: ran.lines.flatMap((line) => /^== (.+): exit /u.exec(line)?.[1] ?? []),
        summary: ran.lines.filter((line) => /^(?:PASS|FAIL) /u.test(line)),
        noToy: ran.stderr.split("\n").includes("No toy is credential."),
        remake: ran.stderr.includes("gate-toy-block-patch"),
        ...leftIn(root, before),
      }).toEqual({
        exit: 1,
        steps: ["covered"],
        summary: ["FAIL covered", "PASS taken out"],
        noToy: true,
        remake: false,
        changed: [],
        left: [],
      })
    },
    TEST_WITHIN,
  )
})

describe("bun baseline/gate/toyBlock.ts put and patch", () => {
  const GATE = "baseline/gate/toyBlock.ts"
  const REGISTRY = ["blocks/index.ts", "blocks/views.ts", "blocks/inProcess.ts"]
  const PATCHES = readdirSync(path.join(ROOT, "baseline/gate/toys")).map(
    (name) => `baseline/gate/toys/${name}`,
  )
  /** git with no configuration but this test's, so no user's or machine's changes what it writes. */
  const isolated = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  const gitIn = (root: string, ...args: ReadonlyArray<string>) =>
    Bun.spawnSync(["git", "-c", "user.name=toy", "-c", "user.email=toy@example.com", ...args], {
      cwd: root,
      env: isolated,
      stdout: "pipe",
      stderr: "pipe",
    })

  /** A copy of what the gate reads of this tree, committed to a repository of its own. */
  function committedTree(): string {
    const root = treeFor(GATE, [...REGISTRY, ...PATCHES])
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      ["commit", "-q", "--no-gpg-sign", "-m", "a"],
    ])
      expect(gitIn(root, ...args).exitCode).toBe(0)
    return root
  }

  it(
    "puts a toy in, and writes its patch from the tree as changed, then takes it out",
    async () => {
      const root = committedTree()
      const PATCH = "baseline/gate/toys/toy-form.patch"
      expect(await run(root, GATE, "put", "toy-form")).toMatchObject({ exit: 0 })
      const docs = path.join(root, "blocks/toy-form/docs.mdx")
      writeFileSync(docs, `${readFileSync(docs, "utf8")}\nA line added.\n`)
      const ran = await run(root, GATE, "patch", "toy-form")
      expect(ran).toMatchObject({ exit: 0 })
      expect(readFileSync(path.join(root, PATCH), "utf8")).toContain("\n+A line added.\n")
      expect(gitIn(root, "status", "--porcelain").stdout.toString()).toBe(` M ${PATCH}\n`)
    },
    TEST_WITHIN,
  )

  it(
    "writes back a toy put in and not changed byte for byte, so a second patch changes nothing",
    async () => {
      const root = committedTree()
      expect(await run(root, GATE, "put", "toy-display")).toMatchObject({ exit: 0 })
      expect(await run(root, GATE, "patch", "toy-display")).toMatchObject({ exit: 0 })
      expect(gitIn(root, "status", "--porcelain").stdout.toString()).toBe("")
    },
    TEST_WITHIN,
  )

  it(
    "writes a toy's patch the same once the registry's files hold more lines than when it was written, so adding a block remakes no patch",
    async () => {
      const root = committedTree()
      // What a block added since leaves in each registry file: a line at its end.
      for (const file of REGISTRY) {
        const at = path.join(root, file)
        writeFileSync(at, `${readFileSync(at, "utf8")}// A line a block added since.\n`)
      }
      expect(gitIn(root, "commit", "-aq", "--no-gpg-sign", "-m", "a block").exitCode).toBe(0)
      for (const toy of ["toy-display", "toy-auth"]) {
        expect(await run(root, GATE, "put", toy)).toMatchObject({ exit: 0 })
        expect(await run(root, GATE, "patch", toy)).toMatchObject({ exit: 0 })
      }
      expect(gitIn(root, "status", "--porcelain").stdout.toString()).toBe("")
    },
    TEST_WITHIN,
  )

  it(
    "refuses to write a toy's patch while another toy's line is in the registry, naming it, and changes nothing",
    async () => {
      const root = committedTree()
      expect(await run(root, GATE, "put", "toy-form")).toMatchObject({ exit: 0 })
      expect(await run(root, GATE, "put", "toy-follow")).toMatchObject({ exit: 0 })
      const ran = await run(root, GATE, "patch", "toy-form")
      expect(ran).toMatchObject({ exit: 1 })
      expect(ran.stderr).toContain(
        'blocks/index.ts: export { toyFollow as ToyFollow } from "./toy-follow/block.ts"',
      )
      expect(
        gitIn(root, "status", "--porcelain", "--untracked-files=normal").stdout.toString(),
      ).toBe(" M blocks/index.ts\n?? blocks/toy-follow/\n?? blocks/toy-form/\n")
    },
    TEST_WITHIN,
  )
})

describe("bun baseline/gate/fakes.ts", () => {
  const GATE = "baseline/gate/fakes.ts"

  it(
    "exits 0 and names no importer past a guard on this tree",
    async () => {
      const ran = await run(ROOT, GATE)
      expect(ran).toMatchObject({ exit: 0 })
      expect(ran.lines.filter((line) => line.startsWith("UNGUARDED "))).toEqual([])
    },
    TEST_WITHIN,
  )

  /**
   * What GUARDED's proofs read that no import names: the plugins' lock, and
   * the AwsAuth fixture engine.test.ts opens. Without them a proof fails
   * in the copy, and its STALE GUARD line fails the run too.
   */
  const PROOFS_READ = ["resources/plugins.lock", "blocks/aws-auth/testdata/detect/runbook.mdx"]

  // A copy of what the gate reads of this tree, its one fault the CLI's entry
  // importing the fake provider itself: no other line fails the run.
  it(
    "exits 1 for an entry that imports the fake provider past no guard, naming the entry and the fake, with no other fault",
    async () => {
      const loaded = [
        ...ENTRIES,
        ...[...Object.values(GUARDED), ...Object.values(SWITCHES)].flatMap(({ entry, proof }) => [
          ...entry.map(({ file }) => file),
          proof.file,
        ]),
      ].flatMap((file) => importGraph(ROOT, file).files.map(({ name }) => name))
      const root = treeFor(GATE, [...loaded, ...PROOFS_READ])
      const cli = "packages/cli/src/main.ts"
      write(root, {
        [cli]: `${readFileSync(path.join(ROOT, cli), "utf8")}import "../../core/src/credential/fake.ts"\n`,
      })
      const ran = await run(root, GATE)
      expect(ran).toMatchObject({ exit: 1 })
      expect(ran.lines.filter((line) => line.startsWith("UNGUARDED "))).toEqual([
        `UNGUARDED ${cli} loads packages/core/src/credential/fake.ts through ${cli}`,
      ])
      expect(
        ran.lines.filter((line) => /^(?:STALE|NO REAL PROVIDERS|COMPUTED IMPORT) /u.test(line)),
      ).toEqual([])
    },
    TEST_WITHIN,
  )
})
