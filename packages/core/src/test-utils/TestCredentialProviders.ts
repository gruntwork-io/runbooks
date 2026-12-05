/**
 * An in-memory `CredentialProviders` for the engine's tests. Each provider
 * name maps to a script, and each block that opens one gets an instance of
 * its own, made from the config it was opened with. Every call is noted,
 * with the block that made it, in one list, so a test asserts on all the
 * engine asked of its providers.
 *
 * It is not the shared fake provider (2.13): no contract suite holds it to
 * what a real provider does, so it answers only what a test scripts.
 */
import path from "node:path"
import { Deferred, Effect, Layer, Option, Redacted, Stream } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import {
  type CredentialProvider,
  CredentialProviders,
  type ProviderConfig,
  type ProviderInfo,
} from "../credential/provider.ts"

export interface ProviderCall {
  /** The block that made it: the last part of the state directory it was opened with. */
  readonly block: string
  readonly method: "open" | keyof CredentialProvider
  readonly args: ReadonlyArray<unknown>
}

/** What one block's provider answers. A call a test reaches and did not script dies. */
export interface ScriptedProvider extends Partial<Omit<CredentialProvider, "describe">> {
  readonly info: ProviderInfo
}

const unscripted = (method: string) => Effect.die(new Error(`${method} was not scripted`))

/** The provider `script` describes, noting each call it gets in `calls`. */
function recording(
  block: string,
  script: ScriptedProvider,
  calls: ProviderCall[],
): CredentialProvider {
  const note = (method: ProviderCall["method"], args: ReadonlyArray<unknown>) =>
    calls.push({ block, method, args })
  return {
    describe: Effect.suspend(() => {
      note("describe", [])
      return Effect.succeed(script.info)
    }),
    detect: (sources, constraints) =>
      Effect.suspend(() => {
        note("detect", [sources, constraints])
        return script.detect?.(sources, constraints) ?? Effect.succeed(Option.none())
      }),
    signIn: (method, fields, constraints) =>
      Stream.suspend(() => {
        note("signIn", [method, fields, constraints])
        return (
          script.signIn?.(method, fields, constraints) ?? Stream.fromEffect(unscripted("signIn"))
        )
      }),
    targets: (level, parent, typed) =>
      Effect.suspend(() => {
        note("targets", [level, parent, typed])
        return script.targets?.(level, parent, typed) ?? unscripted("targets")
      }),
    select: (targets) =>
      Effect.suspend(() => {
        note("select", [targets])
        return script.select?.(targets) ?? unscripted("select")
      }),
    env: Effect.suspend(() => {
      note("env", [])
      return script.env ?? unscripted("env")
    }),
    signOut: Effect.suspend(() => {
      note("signOut", [])
      return script.signOut ?? Effect.void
    }),
  }
}

/** The block whose state folder is `stateDir` (`stateDirOf`), lowercased as the folder names it. */
export const blockOfStateDir = (stateDir: string): string =>
  path.basename(stateDir).replace(/-[0-9a-f]{12}$/, "")

/**
 * Opens a provider by name from `scripts`, each block's from its own call
 * to the script, noting every call in `calls`. A name with no script fails
 * with `providerFailed`, as a missing binary does.
 */
export const testCredentialProviders = (
  scripts: Readonly<Record<string, (config: ProviderConfig) => ScriptedProvider>>,
  calls: ProviderCall[],
): Layer.Layer<CredentialProviders> =>
  Layer.succeed(CredentialProviders, {
    open: (name, config) =>
      Effect.suspend(() => {
        const block = blockOfStateDir(config.stateDir)
        calls.push({ block, method: "open", args: [name, config] })
        const script = Object.hasOwn(scripts, name) ? scripts[name] : undefined
        return script === undefined
          ? Effect.fail(
              new CredentialError({
                kind: "providerFailed",
                message: `There is no credential provider named ${name}.`,
              }),
            )
          : Effect.succeed(recording(block, script(config), calls))
      }),
  })

/**
 * A provider for the toy CloudLogin (`TOY_REGISTRY`) whose detection
 * finds account 111 as Admin once `found` is done, which a CloudLogin
 * that pins both takes at once, with no one to confirm it. It gives a run
 * `CLOUD_TOKEN`, `tok-SECRET`.
 */
export const cloudFoundOnce =
  (found: Deferred.Deferred<void>) =>
  (_config: ProviderConfig): ScriptedProvider => ({
    info: {
      methods: [{ name: "sso", label: "SSO", fields: [] }],
      levels: [
        { name: "account", label: "Account", chosen: "afterSignIn" },
        { name: "role", label: "Role", chosen: "afterSignIn" },
      ],
      sources: [],
      requirements: [],
      names: ["CLOUD_TOKEN"],
    },
    detect: () =>
      Effect.as(
        Deferred.await(found),
        Option.some({
          identity: {
            principal: "arn:cloud::111:role/Admin",
            kind: "role",
            method: "sso",
            targets: {
              account: { id: "111", name: "acct-111" },
              role: { id: "Admin", name: "Admin" },
            },
          },
          source: "env",
        }),
      ),
    env: Effect.succeed({
      values: [
        {
          name: "CLOUD_TOKEN",
          value: Redacted.make("tok-SECRET"),
          sensitive: true,
          to: ["env"],
          file: false,
        },
      ],
      expiresAt: Option.none(),
    }),
  })
