import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import * as registry from "@runbooks/blocks"
import * as fakeScripts from "@runbooks/blocks/fakes"
import { TestReport, ValidateReport } from "@runbooks/cli/contract"
import { runCliForTest } from "@runbooks/cli/test-utils/runCliForTest"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { testBash } from "@runbooks/core/test-utils/TestBash"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { installDom } from "@runbooks/ui/test-dom"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("@runbooks/app-renderer/app")
const { makeWindowCommands } = await import("@runbooks/app-renderer/windowCommands")
const { act, cleanup, render } = await import("@testing-library/react")
const { createElement } = await import("react")
afterEach(() => cleanup())

const ROOT = path.resolve(import.meta.dir, "../..")
const RUNBOOK = "/rb/runbook.mdx"
const work = mkdtempSync(path.join(tmpdir(), "problem-counts-"))
const home = path.join(work, "home")
mkdirSync(home)
afterAll(() => rmSync(work, { recursive: true, force: true }))

type Beside = Readonly<Record<string, string>>

async function inTheWindow(
  source: string,
  beside: Beside,
): Promise<{ errors: number; warnings: number }> {
  const files = testFileSystem(
    {
      [RUNBOOK]: source,
      ...Object.fromEntries(Object.entries(beside).map(([file, text]) => [`/rb/${file}`, text])),
    },
    ["/rb", ...Object.keys(beside).map((file) => path.dirname(`/rb/${file}`))],
  )
  const served = serveEngine({
    registry,
    appVersion: "0.36.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provideMerge(testSettingsStore({ agentAccess: false })),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provideMerge(makeTestGitHubClient()),
    Layer.provideMerge(makeTestGitLabClient()),
    Layer.provideMerge(Layer.succeed(ProcessSpawner, testBash(files, () => ({ exit: 0 })).spawner)),
    Layer.provide(fakeCredentialProviders(fakeScripts)),
    Layer.provide(testSessionStore({ database: memorySessionDatabase() })),
    Layer.provide(Layer.succeed(FileSystem, files)),
  )
  const bar = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const opened = yield* client.OpenSession({ path: RUNBOOK })
      expect(opened._tag).toBe("Opened")
      yield* Effect.promise(() =>
        act(async () => {
          render(
            createElement(App, {
              engine: client,
              commands: makeWindowCommands(client),
              version: "0.0.0",
            }),
          )
        }),
      )
      for (let waited = 0; waited < 8_000; waited += 20) {
        const counts = globalThis.document.querySelector('[data-testid="issues-counts"]')
        if (counts !== null) return [...counts.children].map((count) => count.textContent)
        yield* Effect.promise(() => act(() => Bun.sleep(20)))
      }
      return []
    }).pipe(Effect.scoped, Effect.orDie, Effect.provide(served)),
  )
  const counted = (noun: string) =>
    Number(bar.find((text) => text?.includes(noun))?.split(" ")[0] ?? 0)
  return { errors: counted("error"), warnings: counted("warning") }
}

type RunCli = (args: ReadonlyArray<string>, folder: string) => string | Promise<string>

const inThisProcess: RunCli = async (args, folder) =>
  (await runCliForTest(args, { registry, cwd: folder, env: { HOME: home } })).stdout

const inItsOwnProcess: RunCli = (args, folder) =>
  Bun.spawnSync([process.execPath, path.join(ROOT, "packages/cli/src/main.ts"), ...args], {
    cwd: folder,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    timeout: 20_000,
    killSignal: "SIGKILL",
  }).stdout.toString()

let made = 0
async function onTheCommandLine(source: string, beside: Beside, runCli: RunCli) {
  const folder = path.join(work, `case-${made++}`)
  mkdirSync(folder)
  writeFileSync(path.join(folder, "runbook.mdx"), source)
  for (const [file, text] of Object.entries(beside)) {
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true })
    writeFileSync(path.join(folder, file), text)
  }
  writeFileSync(
    path.join(folder, "runbook_test.yml"),
    "version: 1\ntests:\n  - name: opens\n    steps: []\n",
  )
  const [validated] = Schema.decodeUnknownSync(Schema.fromJsonString(ValidateReport))(
    await runCli(["validate", "runbook.mdx", "--output", "json"], folder),
  ).runbooks
  const tested = Schema.decodeUnknownSync(Schema.fromJsonString(TestReport))(
    await runCli(["test", "runbook.mdx", "--output", "json"], folder),
  )
  const text = (pattern: RegExp, from: string) => Number(pattern.exec(from)?.[1] ?? 0)
  const summary = await runCli(["validate", "runbook.mdx"], folder)
  return {
    validateJson: { errors: validated?.errorCount, warnings: validated?.warningCount },
    validateText: {
      errors: text(/ (\d+) errors?, \d+ warnings?\.$/m, summary),
      warnings: text(/ \d+ errors?, (\d+) warnings?\.$/m, summary),
    },
    test: {
      errors: text(/has (\d+) configuration errors?/, tested.runbooks[0]?.tests[0]?.message ?? ""),
      warnings: tested.summary.warnings,
    },
  }
}

