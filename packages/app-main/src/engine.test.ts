import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect, Fiber, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { CliInstaller } from "@runbooks/core/domain/system/cliInstaller"
import type { PathPicker } from "@runbooks/core/domain/system/pathPicker"
import { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import { CliInstallError, PickPathError, RemoteSourceError } from "@runbooks/core/errors"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type EngineClient, LIMITS, type SessionId } from "@runbooks/core/protocol"
import { MAX_SESSION_AGE_MILLIS } from "@runbooks/core/sessionStore"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { Platform } from "@runbooks/core/plugin/transport"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { asCredential, asForm, asTask, statusOf } from "@runbooks/core/test-utils/views"
import { binaryName } from "@runbooks/platform-node/layers/NodePluginProcess"
import { appEngine, fakeCredentialsOn } from "./engine.ts"
import { appTrash } from "./sessions/trash.ts"
import { cliActions } from "./system/cliInstallDialogs.ts"
import { dialogPathPicker } from "./system/pathPicker.ts"

// The app's engine over a real user data folder, the real Node layers and
// bash, driven as a client drives it.

/** A runbook whose `setup` block writes a file in the folder it runs in. */
const FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/end-to-end")
/** A runbook whose block's script, stopped, cleans up with the block's files. */
const TRAP_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/trap")
/** A runbook of three blocks whose scripts, stopped, take two seconds to clean up. */
const CLOSE_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/command/testdata/close")
const STUCK = ["one", "two", "three"].map((id) => Schema.decodeSync(BlockId)(id))

let folder: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-app-engine-")))
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

const userData = () => path.join(folder, "user data")

/** Opens the close fixture in `client`, trusts it, and runs `blocks`, each until its script has started. */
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

/** The files the close fixture's traps wrote in `session`'s folder, one for each stopped script. */
const stoppedIn = (session: string) =>
  readdirSync(path.join(userData(), "v1", "sessions", "dirs", session)).filter((file) =>
    file.startsWith("stopped-"),
  )

interface ClientOptions {
  /** Added to the engine's process environment. */
  readonly env?: Readonly<Record<string, string>>
  /** Whether the app is packaged (`AppEngineOptions.packaged`): true unless given. */
  readonly packaged?: boolean
  /** The test cipher's key: 1 unless given. */
  readonly cipherKey?: number
  /** When the engine starts, on a test clock, in milliseconds since the epoch. The real clock unless given. */
  readonly startsAt?: number
  /** The folder that stands in for the trash. None unless given: the engine deletes a folder. */
  readonly trash?: string
  /** What opens a runbook from a URL. None unless given. */
  readonly remoteRunbooks?: Layer.Layer<RemoteRunbooks>
  /** What installs the `runbooks` command for the window. None unless given. */
  readonly cliInstaller?: CliInstaller["Service"]
  /** What shows the OS's dialog to pick a path. None unless given. */
  readonly pathPicker?: PathPicker["Service"]
  /** The boilerplate WASM the repository vendors (`just fetch-boilerplate`), in place of none. */
  readonly vendoredWasm?: boolean
}

/** The boilerplate CLI each engine here is given: a path in the test's folder, with nothing there. */
const missingBoilerplate = () => path.join(folder, "no-boilerplate", "boilerplate")
/** The boilerplate WASM each engine here is given: a folder in the test's folder, not there. */
const missingWasm = () => path.join(folder, "no-boilerplate", "wasm")
/** The plugin binaries each engine here is given: an empty folder of the test's, unless a test puts one there. */
const pluginBin = () => path.join(folder, "plugin-bin")
/** What the engine is told the person does about a plugin binary that is missing or not the pinned one. */
const PLUGINS_MISSING = "Reinstall the test app's plugins."

