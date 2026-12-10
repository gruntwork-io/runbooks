import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import { FileSystem } from "../services/FileSystem.ts"
import { recordFileSystem, type ServiceCall } from "../test-utils/ServiceCalls.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { type MemorySettingsFile, memorySettingsFile } from "../test-utils/TestSettingsFile.ts"
import { LEGACY_FILES, MAX_LEGACY_FILE_BYTES } from "./legacySettings.ts"
import type { SettingsChange, SettingsView } from "./protocol.ts"
import { DEFAULT_SETTINGS, SettingsStore } from "./settings.ts"

const LEGACY = "/legacy"
const at = (name: string) => `${LEGACY}/${name}`

const FILES_0_35 = {
  [at(LEGACY_FILES.customCa)]: JSON.stringify({ path: "/Users/me/corp-ca.pem" }),
  [at(LEGACY_FILES.theme)]: JSON.stringify({ theme: "dark" }),
  [at(LEGACY_FILES.agentAccess)]: JSON.stringify({ enabled: true, confirmRuns: true }),
  [at("vcs-auth.json")]: JSON.stringify(
    {
      recentGitLabHosts: ["gitlab.corp.example", "gitlab.com"],
      lastSelectedGitLabHost: "gitlab.corp.example",
      recentGitHubHosts: [],
    },
    null,
    2,
  ),
}

const KEPT: SettingsChange = {
  caBundleFile: "/Users/me/corp-ca.pem",
  theme: "dark",
  agentAccess: true,
}

const start = (
  file: MemorySettingsFile,
  legacy: Readonly<Record<string, string>>,
  calls: ServiceCall[] = [],
): Promise<SettingsView> =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* SettingsStore).get
    }).pipe(
      Effect.provide(SettingsStore.importing(LEGACY)),
      Effect.provide(file.layer),
      Effect.provide(
        Layer.succeed(FileSystem, recordFileSystem(testFileSystem({ ...legacy }), calls)),
      ),
    ),
  )

const savedIn = (file: MemorySettingsFile): unknown => JSON.parse(file.text() ?? "null")