const each = (count: number, block: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => block(index)).join("\n\n")

const TEMPLATE = `variables:
  - name: Region
    type: Enum
  - name: 7
dependencies:
  - name: cloned
    template-url: "{{ .outputs.repo.clone_path }}/shared"
    output-folder: .
  - name: web
    template-url: https://example.com/shared
    output-folder: .
  - name: absolute
    template-url: /opt/shared
    output-folder: .
`

const mixed = (
  templates: number,
): readonly [string, string, { errors: number; warnings: number }, Beside] => [
  `${templates} templates from a clone and the web, each with a wrong reference and a wrong form, and warnings`,
  [
    '<GitClone id="repo" title="Clone" />',
    '<AwsAuth id="aws" title="Sign in" />',
    '<Command id="reads" title="Reads" path="reads.sh" />',
    '<DirPicker id="picker" title="Pick" gitCloneId="repo" />',
    '<Template id="cloned" title="Cloned" path="{{ .outputs.repo.clone_path }}/template" />',
    each(templates, (i) => `<Template id="t${i}" title="T" path="t${i}" inputsId="nobody" />`),
  ].join("\n\n"),
  { errors: 2 + templates * 6, warnings: 3 },
  {
    "reads.sh": 'cd "$REPO_FILES"\n',
    ...Object.fromEntries(
      Array.from({ length: templates }, (_, i) => [`t${i}/boilerplate.yml`, TEMPLATE]),
    ),
  },
]

const CASES: ReadonlyArray<
  readonly [string, string, { errors: number; warnings: number }, Beside?, RunCli?]
> = [
  ["one error", each(1, () => '<Command id="a" command={5} />'), { errors: 1, warnings: 0 }],
  [
    "130 blocks with a wrong prop",
    each(130, (i) => `<Command id="c${i}" command={5} />`),
    { errors: 130, warnings: 0 },
  ],
  [
    "130 blocks that name a file that isn't there",
    each(130, (i) => `<Command id="c${i}" path="gone-${i}.sh" />`),
    { errors: 130, warnings: 0 },
  ],
  [
    "both kinds, 120 of each",
    `${each(120, (i) => `<Command id="a${i}" command={5} />`)}\n\n${each(120, (i) => `<Command id="b${i}" path="gone-${i}.sh" />`)}`,
    { errors: 240, warnings: 0 },
  ],
  [
    "two errors in each of 80 blocks",
    each(80, (i) => `<Command id="c${i}" command={5} title={6} />`),
    { errors: 160, warnings: 0 },
  ],
  [
    "130 unknown props on one block",
    `<Command id="c" command="true" ${Array.from({ length: 130 }, (_, i) => `x${i}="1"`).join(" ")} />`,
    { errors: 0, warnings: 130 },
  ],
  [
    "an unknown prop on each of 130 blocks",
    each(130, (i) => `<Command id="c${i}" command="true" colour="red" />`),
    { errors: 0, warnings: 130 },
  ],
  [
    "130 errors and 130 warnings",
    each(130, (i) => `<Command id="c${i}" command={5} colour="red" />`),
    { errors: 130, warnings: 130 },
  ],
  [...mixed(3), inItsOwnProcess],
  mixed(40),
  [
    "101 blocks with a wrong prop, and 101 wrong fields in the form of one more",
    `${each(101, (i) => `<Command id="c${i}" command={5} />`)}\n\n<Template id="t" path="t" autoCollapse={5} />`,
    { errors: 203, warnings: 0 },
    {
      "t/boilerplate.yml": `variables:\n${Array.from({ length: 101 }, (_, i) => `  - name: V${i}\n    type: Enum\n`).join("")}`,
    },
  ],
]

describe("a runbook's problems, counted", () => {
  it.each(CASES)(
    "%s: the window, runbooks validate and runbooks test say the same number",
    async (_, source, expected, beside = {}, runCli = inThisProcess) => {
      const { validateJson, validateText, test } = await onTheCommandLine(source, beside, runCli)
      const window = await inTheWindow(source, beside)
      expect({ window, validateJson, validateText, test }).toEqual({
        window: expected,
        validateJson: expected,
        validateText: expected,
        test: expected,
      })
    },
    30_000,
  )
})
