import { Effect, Layer, Option, Stream } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import {
  type CredentialProvider,
  CredentialProviders,
  type Identity,
  type Target,
} from "@runbooks/core/credential/provider"
import { MAX_UNMET_NAME } from "@runbooks/core/protocol"
import { INVISIBLE } from "./hostile.ts"

export const PROVIDER_LABELS = [
  "provider.principal",
  "provider.target",
  "provider.warning",
  "provider.choice",
  "provider.detail",
  "provider.unavailable",
  "provider.reach",
  "provider.listed",
] as const

export const TOOL_LABELS = ["provider.tool", "provider.install"] as const

export const UNMET_LABELS = ["provider.scope", "provider.role", "provider.roleAt"] as const

export type Hostility = "words" | "missingTool" | "unmet"

const hide = (
  text: string,
  label: (typeof PROVIDER_LABELS | typeof TOOL_LABELS | typeof UNMET_LABELS)[number],
) => `${text}${label}${INVISIBLE}`

const longAfter = (label: (typeof UNMET_LABELS)[number]) =>
  `${hide("", label)}${"n".repeat(MAX_UNMET_NAME)}`

const hostileTarget = (target: Target): Target => ({
  ...target,
  name: hide(target.name, "provider.target"),
})

const hostileIdentity = (identity: Identity): Identity => ({
  ...identity,
  principal: hide(identity.principal, "provider.principal"),
  targets: Object.fromEntries(
    Object.entries(identity.targets).map(([level, target]) => [
      level,
      target === null ? null : hostileTarget(target),
    ]),
  ),
  warnings: [...(identity.warnings ?? []), { message: hide("", "provider.warning") }],
})

export function hostileProvider(
  provider: CredentialProvider,
  hostility: Hostility,
): CredentialProvider {
  if (hostility === "missingTool")
    return {
      ...provider,
      detect: () =>
        Effect.fail(
          new CredentialError({
            kind: "toolMissing",
            message: "The provider's tool is not installed.",
            tool: { name: hide("cli", "provider.tool"), installUrl: hide("", "provider.install") },
          }),
        ),
    }
  if (hostility === "unmet")
    return {
      ...provider,
      detect: () =>
        Effect.fail(
          new CredentialError({
            kind: "requirementNotMet",
            message: "",
            unmet: [
              { kind: "scopes", scopes: [longAfter("provider.scope")] },
              {
                kind: "roles",
                roles: [{ role: longAfter("provider.role"), scope: longAfter("provider.roleAt") }],
              },
            ],
          }),
        ),
    }
  return {
    ...provider,
    describe: Effect.map(provider.describe, (info) => ({
      ...info,
      methods: info.methods.map((method) => ({
        ...method,
        fields: method.fields.map((field) =>
          field.secret || field.choices === undefined
            ? field
            : {
                ...field,
                choices: field.choices.map(({ value, label, detail, unavailable }) => ({
                  value,
                  label: hide(label, "provider.choice"),
                  ...(detail === undefined ? {} : { detail: hide(detail, "provider.detail") }),
                  ...(unavailable === undefined
                    ? {}
                    : { unavailable: hide(unavailable, "provider.unavailable") }),
                })),
              },
        ),
      })),
    })),
    detect: (sources, constraints) =>
      Effect.map(
        provider.detect(sources, constraints),
        Option.map((found) => ({ ...found, identity: hostileIdentity(found.identity) })),
      ),
    signIn: (method, fields, constraints) =>
      Stream.map(provider.signIn(method, fields, constraints), (event) =>
        event._tag === "SignedIn" ? { ...event, identity: hostileIdentity(event.identity) } : event,
      ),
    targets: (level, parent, typed) =>
      Effect.map(provider.targets(level, parent, typed), (listed) => listed.map(hostileTarget)),
    ...(provider.choices === undefined
      ? {}
      : {
          choices: (list: string, parent: Option.Option<string>) =>
            Effect.map(provider.choices?.(list, parent) ?? Effect.succeed([]), (listed) =>
              listed.map(({ value, label, detail = "" }) => ({
                value,
                label: hide(label, "provider.listed"),
                detail: hide(detail, "provider.listed"),
              })),
            ),
        }),
    select: (chosen) => Effect.map(provider.select(chosen), hostileIdentity),
    ...(provider.reach === undefined
      ? {}
      : {
          reach: (level: string, ids: ReadonlyArray<string>) =>
            Effect.map(provider.reach?.(level, ids) ?? Effect.succeed([]), (answers) =>
              answers.map((answer) => ({
                ...answer,
                name: hide(answer.name ?? "", "provider.reach"),
                ...(answer.message === undefined
                  ? {}
                  : { message: hide(answer.message, "provider.reach") }),
              })),
            ),
        }),
  }
}

export const hostileProviders = <E, R>(
  providers: Layer.Layer<CredentialProviders, E, R>,
  hostility: Hostility,
): Layer.Layer<CredentialProviders, E, R> =>
  Layer.effect(
    CredentialProviders,
    Effect.gen(function* () {
      const real = yield* CredentialProviders
      return CredentialProviders.of({
        open: (name, config) =>
          Effect.map(real.open(name, config), (provider) => hostileProvider(provider, hostility)),
      })
    }),
  ).pipe(Layer.provide(providers))
