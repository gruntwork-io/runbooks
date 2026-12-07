/**
 * The credential client against the fake plugin as a process, through the
 * transport owner and the real filesystem: what the in-memory tests
 * (`@runbooks/core/credential/plugin.test.ts`) cannot show. Each test has
 * its own temporary folder, bin folder and HOME.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Exit, Option, Redacted, Stream } from "effect"
import type { CredentialError } from "@runbooks/blocks-core/contract"
import { FAKE_SCRIPT, type FakeScript } from "@runbooks/core/credential/fake"
import {
  type Constraints,
  type CredentialProvider,
  CredentialProviders,
} from "@runbooks/core/credential/provider"
import { prepareStateDir } from "@runbooks/core/credential/stateDir"
import { binaryName } from "../../layers/NodePluginProcess.ts"
import { installFake, PLATFORM, pluginProviders, WHEN_MISSING } from "./pluginBin.ts"

const NONE: Constraints = { pins: {}, requirements: [] }
const TOKEN = "fake-token-0001-secret"

let root = ""
let state = ""
let starts = ""
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-client-")))
  state = path.join(root, "state", "s1", "fake")
  starts = path.join(root, "starts")
  mkdirSync(path.join(root, "bin"))
  mkdirSync(path.join(root, "run"), { mode: 0o700 })
  mkdirSync(path.join(root, "home"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Each process the fake started, by process id, in order. */
const started = () =>
  readFileSync(starts, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map(Number)

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Opens the fake's provider as the engine does: its state folder made
 * first, with only `environment` and the variables Bun needs.
 */
const withFake = <A, E>(
  use: (provider: CredentialProvider) => Effect.Effect<A, E>,
  options: { readonly script?: FakeScript; readonly environment?: Record<string, string> } = {},
): Promise<A> => {
  const entry = installFake(path.join(root, "bin"))
  const environment = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: path.join(root, "home"),
    FAKE_STARTS: starts,
    ...options.environment,
  }
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* prepareStateDir(state)
        const providers = yield* CredentialProviders
        const provider = yield* providers.open("fake", {
          stateDir: state,
          environment: new Map(Object.entries(environment).map(([k, v]) => [k, Redacted.make(v)])),
          caBundleFile: Option.none(),
          proxy: Option.none(),
          settings:
            options.script === undefined ? {} : { fakeScript: JSON.stringify(options.script) },
        })
        yield* provider.describe
        return yield* use(provider)
      }),
    ).pipe(
      Effect.provide(pluginProviders(path.join(root, "bin"), path.join(root, "run"), [entry])),
    ),
  )
}

const signIn = (provider: CredentialProvider, method: string, fields: Record<string, string>) =>
  provider.signIn(
    method,
    Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Redacted.make(v)])),
    NONE,
  )

const failure = <A>(effect: Effect.Effect<A, CredentialError>) => Effect.flip(effect)