/** Runs `use` with a client of an app engine on the user data folder, which closes once it is done. */
const withClient = <A>(
  use: (client: EngineClient) => Effect.Effect<A, unknown>,
  options: ClientOptions = {},
): Promise<A> => {
  const {
    env = {},
    packaged = true,
    cipherKey = 1,
    startsAt,
    trash,
    remoteRunbooks,
    cliInstaller,
    pathPicker,
    vendoredWasm = false,
  } = options
  const program = Effect.scoped(Effect.flatMap(makeInProcessClient("person"), use)).pipe(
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
        // The checked-in lock: the pins a packaged app ships with.
        plugins: { binDir: pluginBin(), lockFile: LOCK, whenMissing: PLUGINS_MISSING },
        sessionCipher: testSessionCipher({ key: cipherKey }),
        ...(trash !== undefined && {
          trash: appTrash(() => Promise.reject(new Error("Not the test's trash.")), trash),
        }),
        ...(remoteRunbooks !== undefined && { remoteRunbooks }),
        ...(cliInstaller !== undefined && { cliInstaller }),
        ...(pathPicker !== undefined && { pathPicker }),
      }),
    ),
  )
  return Effect.runPromise(
    startsAt === undefined
      ? program
      : Effect.andThen(TestClock.setTime(startsAt), program).pipe(
          Effect.provide(TestClock.layer()),
        ),
  )
}

/** The boilerplate WASM the repository vendors: `just fetch-boilerplate` puts it there. */
const VENDORED_WASM = path.resolve(import.meta.dirname, "../../../resources/wasm")

/**
 * Inputs' testdata: `greet` has a Name, "world" by default, a Greeting,
 * which `say` gives as its output `said` and `hello` previews, and a
 * Shout, whose default calls a function, which `say` gives as `shouted`.
 */
const TYPED_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/inputs/testdata/typed-values",
)

/**
 * Inputs' testdata: `derived`'s fields read its sensitive Token directly,
 * through a function, as one part of several, or `mint`'s sensitive
 * output, and `use` gets each in its env.
 */
const DERIVED_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/inputs/testdata/derived-secrets",
)

