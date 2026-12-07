/**
 * Credential providers whose text hides characters: each provider of a
 * layer (`fakeCredentialProviders`) with what it says of the account and
 * the machine written after a label that names it, then `INVISIBLE`, so a
 * text a window draws with the characters as they are can be named
 * (guard.test.ts), as hostile.ts does for a runbook's own text:
 *
 * - the principal, each target's name, and a warning the identity gains;
 * - the targets a level lists, and each row's name and message that
 *   `reach` answers;
 * - the label of each choice a field lists;
 * - or, in place of all of those, a tool it needs and doesn't find: its
 *   name, and where to get it.
 *
 * A target's id, a choice's value and a method's own words are left as they
 * are: an id and a value are what a sign-in sends, and the rest is the
 * plugin's, which ships with the app.
 */
import { Effect, Layer, Option, Stream } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import {
  type CredentialProvider,
  CredentialProviders,
  type Identity,
  type Target,
} from "@runbooks/core/credential/provider"
import { INVISIBLE } from "./hostile.ts"

/** Each label a provider's text carries, in the order the guard looks for them. */
export const PROVIDER_LABELS = [
  "provider.principal",
  "provider.target",
  "provider.warning",
  "provider.choice",
  "provider.reach",
] as const

/** The labels of the tool a provider needs and doesn't find: its name, and where to get it. */
export const TOOL_LABELS = ["provider.tool", "provider.install"] as const

/** What a provider says that hides characters: its words, or the tool it needs and doesn't find. */
export type Hostility = "words" | "missingTool"

const hide = (text: string, label: (typeof PROVIDER_LABELS | typeof TOOL_LABELS)[number]) =>
  `${text}${label}${INVISIBLE}`

const hostileTarget = (target: Target): Target => ({
  ...target,
  name: hide(target.name, "provider.target"),
})

/** `identity` with its principal and each target's name hostile, and one more warning. */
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

/** `provider` as it answers with its text hostile. */
export function hostileProvider(
  provider: CredentialProvider,
  hostility: Hostility,
): CredentialProvider {
  if (hostility === "missingTool")
    return {
      ...provider,
      // No login is looked for: the provider can't, for the tool it needs is not there.
      detect: () =>
        Effect.fail(
          new CredentialError({
            kind: "toolMissing",
            message: "The provider's tool is not installed.",
            tool: { name: hide("cli", "provider.tool"), installUrl: hide("", "provider.install") },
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
                choices: field.choices.map(({ value, label }) => ({
                  value,
                  label: hide(label, "provider.choice"),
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

/** `providers` with each provider it opens hostile (`hostileProvider`). */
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
