import { execFileSync } from "node:child_process"
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect, Fiber, Layer, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { CredentialAction } from "@runbooks/core/credential/lifecycle"
import type { CliInstaller } from "@runbooks/core/domain/system/cliInstaller"
import type { PathPicker } from "@runbooks/core/domain/system/pathPicker"
import { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import { CliInstallError, PickPathError, RemoteSourceError } from "@runbooks/core/errors"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type EngineClient, LIMITS, type SessionId, type WatchMode } from "@runbooks/core/protocol"
import { MAX_SESSION_AGE_MILLIS } from "@runbooks/core/sessionStore"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { Platform } from "@runbooks/core/plugin/transport"
import { eventually } from "@runbooks/core/test-utils/eventually"
import { onNotingClock } from "@runbooks/core/test-utils/notingClock"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { asCredential, asForm, asTask, statusOf } from "@runbooks/core/test-utils/views"
import { binaryName } from "@runbooks/platform-node/layers/NodePluginProcess"
import { PREVIEW_DEADLINE_MILLIS } from "@runbooks/platform-node/layers/NodePreviewParser"
import { appEngine, fakeCredentialsOn } from "./engine.ts"
import { appTrash } from "./sessions/trash.ts"
import { cliActions } from "./system/cliInstallDialogs.ts"
import { dialogPathPicker } from "./system/pathPicker.ts"

const FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/end-to-end")
const TRAP_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/trap")
const CLOSE_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/close")
const STUCK = ["one", "two", "three"].map((id) => Schema.decodeSync(BlockId)(id))

let folder: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-app-engine-")))
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

const userData = () => path.join(folder, "user data")

const runStuck = (client: EngineClient, blocks: ReadonlyArray<BlockId>) =>
  Effect.gen(function* () {
    const result = yield* client.OpenSession({ path: path.join(CLOSE_FIXTURE, "runbook.mdx") })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join())
    const { session, trust } = result.session
    yield* client.TrustSession({ session, hash: trust.hash })
    for (const block of blocks) {
      yield* client.RunBlock({ session, block })
      const started = Effect.map(client.GetBlock({ session, block }), (view) =>
        (asTask(view).log?.lines ?? []).some((line) => line.text === "started"),
      )
      while (!(yield* started)) yield* Effect.sleep("20 millis")
    }
    return session
  })

/** The environment in which each of `scripts` scripts, once stopped, waits for the others to be. */
const stoppedTogether = (scripts: number) => {
  const stopping = path.join(folder, "stopping")
  mkdirSync(stopping)
  return { CLOSE_RUNS_FOR: "300", CLOSE_STOPPING: stopping, CLOSE_SCRIPTS: String(scripts) }
}

const stoppedIn = (session: string) =>
  readdirSync(path.join(userData(), "v1", "sessions", "dirs", session)).filter((file) =>
    file.startsWith("stopped-"),
  )

interface ClientOptions {
  readonly env?: Readonly<Record<string, string>>
  readonly watch?: WatchMode
  readonly packaged?: boolean
  readonly cipherKey?: number
  readonly startsAt?: number
  readonly trash?: string
  readonly remoteRunbooks?: Layer.Layer<RemoteRunbooks>
  readonly cliInstaller?: CliInstaller["Service"]
  readonly pathPicker?: PathPicker["Service"]
  readonly vendoredWasm?: boolean
}

const missingBoilerplate = () => path.join(folder, "no-boilerplate", "boilerplate")
const missingWasm = () => path.join(folder, "no-boilerplate", "wasm")
const pluginBin = () => path.join(folder, "plugin-bin")
const PLUGINS_MISSING = "Reinstall the test app's plugins."

const inEngine = <A>(
  use: (client: EngineClient) => Effect.Effect<A, unknown>,
  options: Omit<ClientOptions, "startsAt"> = {},
): Effect.Effect<A, unknown> => {
  const {
    env = {},
    watch = "off",
    packaged = true,
    cipherKey = 1,
    trash,
    remoteRunbooks,
    cliInstaller,
    pathPicker,
    vendoredWasm = false,
  } = options
  return Effect.scoped(Effect.flatMap(makeInProcessClient("person"), use)).pipe(
    Effect.provide(
      appEngine({
        systemTrust: unchangedSystemTrust,
        boilerplate: { path: missingBoilerplate(), whenMissing: "Reinstall the test app." },
        previewParserWorker: path.resolve(
          import.meta.dirname,
          "../../platform-node/src/layers/previewParserWorker.ts",
        ),
        boilerplateWasm: {
          folder: vendoredWasm ? VENDORED_WASM : missingWasm(),
          whenMissing: "Reinstall the test app.",
          worker: path.resolve(import.meta.dirname, "../../platform-node/src/layers/wasmWorker.ts"),
        },
        userData: userData(),
        legacySettings: userData(),
        appVersion: "0.31.0",
        processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...env },
        packaged,
        plugins: { binDir: pluginBin(), lockFile: LOCK, whenMissing: PLUGINS_MISSING },
        sessionCipher: testSessionCipher({ key: cipherKey }),
        watch,
        ...(trash !== undefined && {
          trash: appTrash(() => Promise.reject(new Error("Not the test's trash.")), trash),
        }),
        ...(remoteRunbooks !== undefined && { remoteRunbooks }),
        ...(cliInstaller !== undefined && { cliInstaller }),
        ...(pathPicker !== undefined && { pathPicker }),
      }),
    ),
  )
}