/** AwsAuth's testdata: `aws` looks in the environment for the fake's secret key. */
const AWS_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/aws-auth/testdata/detect")
/** The plugins' lock, as a packaged app ships it beside its bin folder. */
const LOCK = path.resolve(import.meta.dirname, "../../../resources/plugins.lock")
/** This host's platform, as the lock names it. */
const PLATFORM = Schema.decodeUnknownSync(Platform)(
  `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
)

/**
 * A proxy on 127.0.0.1 that notes the first line of each request it is sent
 * (a CONNECT names the host) and refuses it. Pointed at by HTTPS_PROXY and
 * HTTP_PROXY, which Bun's fetch goes through, it shows what would have gone
 * out while nothing does. GitAuth's CLI test and the runbooks mcp test have
 * the same: the core, which all three may import, does no I/O.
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

/** GitAuth's testdata: `github` looks only in the APP_ variables, so no CLI runs. */
const GIT_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/git-auth/testdata/prefixed")

/** Inputs' testdata: `config` is a form whose required Name starts empty. */
const INPUTS_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/inputs/testdata/end-to-end",
)
const CONFIG = Schema.decodeSync(BlockId)("config")

/** Template's testdata: `vpc` renders a template folder with the boilerplate CLI. */
const TEMPLATE_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../blocks/template/testdata/generate",
)

/** Opens the runbook in `fixture`, and trusts it as a person does. */
const openTrusted = (client: EngineClient, fixture: string) =>
  Effect.gen(function* () {
    const result = yield* client.OpenSession({ path: path.join(fixture, "runbook.mdx") })
    if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join())
    const { session, trust } = result.session
    yield* client.TrustSession({ session, hash: trust.hash })
    return session
  })

/** Opens Inputs' runbook: the session it gets, whether it is trusted, what its resume did not restore, and config's Name. */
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

/**
 * Types `value` in greet's Greeting and submits the form, then runs `say`,
 * and gives the Greeting's view, what `say` said, and the text `hello`
 * previews. The form and `say` are reset after.
 */
const echoGreeting = (client: EngineClient, session: SessionId, value: string) =>
  Effect.gen(function* () {
    const greet = { session, block: Schema.decodeSync(BlockId)("greet") }
    const say = { session, block: Schema.decodeSync(BlockId)("say") }
    yield* client.SetValues({ ...greet, values: { Greeting: value } })
    yield* client.RunBlock(greet)
    // A run waits for the value's render, which SetValues waited for already.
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
      // TemplateInline's view data: the file it rendered, as JSON.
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
  it("renders a value typed with `{{ }}`, and a default's function, with boilerplate's functions and `shell` off, as today's app does, and keeps a typed one that can't render as typed", async () => {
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
      // The renderer reads no environment: today's has none either.
      {
        said: shown("unset"),
        shouted: shown("WORLD!"),
        preview: "Hi unset",
        value: shown('{{ env "HOME" "unset" }}'),
        resolvedValue: shown("unset"),
        error: undefined,
      },
      // With `shell` off, boilerplate puts its placeholder in place of what a shell would give.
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
          // Submitted, so a run reads it.
          yield* client.RunBlock(block("derived"))
          const form = asForm(yield* client.GetBlock(block("derived")))
          const { shown } = yield* client.GetSession({ session })
          // The third block.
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
      // An unpackaged build, as the e2e tests run the app: cliInstall.ts refuses before it writes.
      host: { platform: "darwin", execPath: "/repo/Electron", isPackaged: false, env: {} },
      dialog: {
        showErrorBox: (title) => void shown.push(title),
        showMessageBox: () => Promise.reject(new Error("No message box in this test.")),
      },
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
    // Each engine is asked for the fakes; only an unpackaged one gives them.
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
    // Packaged, the transport owner runs the aws plugin from the bin folder, pinned by
    // the lock: with no binary there, the block says which file and what to do.
    const binary = path.join(pluginBin(), binaryName("credential", "aws", PLATFORM))
    mkdirSync(pluginBin())
    expect(await stateOf({ packaged: true })).toMatchObject({
      _tag: "Unavailable",
      error: {
        kind: "providerFailed",
        message: `The aws credential plugin is not installed for ${PLATFORM} at "${binary}". ${PLUGINS_MISSING}`,
      },
    })
    // One there that is not the pinned binary does not start.
    writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    expect(await stateOf({ packaged: true })).toMatchObject({
      _tag: "Unavailable",
      error: {
        kind: "providerFailed",
        message: `The aws credential plugin's binary "${binary}" is not the one this app pins, so it did not start. ${PLUGINS_MISSING}`,
      },
    })
  })

  it("keeps a credential block's state, and the copy of its plugin each start makes, under v1 in the user data folder, and nothing in v0", async () => {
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
    // In dev mode the fake signs it in, in the state folder the engine makes for the block.
    const { session, credential } = await signIn({ env, packaged: false })
    expect(credential).toMatchObject({ _tag: "Found" })
    // One folder for each of its two credential blocks, each named for its id.
    expect(readdirSync(path.join(userData(), "v1", "sessions", "state", session)).sort()).toEqual([
      expect.stringMatching(/^aws-[0-9a-f]{12}$/),
      expect.stringMatching(/^prod-[0-9a-f]{12}$/),
    ])
    // Packaged, the transport owner copies the plugin into a folder of the start's own
    // before it runs it, here to find no binary to copy.
    mkdirSync(pluginBin())
    expect((await signIn({ env, packaged: true })).credential).toMatchObject({
      _tag: "Unavailable",
    })
    expect(readdirSync(path.join(userData(), "v1", "plugins"))).toEqual([])
    expect(existsSync(path.join(userData(), "v0"))).toBe(false)
  })

  it("opens GitAuth's provider in process: at face value in dev mode, and otherwise the one that checks with the host", async () => {
    // Every request goes to a proxy here that notes it and refuses it.
    const proxy = await refusingProxy()
    const before = { https: process.env["HTTPS_PROXY"], http: process.env["HTTP_PROXY"] }
    process.env["HTTPS_PROXY"] = process.env["HTTP_PROXY"] = proxy.url
    // A copy of the fixture for each engine, so none resumes another's session.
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
      // Out of dev mode the token is checked with github.com: here, the proxy refuses it.
      expect(await stateOf(false, token)).toMatchObject({
        _tag: "SignedOut",
        lastError: { kind: "network" },
      })
      expect(proxy.requests).toEqual(["CONNECT api.github.com:443 HTTP/1.1"])
      // With nothing found, it offers a token.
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

  it("renders a template with the boilerplate CLI it is given, never one on PATH", async () => {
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
  })

  // `]` x 65,536, under the most a preview takes, took 15 s to read on the
  // engine's own thread under Node 24, and 19 s under Bun, and the engine
  // answered nothing else meanwhile.
  it("reads a person's preview off its own thread: it answers another command meanwhile, and refuses a text that takes seconds to read within a few", async () => {
    const text = "]".repeat(LIMITS.maxPreviewMarkdownChars)
    const { outcome, answeredAfter, previewedAfter } = await withClient((client) =>
      Effect.gen(function* () {
        const started = performance.now()
        const preview = yield* Effect.forkChild(
          client.PreviewMarkdown({ text }).pipe(
            Effect.as("drawn"),
            Effect.catchTag("MarkdownNotPreviewed", ({ reason }) => Effect.succeed(reason)),
          ),
        )
        yield* Effect.sleep("300 millis")
        yield* client.GetSettings()
        const answered = performance.now() - started
        return {
          outcome: yield* Fiber.join(preview),
          answeredAfter: answered,
          previewedAfter: performance.now() - started,
        }
      }),
    )
    expect(outcome).toBe("tooSlow")
    expect(answeredAfter).toBeLessThan(1_000)
    expect(previewedAfter).toBeLessThan(5_000)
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

  it("starts, the first time, from the theme and custom CA today's app kept in its own files, and saves them", async () => {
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
    // Today's app keeps its sessions in v0, which the engine leaves alone: it makes nothing there.
    expect(existsSync(path.join(userData(), "v0"))).toBe(false)
    expect(await withClient(reopen)).toEqual({
      session: before,
      trusted: true,
      problems: [],
      name: { _tag: "Shown", value: "web" },
    })
    // The cipher it is given encrypted them: one with another key reads neither form's.
    expect(await withClient(reopen, { cipherKey: 2 })).toEqual({
      session: before,
      trusted: true,
      problems: [{ _tag: "Unreadable", blocks: [CONFIG, Schema.decodeSync(BlockId)("who")] }],
      name: undefined,
    })
  })

  it("keeps and resumes its sessions in a user data folder that holds today's app's sessions.db, and leaves that file as it was", async () => {
    // Today's app's database as its first start leaves it: its schema at
    // version 1, in WAL mode (src/domain/session/store.ts at v0.34.0).
    const todays = path.join(userData(), "v0", "sessions", "db", "sessions.db")
    mkdirSync(path.dirname(todays), { recursive: true })
    const db = new DatabaseSync(todays)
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
    const before = readFileSync(todays)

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
    expect(readFileSync(todays)).toEqual(before)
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
        // It writes generated/made-by-setup.txt in the folder it starts in.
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
    // CancelBlock answered once the trap had ended.
    expect(stopped.ended).toBe(true)
    const folders = readFileSync(path.join(path.dirname(stopped.trapRan), "folders"), "utf8")
    expect(folders.trim().split("\n")).toHaveLength(2)
    for (const file of folders.trim().split("\n"))
      expect(existsSync(path.dirname(file))).toBe(false)
  })

  // Each trap takes two seconds: stopped in turn, three take six.
  it("stops a closing session's running scripts at once, each with its grace", async () => {
    const closed = await withClient(
      (client) =>
        Effect.gen(function* () {
          const session = yield* runStuck(client, STUCK)
          const began = Date.now()
          yield* client.CloseSession({ session })
          return { session, took: Date.now() - began }
        }),
      { env: { CLOSE_RUNS_FOR: "300" } },
    )
    expect(stoppedIn(closed.session)).toHaveLength(3)
    expect(closed.took).toBeLessThan(4000)
  }, 30_000)

  it("stops every session's running scripts at once when the engine closes", async () => {
    let began = 0
    const sessions = await withClient(
      (client) =>
        Effect.gen(function* () {
          const opened = [
            yield* runStuck(client, STUCK.slice(0, 1)),
            yield* runStuck(client, STUCK.slice(0, 1)),
          ]
          began = Date.now()
          return opened
        }),
      { env: { CLOSE_RUNS_FOR: "300" } },
    )
    const took = Date.now() - began
    for (const session of sessions) expect(stoppedIn(session)).toHaveLength(1)
    expect(took).toBeLessThan(3500)
  }, 30_000)
})