describe("a plugin-backed provider, as a process", () => {
  it("signs in, gives env an owner-only file in the state folder, and signing out leaves the folder empty", async () => {
    const result = await withFake((provider) =>
      Effect.gen(function* () {
        yield* Stream.runDrain(signIn(provider, "token", { token: TOKEN }))
        const env = yield* provider.env
        const file = env.values.find((value) => value.file)
        const mode = file === undefined ? 0 : statSync(Redacted.value(file.value)).mode & 0o777
        const during = readdirSync(state)
        yield* provider.signOut
        return { mode, during, after: readdirSync(state) }
      }),
    )
    expect(result).toEqual({ mode: 0o600, during: ["credentials.json"], after: [] })
    expect(statSync(state).mode & 0o777).toBe(0o700)
  })

  it("runs the plugin with the environment the engine built, not the app's", async () => {
    const before = process.env["FAKE_TOKEN"]
    process.env["FAKE_TOKEN"] = TOKEN
    try {
      const [without, given] = await Promise.all([
        withFake((provider) => provider.detect([{ kind: "env", prefix: Option.none() }], NONE)),
        withFake((provider) => provider.detect([{ kind: "env", prefix: Option.none() }], NONE), {
          environment: { FAKE_TOKEN: "fake-cli-token-0001" },
        }),
      ])
      expect(Option.isNone(without)).toBe(true)
      expect(Option.map(given, ({ identity }) => identity.principal)).toEqual(
        Option.some("fake-cli@example.com"),
      )
    } finally {
      if (before === undefined) delete process.env["FAKE_TOKEN"]
      else process.env["FAKE_TOKEN"] = before
    }
  })

  it("ends the plugin's process with a sign-in given up; the next call starts a fresh one", async () => {
    const result = await withFake((provider) =>
      Effect.gen(function* () {
        const shown = yield* Stream.runCollect(Stream.take(signIn(provider, "device", {}), 1))
        const first = started()[0] ?? 0
        const afterwards = yield* failure(provider.env)
        return { shown, first, afterwards: afterwards.kind }
      }),
    )
    expect(result.shown.map((event) => event._tag)).toEqual(["ShowCode"])
    expect(started()).toHaveLength(2)
    expect(isRunning(result.first)).toBe(false)
    expect(result.afterwards).toBe("notSignedIn")
  })

  // What the engine relies on to find a block's login again: after the
  // process is killed, a fresh process has no login, and detecting from the
  // values `env` gave before signs it in again. The call after the kill runs
  // on that fresh process, not on the dead one.
  it("starts a fresh process for the call after its plugin was killed while idle, and finds its login again", async () => {
    const result = await withFake((provider) =>
      Effect.gen(function* () {
        yield* Stream.runDrain(signIn(provider, "token", { token: TOKEN }))
        const before = yield* provider.env
        const first = started()[0] ?? 0
        process.kill(first, "SIGKILL")
        while (isRunning(first)) yield* Effect.sleep(10)
        const fresh = yield* failure(provider.env)
        // The stopped session's copy of the binary goes with it.
        const copies = readdirSync(path.join(root, "run")).length
        const values = Object.fromEntries(
          before.values.map(({ name, value, sensitive }) => [name, { value, secret: sensitive }]),
        )
        const found = yield* provider.detect([{ kind: "values", values, from: "cloud" }], NONE)
        const after = yield* provider.env
        const token = (env: typeof before) =>
          env.values.filter(({ value }) => Redacted.value(value) === TOKEN).length
        return {
          fresh: fresh.kind,
          copies,
          found: Option.map(found, ({ source }) => source),
          tokens: [token(before), token(after)],
        }
      }),
    )
    expect(result).toEqual({
      fresh: "notSignedIn",
      copies: 1,
      found: Option.some("cloud"),
      tokens: [1, 1],
    })
    expect(started()).toHaveLength(2)
  })

  it("starts a fresh process for the call after its plugin stopped on its own while idle", async () => {
    const result = await withFake((provider) =>
      Effect.gen(function* () {
        const first = started()[0] ?? 0
        process.kill(first, "SIGTERM")
        while (isRunning(first)) yield* Effect.sleep(10)
        return yield* Effect.exit(provider.describe.pipe(Effect.andThen(provider.env)))
      }),
    )
    expect(result).toMatchObject({ _tag: "Failure" })
    expect(Exit.findErrorOption(result).pipe(Option.map((error) => error.kind))).toEqual(
      Option.some("notSignedIn"),
    )
    expect(started()).toHaveLength(2)
  })

  it("refuses a credentials file that others can read, or one outside the state folder", async () => {
    const errors = await Promise.all(
      (["fileReadableByOthers", "fileOutsideStateDir"] as const).map((fault) =>
        withFake(
          (provider) =>
            Effect.andThen(
              Stream.runDrain(signIn(provider, "token", { token: TOKEN })),
              failure(provider.env),
            ),
          { script: { ...FAKE_SCRIPT, faults: [fault] } },
        ),
      ),
    )
    expect(errors.map((error) => error.kind)).toEqual(["providerFailed", "providerFailed"])
    expect(errors[0]?.message).toContain("mode 644")
    expect(errors[1]?.message).toContain("outside its state folder")
  })

  it("names the tenant an interactionRequired error asks the person to sign in to, as the plugin's own process sends it", async () => {
    const BILLING = "00000000-0000-0000-0000-0000000b1111"
    const script: FakeScript = {
      ...FAKE_SCRIPT,
      levels: [{ name: "tenant", label: "Tenant", chosen: "afterSignIn" }],
      targets: { tenant: [{ id: BILLING, name: "Billing", domain: "billing.example" }] },
      reach: { level: "tenant", refused: { [BILLING]: "needsMfa" } },
    }
    const error = await withFake(
      (provider) =>
        Effect.andThen(
          Stream.runDrain(signIn(provider, "token", { token: TOKEN })),
          failure(provider.select({ tenant: BILLING })),
        ),
      { script },
    )
    expect(error).toMatchObject({
      kind: "interactionRequired",
      interaction: { level: "tenant", id: BILLING, name: "Billing" },
    })
  })
})

describe("a plugin-backed provider whose binary is missing or not the pinned one", () => {
  /** The fake's provider's first call's error, its binary as `change` leaves it. */
  const describeFailure = (change: (binary: string) => void) => {
    const entry = installFake(path.join(root, "bin"))
    change(path.join(root, "bin", binaryName("credential", "fake", PLATFORM)))
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* prepareStateDir(state)
          const providers = yield* CredentialProviders
          const provider = yield* providers.open("fake", {
            stateDir: state,
            environment: new Map(),
            caBundleFile: Option.none(),
            proxy: Option.none(),
            settings: {},
          })
          return yield* failure(provider.describe)
        }),
      ).pipe(
        Effect.provide(pluginProviders(path.join(root, "bin"), path.join(root, "run"), [entry])),
      ),
    )
  }

  it("fails the block's call, naming the binary and what to do, and starts nothing", async () => {
    const binary = path.join(root, "bin", binaryName("credential", "fake", PLATFORM))
    const missing = await describeFailure((file) => rmSync(file))
    expect(missing.kind).toBe("providerFailed")
    expect(missing.message).toContain(`is not installed for ${PLATFORM} at "${binary}".`)
    expect(missing.message).toContain(WHEN_MISSING)
    const changed = await describeFailure((file) => appendFileSync(file, "# changed\n"))
    expect(changed.kind).toBe("providerFailed")
    expect(changed.message).toContain(`"${binary}" is not the one this app pins`)
    expect(changed.message).toContain(WHEN_MISSING)
    expect(existsSync(starts)).toBe(false)
  })
})