const withClient = <A>(
  use: (client: EngineClient) => Effect.Effect<A, unknown>,
  { startsAt, ...options }: ClientOptions = {},
): Promise<A> => {
  const program = inEngine(use, options)
  return Effect.runPromise(
    startsAt === undefined
      ? program
      : Effect.andThen(TestClock.setTime(startsAt), program).pipe(
          Effect.provide(TestClock.layer()),
        ),
  )
}

const VENDORED_WASM = path.resolve(import.meta.dirname, "../../../resources/wasm")

const TYPED_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/inputs/testdata/typed-values",
)

const DERIVED_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/inputs/testdata/derived-secrets",
)

const AWS_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/aws-auth/testdata/detect")
const SIGN_IN_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/aws-auth/testdata/sign-in",
)
const LOCK = path.resolve(import.meta.dirname, "../../../resources/plugins.lock")
const PLATFORM = Schema.decodeUnknownSync(Platform)(
  `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
)

/**
 * A proxy on 127.0.0.1 that notes the first line of each request it is sent
 * (a CONNECT names the host) and refuses it. Pointed at by HTTPS_PROXY and
 * HTTP_PROXY, which Bun's fetch goes through, it shows what would have gone
 * out while nothing does.
 */
const refusingProxy = async () => {
  const requests: string[] = []
  const server = createServer((socket) => {
    socket.once("data", (data) => {
      requests.push(data.toString().split("\r\n")[0] ?? "")
      socket.destroy()
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return { url: `http://127.0.0.1:${port}`, requests, close: () => server.close() }
}

const GIT_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/git-auth/testdata/prefixed")

const INPUTS_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/inputs/testdata/end-to-end",
)
const CONFIG = Schema.decodeSync(BlockId)("config")

const TEMPLATE_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/template/testdata/generate",
)

const SELECTED_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/git-clone/testdata/selected",
)

const openTrusted = (client: EngineClient, fixture: string) =>
  Effect.gen(function* () {
    const result = yield* client.OpenSession({ path: path.join(fixture, "runbook.mdx") })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join())
    const { session, trust } = result.session
    yield* client.TrustSession({ session, hash: trust.hash })
    return session
  })

const reopen = (client: EngineClient) =>
  Effect.gen(function* () {
    const result = yield* client.OpenSession({ path: path.join(INPUTS_FIXTURE, "runbook.mdx") })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join())
    const { session, trust, resumed } = result.session
    const { fields } = asForm(yield* client.GetBlock({ session, block: CONFIG }))
    return {
      session,
      trusted: trust.trusted,
      problems: resumed?.problems,
      name: fields?.find((field) => field.name === "Name")?.value,
    }
  })

const echoGreeting = (client: EngineClient, session: SessionId, value: string) =>
  Effect.gen(function* () {
    const greet = { session, block: Schema.decodeSync(BlockId)("greet") }
    const say = { session, block: Schema.decodeSync(BlockId)("say") }
    yield* client.SetValues({ ...greet, values: { Greeting: value } })
    yield* client.RunBlock(greet)
    yield* client.RunBlock(say)
    const { outputs } = asTask(
      (yield* client.WaitForBlock({ ...say, timeoutMillis: 10_000 })).block,
    )
    const said = outputs["said"]
    const shouted = outputs["shouted"]
    const { fields } = asForm(yield* client.GetBlock(greet))
    const view = fields?.find((field) => field.name === "Greeting")
    const expected = said?._tag === "Shown" ? `Hi ${said.value}` : undefined
    let preview: string | undefined
    for (let tries = 0; preview !== expected && tries < 250; tries++) {
      const { shown } = yield* client.GetSession({ session })
      const hello = shown.find((block) => block.viewData !== undefined)?.viewData
      const file: unknown = hello?._tag === "Read" ? hello.data : undefined
      preview =
        typeof file === "object" && file !== null && "text" in file && typeof file.text === "string"
          ? file.text.trimEnd()
          : undefined
      if (preview !== expected) yield* Effect.sleep("20 millis")
    }
    yield* client.ResetBlock(say)
    yield* client.ResetBlock(greet)
    return {
      said,
      shouted,
      preview,
      value: view?.value,
      resolvedValue: view?.resolvedValue,
      error: view?.error,
    }
  })

