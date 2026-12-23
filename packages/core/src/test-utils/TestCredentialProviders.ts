/** Not the shared fake: no contract suite holds it to a real provider, so it answers only what a test scripts. */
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
  readonly block: string
  readonly method: "open" | keyof CredentialProvider
  readonly args: ReadonlyArray<unknown>
}

export interface ScriptedProvider extends Partial<Omit<CredentialProvider, "describe">> {
  readonly info: ProviderInfo
}

const unscripted = (method: string) => Effect.die(new Error(`${method} was not scripted`))

function recording(
  block: string,
  script: ScriptedProvider,
  calls: ProviderCall[],
): CredentialProvider {
  const note = (method: ProviderCall["method"], args: ReadonlyArray<unknown>) =>
    calls.push({ block, method, args })
  const { reach, signInTo, choices } = script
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
    ...(reach !== undefined && {
      reach: (level: string, ids: ReadonlyArray<string>) =>
        Effect.suspend(() => {
          note("reach", [level, ids])
          return reach(level, ids)
        }),
    }),
    ...(signInTo !== undefined && {
      signInTo: (level: string, id: string) =>
        Stream.suspend(() => {
          note("signInTo", [level, id])
          return signInTo(level, id)
        }),
    }),
    ...(choices !== undefined && {
      choices: (list: string, parent: Option.Option<string>) =>
        Effect.suspend(() => {
          note("choices", [list, parent])
          return choices(list, parent)
        }),
    }),
  }
}

export const blockOfStateDir = (stateDir: string): string =>
  path.basename(stateDir).replace(/-[0-9a-f]{12}$/, "")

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