describe("the first start", () => {
  it("keeps 0.35's settings, saves them, and reads 0.35's files once only", async () => {
    const file = memorySettingsFile()
    const first = await start(file, FILES_0_35)
    expect(first.settings).toEqual({ ...DEFAULT_SETTINGS, ...KEPT })
    expect(first.problems).toEqual([])
    expect(savedIn(file)).toEqual({ version: 1, settings: KEPT })

    const calls: ServiceCall[] = []
    const again = await start(file, { [at(LEGACY_FILES.theme)]: '{"theme":"light"}' }, calls)
    expect(again.settings).toEqual({ ...DEFAULT_SETTINGS, ...KEPT })
    expect(calls).toEqual([])
    expect(file.replaced).toHaveLength(1)
  })

  it("reads 0.35's custom-ca.json, theme.json and agent-access.json through the FileSystem, at most so many bytes, never vcs-auth.json, and writes none", async () => {
    const calls: ServiceCall[] = []
    await start(memorySettingsFile(), FILES_0_35, calls)
    expect(calls).toEqual(
      ["custom-ca.json", "theme.json", "agent-access.json"].map((name) => ({
        service: "FileSystem",
        method: "readFileUpTo",
        args: [at(name), MAX_LEGACY_FILE_BYTES],
      })),
    )
    expect(calls.flatMap((call) => call.args)).not.toContain(at("vcs-auth.json"))
  })

  it("keeps the same settings each time it runs, until one is saved", async () => {
    const file = memorySettingsFile(undefined, { replace: true })
    const first = await start(file, FILES_0_35)
    const second = await start(file, FILES_0_35)
    expect(first.settings).toEqual({ ...DEFAULT_SETTINGS, ...KEPT })
    expect(second).toEqual(first)
    expect(file.text()).toBeUndefined()
  })

  it("writes no settings file when 0.35's files hold nothing but defaults, or are not there", async () => {
    for (const legacy of [
      {},
      {
        [at(LEGACY_FILES.theme)]: '{"theme":"system"}',
        [at(LEGACY_FILES.agentAccess)]: '{"enabled":false,"confirmRuns":true}',
      },
    ]) {
      const file = memorySettingsFile()
      expect((await start(file, legacy)).settings).toEqual(DEFAULT_SETTINGS)
      expect(file.replaced).toEqual([])
    }
  })

  it("reads 0.35's agent-access.json: agent access is off unless on, runs confirmed unless not", async () => {
    const cases: ReadonlyArray<readonly [string, [boolean, boolean]]> = [
      ['{"enabled":"yes","confirmRuns":false}', [false, false]],
      ['{"enabled":true}', [true, true]],
      ['{"enabled":true,"confirmRuns":"no"}', [true, true]],
      ["{}", [false, true]],
    ]
    for (const [text, expected] of cases) {
      const { settings } = await start(memorySettingsFile(), {
        [at(LEGACY_FILES.agentAccess)]: text,
      })
      expect({ text, got: [settings.agentAccess, settings.confirmAgentRuns] }).toEqual({
        text,
        got: expected,
      })
    }
  })

  it("keeps only the values this version takes", async () => {
    const file = memorySettingsFile()
    const { settings } = await start(file, {
      [at(LEGACY_FILES.customCa)]: '{"path":"corp-ca.pem"}',
      [at(LEGACY_FILES.theme)]: '{"theme":"purple"}',
    })
    expect(settings).toEqual(DEFAULT_SETTINGS)
  })

  it("gives nothing for a file that is too large, not JSON, or not an object, and keeps the rest", async () => {
    const { settings } = await start(memorySettingsFile(), {
      ...FILES_0_35,
      [at(LEGACY_FILES.theme)]: `{"theme":"light"}${" ".repeat(MAX_LEGACY_FILE_BYTES)}`,
      [at(LEGACY_FILES.agentAccess)]: '{"enabled":true',
    })
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, caBundleFile: "/Users/me/corp-ca.pem" })

    const notAnObject = await start(memorySettingsFile(), {
      ...FILES_0_35,
      [at(LEGACY_FILES.customCa)]: "null",
    })
    expect(notAnObject.settings).toEqual({ ...DEFAULT_SETTINGS, theme: "dark", agentAccess: true })
  })

  it("does not import 0.35's settings again once the settings file is gone: a person who deletes it gets the defaults", async () => {
    const file = memorySettingsFile()
    expect((await start(file, FILES_0_35)).settings).toEqual({ ...DEFAULT_SETTINGS, ...KEPT })
    file.remove()
    const calls: ServiceCall[] = []
    expect((await start(file, FILES_0_35, calls)).settings).toEqual(DEFAULT_SETTINGS)
    expect(calls).toEqual([])
    expect(file.replaced).toHaveLength(1)
  })

  it("imports nothing when it cannot tell whether it imported before, and keeps an import it cannot mark", async () => {
    const calls: ServiceCall[] = []
    const unknown = memorySettingsFile(undefined, { imported: true })
    expect((await start(unknown, FILES_0_35, calls)).settings).toEqual(DEFAULT_SETTINGS)
    expect(calls).toEqual([])
    expect(unknown.replaced).toEqual([])

    const unmarked = memorySettingsFile(undefined, { markImported: true })
    expect((await start(unmarked, FILES_0_35)).settings).toEqual({ ...DEFAULT_SETTINGS, ...KEPT })
    expect(savedIn(unmarked)).toEqual({ version: 1, settings: KEPT })
  })

  it("does not read 0.35's files over a settings file, even one it cannot read", async () => {
    for (const text of ["{not json", JSON.stringify({ version: 2, settings: {} })]) {
      const calls: ServiceCall[] = []
      const { settings } = await start(memorySettingsFile(text), FILES_0_35, calls)
      expect(settings).toEqual(DEFAULT_SETTINGS)
      expect(calls).toEqual([])
    }
  })
})