describe("the app's engine", () => {
  it("watches a session it resumes in the mode it is given", async () => {
    cpSync(FIXTURE, folder, { recursive: true })
    const script = path.join(folder, "scripts/consume.sh")
    const shown = await withClient(
      (client) =>
        Effect.gen(function* () {
          const result = yield* client.OpenSession({ path: path.join(folder, "runbook.mdx") })
          if (result._tag !== "Opened") throw new Error("The runbook did not open.")
          const { session } = result.session
          yield* client.CloseSession({ session })
          yield* client.ResumeSession({ session })
          const block = client.GetBlock({ session, block: Schema.decodeSync(BlockId)("consume") })
          // A save made as a watch starts may go unreported, so it is made again.
          for (let save = 1; save <= 10; save += 1) {
            writeFileSync(script, `echo consume ${save}\n`)
            for (let read = 0; read < 50; read += 1) {
              const { filesOnDisk } = asTask(yield* block)
              if (filesOnDisk !== undefined) return filesOnDisk
              yield* Effect.sleep("20 millis")
            }
          }
          return undefined
        }),
      { watch: "notice" },
    )
    expect(shown?.files).toMatchObject([{ path: "scripts/consume.sh", change: "modified" }])
  })

  it("renders a value typed with `{{ }}`, and a default's function, with boilerplate's functions and `shell` off, and keeps a typed one that can't render as typed", async () => {
    const typed = [
      "Hello {{ .Name | upper }}",
      '{{ env "HOME" "unset" }}',
      '{{ shell "echo" "hi" }}',
      '{{ env "HOME" }}',
      "${{ secrets.TOKEN }}",
      "{{ .Values.image.tag }}",
    ]
    const seen = await withClient(
      (client) =>
        Effect.gen(function* () {
          const session = yield* openTrusted(client, TYPED_FIXTURE)
          return yield* Effect.forEach(typed, (value) => echoGreeting(client, session, value))
        }),
      { vendoredWasm: true },
    )
    const shown = (value: string) => ({ _tag: "Shown" as const, value })
    expect(seen).toEqual([
      {
        said: shown("Hello WORLD"),
        shouted: shown("WORLD!"),
        preview: "Hi Hello WORLD",
        value: shown("Hello {{ .Name | upper }}"),
        resolvedValue: shown("Hello WORLD"),
        error: undefined,
      },
      {
        said: shown("unset"),
        shouted: shown("WORLD!"),
        preview: "Hi unset",
        value: shown('{{ env "HOME" "unset" }}'),
        resolvedValue: shown("unset"),
        error: undefined,
      },
      {
        said: shown("replace-me"),
        shouted: shown("WORLD!"),
        preview: "Hi replace-me",
        value: shown('{{ shell "echo" "hi" }}'),
        resolvedValue: shown("replace-me"),
        error: undefined,
      },
      ...typed.slice(3).map((value) => ({
        said: shown(value),
        shouted: shown("WORLD!"),
        preview: `Hi ${value}`,
        value: shown(value),
        resolvedValue: undefined,
        error: undefined,
      })),
    ])
  })

  it("holds what a template comes to a secret wherever it reads one: a field directly, through a function, one part of several, entered over, or an output", async () => {
    const SECRETS = ["tok-SECRET-1", "TYPED-SECRET-2", "out-SECRET-3"] as const
    const derived = ["Direct", "Fn", "Printf", "Several", "Over", "Out", "OutFn"] as const
    const seen = await withClient(
      (client) =>
        Effect.gen(function* () {
          const session = yield* openTrusted(client, DERIVED_FIXTURE)
          const recording = yield* Effect.forkChild(Stream.runCollect(client.Events({ session })))
          const block = (id: string) => ({ session, block: Schema.decodeSync(BlockId)(id) })
          yield* client.RunBlock(block("mint"))
          yield* client.WaitForBlock({ ...block("mint"), timeoutMillis: 10_000 })
          const set = yield* client.SetValues({
            ...block("derived"),
            values: {},
            parts: { Over: [{ key: "inputs.Token", value: SECRETS[1] }] },
          })
          yield* client.RunBlock(block("derived"))
          const form = asForm(yield* client.GetBlock(block("derived")))
          const { shown } = yield* client.GetSession({ session })
          const use = shown.find((view) => view.index === 2)
          yield* client.CloseSession({ session })
          return { set, form, use, events: yield* Fiber.join(recording) }
        }),
      { vendoredWasm: true },
    )
    expect(seen.set.rejected).toEqual({})
    const hidden = { _tag: "Hidden" } as const
    expect(
      Object.fromEntries(
        derived.map((name) => [
          name,
          seen.form.fields?.find((field) => field.name === name)?.resolvedValue,
        ]),
      ),
    ).toEqual(Object.fromEntries(derived.map((name) => [name, hidden])))
    expect(
      seen.use?.nextRun?.env.map(({ name, parts }) => [
        name,
        parts.map((part) => (part._tag === "Reference" ? part.state : part)),
      ]),
    ).toEqual(derived.map((name) => [name.toUpperCase(), [hidden]]))
    expect(seen.events.some(({ event }) => event._tag === "FieldsChanged")).toBe(true)
    const told = JSON.stringify([seen.form, seen.use, seen.events])
    for (const secret of [...SECRETS, "TOK-SECRET-1", "OUT-SECRET-3"])
      expect(told).not.toContain(secret)
  }, 30_000)

  it("opens a runbook from a URL with the RemoteRunbooks it is given, and none without", async () => {
    const asked: Array<string> = []
    const remoteRunbooks = Layer.succeed(
      RemoteRunbooks,
      RemoteRunbooks.of({
        open: (source) =>
          Effect.suspend(() => {
            asked.push(source)
            return source === "github.com/org/gone"
              ? Effect.fail(new RemoteSourceError({ url: source, message: "not found" }))
              : Effect.void
          }),
      }),
    )
    const given = await withClient(
      (client) =>
        Effect.gen(function* () {
          yield* client.OpenFromUrl({ source: "github.com/org/repo" })
          return yield* Effect.flip(client.OpenFromUrl({ source: "github.com/org/gone" }))
        }),
      { remoteRunbooks },
    )
    expect(asked).toEqual(["github.com/org/repo", "github.com/org/gone"])
    expect(given).toEqual(
      new RemoteSourceError({ url: "github.com/org/gone", message: "not found" }),
    )
    const none = await withClient((client) =>
      Effect.flip(client.OpenFromUrl({ source: "github.com/org/repo" })),
    )
    expect(none).toMatchObject({
      _tag: "RemoteSourceError",
      message: "only the Runbooks app opens a runbook from a URL",
    })
  })

  it("installs the runbooks command with the CliInstaller it is given, and none without", async () => {
    const shown: Array<string> = []
    const { installer } = cliActions({
      host: { platform: "darwin", execPath: "/repo/Electron", isPackaged: false, env: {} },
      dialog: {
        showErrorBox: (title) => void shown.push(title),
        showMessageBox: () => Promise.reject(new Error("No message box in this test.")),
      },
      window: {} as never,
      log: (line) => void shown.push(line),
    })
    const given = await withClient((client) => Effect.flip(client.InstallCli()), {
      cliInstaller: installer,
    })
    expect(given).toEqual(
      new CliInstallError({
        message:
          "The 'runbooks' command can only be installed from an installed copy of Runbooks, not a development build.",
      }),
    )
    expect(shown).toEqual([])
    const none = await withClient((client) => Effect.flip(client.InstallCli()))
    expect(none).toEqual(
      new CliInstallError({ message: "Only the Runbooks app installs the 'runbooks' command." }),
    )
  })

  it("picks a path with the PathPicker it is given, and shows no dialog without", async () => {
    const pathPicker = dialogPathPicker({
      window: {} as never,
      dialog: {
        showOpenDialog: (() =>
          Promise.resolve({ canceled: false, filePaths: ["/Users/me/src/infra"] })) as never,
      },
    })
    const given = await withClient((client) => client.PickPath({ kind: "folder" }), {
      pathPicker,
    })
    expect(given).toEqual({ _tag: "Picked", path: "/Users/me/src/infra" })
    const none = await withClient((client) => Effect.flip(client.PickPath({ kind: "folder" })))
    expect(none).toEqual(
      new PickPathError({ message: "Only the Runbooks app shows a dialog to pick a path." }),
    )
  })

  it("signs credential blocks in against the fakes only unpackaged, when RUNBOOKS_FAKE_CREDENTIALS=1 asks", () => {
    const on = { RUNBOOKS_FAKE_CREDENTIALS: "1" }
    expect(fakeCredentialsOn(false, on)).toBe(true)
    expect(fakeCredentialsOn(true, on)).toBe(false)
    expect(fakeCredentialsOn(false, {})).toBe(false)
    expect(fakeCredentialsOn(false, { RUNBOOKS_FAKE_CREDENTIALS: "true" })).toBe(false)
  })

  it("finds the fake's login for a credential block in dev mode, and a packaged app asked for the fakes signs it in through its plugin", async () => {
    const stateOf = ({ packaged }: { readonly packaged: boolean }) =>
      withClient(
        (client) =>
          Effect.gen(function* () {
            const result = yield* client.OpenSession({
              path: path.join(AWS_FIXTURE, "runbook.mdx"),
            })
            if (result._tag !== "Opened")
              throw new Error(result.errors.map((e) => e.message).join())
            const { session, trust } = result.session
            yield* client.TrustSession({ session, hash: trust.hash })
            const target = { session, block: Schema.decodeSync(BlockId)("aws") }
            for (;;) {
              const { block } = yield* client.WaitForBlock({ ...target, timeoutMillis: 1_000 })
              const aws = asCredential(block)
              if (aws.status._tag !== "Running") return aws.credential
            }
          }),
        {
          env: {
            AWS_ACCESS_KEY_ID: "AKIAFAKE0001",
            AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0001",
            RUNBOOKS_FAKE_CREDENTIALS: "1",
          },
          packaged,
        },
      )
    expect(await stateOf({ packaged: false })).toMatchObject({ _tag: "Found", source: "env" })
    const binary = path.join(pluginBin(), binaryName("credential", "aws", PLATFORM))
    mkdirSync(pluginBin())
    expect(await stateOf({ packaged: true })).toMatchObject({
      _tag: "Unavailable",
      error: {
        kind: "providerFailed",
        message: `The aws credential plugin is not installed for ${PLATFORM} at "${binary}". ${PLUGINS_MISSING}`,
      },
    })
    writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    expect(await stateOf({ packaged: true })).toMatchObject({
      _tag: "Unavailable",
      error: {
        kind: "providerFailed",
        message: `The aws credential plugin's binary "${binary}" is not the one this app pins, so it did not start. ${PLUGINS_MISSING}`,
      },
    })
  })

  it("keeps a credential block's state, and the copy of its plugin each start makes, under v1 in the user data folder, and nothing in v0, and deletes the state with its session", async () => {
    const signIn = (options: ClientOptions) =>
      withClient(
        (client) =>
          Effect.gen(function* () {
            const session = yield* openTrusted(client, AWS_FIXTURE)
            const target = { session, block: Schema.decodeSync(BlockId)("aws") }
            for (;;) {
              const { block } = yield* client.WaitForBlock({ ...target, timeoutMillis: 1_000 })
              const aws = asCredential(block)
              if (aws.status._tag !== "Running") return { session, credential: aws.credential }
            }
          }),
        options,
      )
    const env = {
      AWS_ACCESS_KEY_ID: "AKIAFAKE0001",
      AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0001",
      RUNBOOKS_FAKE_CREDENTIALS: "1",
    }
    const { session, credential } = await signIn({ env, packaged: false })
    expect(credential).toMatchObject({ _tag: "Found" })
    expect(readdirSync(path.join(userData(), "v1", "sessions", "state", session)).sort()).toEqual([
      expect.stringMatching(/^aws-[0-9a-f]{12}$/),
      expect.stringMatching(/^prod-[0-9a-f]{12}$/),
    ])
    expect(await withClient((client) => client.DeleteSavedSession({ session }))).toEqual({
      _tag: "Deleted",
    })
    expect(existsSync(path.join(userData(), "v1", "sessions", "state", session))).toBe(false)
    mkdirSync(pluginBin())
    expect((await signIn({ env, packaged: true })).credential).toMatchObject({
      _tag: "Unavailable",
    })
    expect(readdirSync(path.join(userData(), "v1", "plugins"))).toEqual([])
    expect(existsSync(path.join(userData(), "v0"))).toBe(false)
  })

  it("opens GitAuth's provider in process: at face value in dev mode, and otherwise the one that checks with the host", async () => {
    const proxy = await refusingProxy()
    const before = { https: process.env["HTTPS_PROXY"], http: process.env["HTTP_PROXY"] }
    process.env["HTTPS_PROXY"] = process.env["HTTP_PROXY"] = proxy.url
    let copies = 0
    const stateOf = (devMode: boolean, env: Readonly<Record<string, string>>) => {
      const runbook = path.join(folder, `git-${copies++}`)
      cpSync(GIT_FIXTURE, runbook, { recursive: true })
      return withClient(
        (client) =>
          Effect.gen(function* () {
            const session = yield* openTrusted(client, runbook)
            const target = { session, block: Schema.decodeSync(BlockId)("github") }
            for (;;) {
              const { block } = yield* client.WaitForBlock({ ...target, timeoutMillis: 1_000 })
              const { credential } = asCredential(block)
              if (credential?._tag !== "Detecting") return credential
            }
          }),
        devMode
          ? { env: { ...env, RUNBOOKS_FAKE_CREDENTIALS: "1" }, packaged: false }
          : { env, packaged: true },
      )
    }
    const token = { APP_GITHUB_TOKEN: "fake-github-token-0001" }
    try {
      expect(await stateOf(true, token)).toMatchObject({
        _tag: "Ready",
        source: "env",
        identity: { principal: "the token in APP_GITHUB_TOKEN" },
      })
      expect(proxy.requests).toEqual([])
      expect(await stateOf(false, token)).toMatchObject({
        _tag: "SignedOut",
        lastError: { kind: "network" },
      })
      expect(proxy.requests).toEqual(["CONNECT api.github.com:443 HTTP/1.1"])
      const signedOut = await stateOf(false, {})
      expect(signedOut).toMatchObject({ _tag: "SignedOut" })
      expect(
        signedOut?._tag === "SignedOut" ? signedOut.methods.map((method) => method.name) : [],
      ).toContain("pat")
      expect(proxy.requests).toHaveLength(1)
    } finally {
      proxy.close()
      for (const [name, value] of [
        ["HTTPS_PROXY", before.https],
        ["HTTP_PROXY", before.http],
      ] as const)
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
    }
  })

  it("renders a template with the boilerplate CLI it is given, never one on PATH, and has no render's folder left once it closes", async () => {
    const status = await withClient((client) =>
      Effect.gen(function* () {
        const session = yield* openTrusted(client, TEMPLATE_FIXTURE)
        const target = { session, block: Schema.decodeSync(BlockId)("vpc") }
        yield* client.RunBlock(target)
        return statusOf((yield* client.WaitForBlock({ ...target, timeoutMillis: 10_000 })).block)
      }),
    )
    expect(status).toMatchObject({
      _tag: "Failed",
      error: { _tag: "TaskFailed", message: expect.stringContaining(`"${missingBoilerplate()}"`) },
    })
    const state = path.join(userData(), "v1", "sessions", "state")
    const renders = readdirSync(state).map((id) => readdirSync(path.join(state, id, "renders")))
    expect(renders).toEqual([[]])
  })

  // `]` x 65,536 took 15 s to read on the engine's thread under Node 24 and 19 s under Bun, stalling it.
  it("reads a person's preview off its own thread: it answers another command meanwhile, and refuses a text that takes seconds to read within a few", async () => {
    const text = "]".repeat(LIMITS.maxPreviewMarkdownChars)
    const { busyMillis, meanwhile, refused } = await Effect.runPromise(
      onNotingClock(({ clock, waitBegins }) =>
        inEngine((client) =>
          Effect.gen(function* () {
            const asked = process.threadCpuUsage()
            const preview = yield* Effect.forkChild(Effect.flip(client.PreviewMarkdown({ text })))
            yield* waitBegins(PREVIEW_DEADLINE_MILLIS)
            yield* client.GetSettings()
            const { user, system } = process.threadCpuUsage(asked)
            const previewed = preview.pollUnsafe()
            yield* clock.adjust(PREVIEW_DEADLINE_MILLIS)
            return {
              busyMillis: (user + system) / 1_000,
              meanwhile: previewed,
              refused: yield* Fiber.join(preview),
            }
          }),
        ),
      ),
    )
    expect(busyMillis).toBeLessThan(1_000)
    expect(meanwhile).toBeUndefined()
    expect(refused).toMatchObject({
      _tag: "MarkdownNotPreviewed",
      reason: "tooSlow",
      message: expect.stringContaining("took over 2 seconds"),
    })
  }, 60_000)

  it("keeps its settings in settings.json, in the user data folder", async () => {
    const file = path.join(userData(), "settings.json")
    const shown = await withClient((client) =>
      Effect.gen(function* () {
        const before = yield* client.GetSettings()
        yield* client.ChangeSettings({ changes: { theme: "dark" } })
        return before.file
      }),
    )
    expect(shown).toBe(file)
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ settings: { theme: "dark" } })
  })

  it("starts, the first time, from the theme.json and custom-ca.json 0.35 wrote, and saves them in settings.json", async () => {
    const ca = path.join(folder, "corp-ca.pem")
    mkdirSync(userData(), { recursive: true })
    writeFileSync(path.join(userData(), "theme.json"), JSON.stringify({ theme: "dark" }))
    writeFileSync(path.join(userData(), "custom-ca.json"), JSON.stringify({ path: ca }))
    const settings = await withClient((client) =>
      Effect.map(client.GetSettings(), (view) => view.settings),
    )
    expect(settings).toMatchObject({ theme: "dark", caBundleFile: ca })
    const file = JSON.parse(readFileSync(path.join(userData(), "settings.json"), "utf8"))
    expect(file).toMatchObject({ settings: { theme: "dark", caBundleFile: ca } })
  })

  it("keeps a session in v1/sessions/db/sessions.db, nothing in v0, and resumes it, trusted and with its values, once the engine starts again", async () => {
    const before = await withClient((client) =>
      Effect.gen(function* () {
        const session = yield* openTrusted(client, INPUTS_FIXTURE)
        yield* client.SetValues({ session, block: CONFIG, values: { Name: "web" } })
        return session
      }),
    )
    expect(existsSync(path.join(userData(), "v1", "sessions", "db", "sessions.db"))).toBe(true)
    expect(existsSync(path.join(userData(), "v0"))).toBe(false)
    expect(await withClient(reopen)).toEqual({
      session: before,
      trusted: true,
      problems: [],
      name: { _tag: "Shown", value: "web" },
    })
    expect(await withClient(reopen, { cipherKey: 2 })).toEqual({
      session: before,
      trusted: true,
      problems: [{ _tag: "Unreadable", blocks: [CONFIG, Schema.decodeSync(BlockId)("who")] }],
      name: undefined,
    })
  })

  it("checks the repositories GitClone used once the engine starts again: starts the block over, holding the step after it, when its folder is gone, and keeps it done, saying so, when it is on another branch", async () => {
    const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
    const block = (id: string) => Schema.decodeSync(BlockId)(id)
    const view = (client: EngineClient, session: SessionId, id: string) =>
      Effect.map(client.GetBlock({ session, block: block(id) }), asTask)
    const run = (client: EngineClient, session: SessionId, id: string) =>
      Effect.gen(function* () {
        yield* client.RunBlock({ session, block: block(id) })
        const target = { session, block: block(id), timeoutMillis: 10_000 }
        return asTask((yield* client.WaitForBlock(target)).block)
      })

    const before = await withClient(
      (client) =>
        Effect.gen(function* () {
          const session = yield* openTrusted(client, SELECTED_FIXTURE)
          for (const id of ["make", "gone", "moved"]) {
            expect((yield* run(client, session, id)).status).toEqual({
              _tag: "Done",
              outcome: "success",
            })
          }
          for (const id of ["after-gone", "after-moved"])
            expect((yield* view(client, session, id)).status).toEqual({ _tag: "Idle" })
          return session
        }),
      { env: gitEnv },
    )

    const working = path.join(userData(), "v1", "sessions", "dirs", before)
    const moved = path.join(working, "moved")
    renameSync(path.join(working, "gone"), path.join(folder, "moved aside"))
    execFileSync("git", ["-C", moved, "checkout", "-q", "-b", "feature"], {
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...gitEnv },
    })

    const resumed = await withClient(
      (client) =>
        Effect.gen(function* () {
          const result = yield* client.OpenSession({
            path: path.join(SELECTED_FIXTURE, "runbook.mdx"),
          })
          if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join())
          const { session, trust } = result.session
          const checked = (id: string) =>
            eventually(view(client, session, id), ({ notices }) => notices !== undefined)
          return {
            session,
            trusted: trust.trusted,
            gone: yield* checked("gone"),
            afterGone: (yield* view(client, session, "after-gone")).status,
            moved: yield* checked("moved"),
            afterMoved: (yield* run(client, session, "after-moved")).log?.lines.map(
              (line) => line.text,
            ),
          }
        }),
      { env: gitEnv },
    )
    expect(resumed).toMatchObject({
      session: before,
      trusted: true,
      gone: {
        status: { _tag: "Idle" },
        notices: [{ heading: "This block's repository is gone" }],
      },
      afterGone: { _tag: "Blocked" },
      moved: {
        status: { _tag: "Done", outcome: "success" },
        notices: [
          {
            heading: "This repository is on feature, not main",
            message:
              "When last saved, this session had checked out main. Run git checkout main in the repository, or clone again.",
          },
        ],
        labels: { reset: "Stop using this repo" },
      },
    })
    expect(resumed.gone.outputs).toEqual({})
    expect(resumed.gone.actions).not.toContain("reset")
    expect(resumed.moved.actions).toContain("reset")
    expect(resumed.afterMoved).toContain(`repo=${moved}`)
  })

  it("signs a block in again with its saved login once the engine starts again, and leaves it signed out after a sign-out", async () => {
    const principals = (action?: CredentialAction) =>
      withClient(
        (client) =>
          Effect.gen(function* () {
            const session = yield* openTrusted(client, SIGN_IN_FIXTURE)
            const login = { session, block: Schema.decodeSync(BlockId)("keys") }
            const deploy = { session, block: Schema.decodeSync(BlockId)("deploy") }
            const settled = Effect.gen(function* () {
              for (;;) {
                const { block } = yield* client.WaitForBlock({ ...login, timeoutMillis: 1_000 })
                const { credential, status } = asCredential(block)
                if (credential?._tag === "Ready") return credential.identity.principal
                if (status._tag !== "Running") return credential?._tag
              }
            })
            const first = yield* settled
            if (action !== undefined) yield* client.ActOnCredential({ ...login, action })
            const last = yield* settled
            const asked = yield* client.RunBlock(deploy)
            const ran = yield* client.WaitForBlock({ ...deploy, timeoutMillis: 10_000 })
            const deployed = asked._tag === "Started" ? statusOf(ran.block)._tag : asked._tag
            return [first, last, deployed]
          }),
        { env: { RUNBOOKS_FAKE_CREDENTIALS: "1" }, packaged: false },
      )
    const user = "arn:aws:iam::111111111111:user/fake-dev"
    const typed = {
      accessKeyId: Redacted.make("AKIAFAKE0001"),
      secretAccessKey: Redacted.make("fake-aws-secret-0001"),
    }
    expect(await principals({ _tag: "SignIn", method: "credentials", fields: typed })).toEqual([
      "SignedOut",
      user,
      "Done",
    ])
    expect(await principals()).toEqual([user, user, "Done"])
    expect(await principals({ _tag: "SignOut" })).toEqual([user, "SignedOut", "Refused"])
    expect(await principals()).toEqual(["SignedOut", "SignedOut", "Refused"])
  })

  it("keeps and resumes its sessions in a user data folder that holds the sessions.db 0.35 wrote, and leaves that file as it was", async () => {
    const v0Database = path.join(userData(), "v0", "sessions", "db", "sessions.db")
    mkdirSync(path.dirname(v0Database), { recursive: true })
    const db = new DatabaseSync(v0Database)
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, runbook_path TEXT NOT NULL,
        remote_source TEXT, dir TEXT NOT NULL, working_dir TEXT NOT NULL, launch_dir TEXT,
        env BLOB, active_worktree TEXT NOT NULL, execution_count INTEGER NOT NULL,
        created_at TEXT NOT NULL, last_launched_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL, vcs_bindings TEXT NOT NULL, finished_at TEXT
      ) STRICT;
      CREATE TABLE session_worktrees (
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        position INTEGER NOT NULL, path TEXT NOT NULL, PRIMARY KEY (session_id, position)
      ) STRICT;
      CREATE TABLE session_events (
        seq INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        at TEXT NOT NULL, block_id TEXT NOT NULL, kind TEXT NOT NULL, payload BLOB NOT NULL
      ) STRICT;
      CREATE INDEX session_events_by_session ON session_events (session_id, seq);
      PRAGMA user_version = 1;`)
    db.close()
    const before = readFileSync(v0Database)

    const saved = await withClient((client) =>
      Effect.gen(function* () {
        const session = yield* openTrusted(client, INPUTS_FIXTURE)
        yield* client.SetValues({ session, block: CONFIG, values: { Name: "web" } })
        return session
      }),
    )
    expect(await withClient(reopen)).toEqual({
      session: saved,
      trusted: true,
      problems: [],
      name: { _tag: "Shown", value: "web" },
    })
    expect(readFileSync(v0Database)).toEqual(before)
  })

  it("submits a form and runs its step with a sessions.db that is not a database, and leaves that file as it was", async () => {
    const database = path.join(userData(), "v1", "sessions", "db", "sessions.db")
    mkdirSync(path.dirname(database), { recursive: true })
    writeFileSync(database, "not a database\n")

    const status = await withClient((client) =>
      Effect.gen(function* () {
        const session = yield* openTrusted(client, INPUTS_FIXTURE)
        const deploy = { session, block: Schema.decodeSync(BlockId)("deploy") }
        yield* client.SetValues({ session, block: CONFIG, values: { Name: "web" } })
        yield* client.RunBlock({ session, block: CONFIG })
        yield* client.RunBlock(deploy)
        return asTask((yield* client.WaitForBlock({ ...deploy, timeoutMillis: 10_000 })).block)
          .status
      }),
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    expect(readFileSync(database, "utf8")).toBe("not a database\n")
  })

  it("drops a session unused for MAX_SESSION_AGE_MILLIS, with its working folder, when the engine starts", async () => {
    const before = await withClient((client) =>
      Effect.gen(function* () {
        const session = yield* openTrusted(client, FIXTURE)
        const target = { session, block: Schema.decodeSync(BlockId)("setup") }
        yield* client.RunBlock(target)
        yield* client.WaitForBlock({ ...target, timeoutMillis: 10_000 })
        return session
      }),
    )
    const working = path.join(userData(), "v1", "sessions", "dirs", before)
    expect(readdirSync(working)).toContain("generated")
    const after = await withClient(
      (client) =>
        Effect.map(client.OpenSession({ path: path.join(FIXTURE, "runbook.mdx") }), (result) =>
          result._tag === "Opened" ? result.session.session : undefined,
        ),
      { startsAt: Date.now() + MAX_SESSION_AGE_MILLIS + 60_000 },
    )
    expect(existsSync(working)).toBe(false)
    expect(after).toBeString()
    expect(after).not.toBe(before)
  })

  it("moves a session's working folder to the trash it is given, when the person deletes it or retention drops it", async () => {
    const trash = path.join(folder, "trash")
    mkdirSync(trash)
    const setup = Schema.decodeSync(BlockId)("setup")
    const run = (client: EngineClient, session: SessionId) =>
      Effect.andThen(
        client.RunBlock({ session, block: setup }),
        client.WaitForBlock({ session, block: setup, timeoutMillis: 10_000 }),
      )
    const found = await withClient(
      (client) =>
        Effect.gen(function* () {
          const first = yield* openTrusted(client, FIXTURE)
          yield* run(client, first)
          const reset = yield* client.ResetSession({ session: first })
          if (reset._tag !== "Opened") throw new Error("The session was not reset.")
          const { session: second, trust } = reset.session
          yield* client.TrustSession({ session: second, hash: trust.hash })
          yield* run(client, second)
          return { first, second, deleted: yield* client.DeleteSavedSession({ session: first }) }
        }),
      { trash },
    )
    expect(found.deleted).toEqual({ _tag: "Deleted" })
    expect(readdirSync(trash)).toEqual([found.first])
    expect(readdirSync(path.join(trash, found.first))).toContain("generated")
    await withClient(() => Effect.void, {
      startsAt: Date.now() + MAX_SESSION_AGE_MILLIS + 60_000,
      trash,
    })
    expect(readdirSync(trash).sort()).toEqual([found.first, found.second].sort())
    expect(readdirSync(path.join(trash, found.second))).toContain("generated")
    expect(readdirSync(path.join(userData(), "v1", "sessions", "dirs"))).toEqual([])
  })

  it("runs a session's tasks in its working folder, under v1/sessions/dirs in the user data folder", async () => {
    const opened = await withClient((client) =>
      Effect.gen(function* () {
        const result = yield* client.OpenSession({ path: path.join(FIXTURE, "runbook.mdx") })
        if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join())
        const { session: id, trust } = result.session
        yield* client.TrustSession({ session: id, hash: trust.hash })
        const target = { session: id, block: Schema.decodeSync(BlockId)("setup") }
        yield* client.RunBlock(target)
        const ended = yield* client.WaitForBlock({ ...target, timeoutMillis: 10_000 })
        return { id, status: statusOf(ended.block) }
      }),
    )
    expect(opened.status).toEqual({ _tag: "Done", outcome: "success" })
    const working = path.join(userData(), "v1", "sessions", "dirs", opened.id)
    expect(readFileSync(path.join(working, "generated", "made-by-setup.txt"), "utf8")).toBe(
      "made\n",
    )
  })

  it("keeps a cancelled Command's folders until its script's TERM trap has ended, then removes them", async () => {
    const stopped = await withClient(
      (client) =>
        Effect.gen(function* () {
          const result = yield* client.OpenSession({ path: path.join(TRAP_FIXTURE, "runbook.mdx") })
          if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join())
          const { session, trust } = result.session
          yield* client.TrustSession({ session, hash: trust.hash })
          const target = { session, block: Schema.decodeSync(BlockId)("cleanup") }
          yield* client.RunBlock(target)
          const started = Effect.map(client.GetBlock(target), (view) =>
            (asTask(view).log?.lines ?? []).some((line) => line.text === "started"),
          )
          while (!(yield* started)) yield* Effect.sleep("20 millis")
          yield* client.CancelBlock(target)
          const trapRan = path.join(userData(), "v1", "sessions", "dirs", session, "trap-ran")
          return {
            trapRan,
            ended: existsSync(trapRan),
            status: statusOf(yield* client.GetBlock(target)),
          }
        }),
      { env: { CLEANUP_RUNS_FOR: "300" } },
    )
    expect(stopped.status).toMatchObject({ _tag: "Failed", error: { _tag: "TaskCancelled" } })
    for (let waited = 0; !existsSync(stopped.trapRan) && waited < 10_000; waited += 50)
      await Bun.sleep(50)
    expect(readFileSync(stopped.trapRan, "utf8")).toBe("kept kept\n")
    expect(stopped.ended).toBe(true)
    const folders = readFileSync(path.join(path.dirname(stopped.trapRan), "folders"), "utf8")
    expect(folders.trim().split("\n")).toHaveLength(2)
    for (const file of folders.trim().split("\n"))
      expect(existsSync(path.dirname(file))).toBe(false)
  })

  it("stops a closing session's running scripts at once, each with its grace", async () => {
    const closed = await withClient(
      (client) =>
        Effect.tap(runStuck(client, STUCK), (session) => client.CloseSession({ session })),
      { env: stoppedTogether(3) },
    )
    expect(stoppedIn(closed)).toHaveLength(3)
  }, 30_000)

  it("stops every session's running scripts at once when the engine closes", async () => {
    const sessions = await withClient(
      (client) =>
        Effect.gen(function* () {
          return [
            yield* runStuck(client, STUCK.slice(0, 1)),
            yield* runStuck(client, STUCK.slice(0, 1)),
          ]
        }),
      { env: stoppedTogether(2) },
    )
    for (const session of sessions) expect(stoppedIn(session)).toHaveLength(1)
  }, 30_000)
})
