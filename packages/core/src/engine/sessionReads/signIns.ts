import { type BlockId, type CredentialRequest, PropError } from "@runbooks/blocks-core/contract"
import { templateText } from "@runbooks/blocks-core/form"
import type { EnvPrefix } from "@runbooks/blocks-core/given"
import { Option, Predicate, Redacted, Result } from "effect"
import { type HeldRequest, holdContaining, holdDifferences } from "../../credential/heldRequest.ts"
import { machineLogin } from "../../credential/lifecycle.ts"
import type { IdentityKind } from "../../credential/provider.ts"
import type { ConfiguredNode } from "../../document/document.ts"
import {
  type FilledProps,
  fillEncodedProps,
  fillProps,
  type FillSources,
} from "../../document/fill.ts"
import { onlyShows } from "../../document/parse.ts"
import type { Reference } from "../../document/valueTemplate.ts"
import { templateExpressionAt } from "../../domain/boilerplate/templateString.ts"
import { bugInRunbooksError } from "../../errors/bug.ts"
import { configuredAs } from "../nodeReads.ts"
import type { Instruction } from "../protocol.ts"
import { roleIdOf, type RoleRead } from "../roleIds.ts"
import type { ConfiguredCredential, Slot } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"
import type { FormReads } from "./forms.ts"

const templateAt = (text: string): number => Math.max(templateExpressionAt(text), 0) + 1

const withEnvPrefix = (
  request: CredentialRequest,
  prefix: EnvPrefix | undefined,
): CredentialRequest =>
  prefix === undefined
    ? request
    : {
        ...request,
        detect: [
          { kind: "env", prefix: Option.some(prefix) },
          ...request.detect.filter(
            (source) => !(source.kind === "env" && Option.getOrUndefined(source.prefix) === prefix),
          ),
        ],
      }

const notedReads = (sources: FillSources, found: Set<string>): FillSources => ({
  input: (path, decides) => {
    const value = sources.input(path, decides)
    if (Redacted.isRedacted(value)) found.add(templateText(Redacted.value(value)))
    return value
  },
  output: (block, key, decides) => {
    const value = sources.output(block, key, decides)
    if (Redacted.isRedacted(value)) found.add(Redacted.value(value))
    return value
  },
})

const waitsMessage = (reference: Reference): string =>
  reference._tag === "Output"
    ? `waits for the outputs of block ${reference.block}, which has not given them yet.`
    : `waits for the field ${reference.path[0] ?? ""}, which is not done: it is still rendering, waits for an output, or has an error.`

/** What a credential block's props are with each one that read a sensitive value shown masked, or undefined where a prop is no plain string. They are not decoded again, so a credential block's `request` must take any text in a string prop, `<redacted>` among it. */
const maskedPropsOf = (
  node: ConfiguredNode,
  props: unknown,
  sensitive: ReadonlyArray<string>,
  sources: FillSources,
): unknown => {
  const shown = fillEncodedProps(node.block.props, node.props, sources, [], "show")
  if (Result.isFailure(shown)) return undefined
  const { entries } = shown.success
  if (!Predicate.isObject(props) || !Predicate.isObject(entries)) return undefined
  const masked: { [prop: string]: unknown } = { ...props }
  for (const prop of sensitive) {
    const used = props[prop]
    const text = entries[prop]
    if (typeof used !== "string" || typeof text !== "string") return undefined
    masked[prop] = text
  }
  return masked
}

interface SignInReadsHost
  extends
    Pick<ReadsHost, "options" | "runbook">,
    Pick<FormReads, "signInFormAt" | "fillSourcesOf"> {}

export interface SignInReads {
  readonly rolesOfCredential: (
    credential: ConfiguredCredential,
    sources?: FillSources,
  ) => ReadonlyArray<RoleRead>
  readonly rolesNeededBy: (slot: Slot) => ReadonlyArray<{
    readonly signIn: ConfiguredCredential
    readonly wanted: ReadonlyArray<string>
  }>
  readonly ignoresTargetsOf: (state: {
    readonly identity: { readonly kind: IdentityKind }
  }) => boolean
  readonly credentialRequestOf: (slot: Slot) => Result.Result<HeldRequest, PropError>
  readonly credentialSecretsOf: (block: BlockId) => ReadonlyArray<string>
  readonly credentialInstructionOf: (slot: Slot) => Instruction | undefined
}

export const makeSignInReads = (host: SignInReadsHost): SignInReads => {
  const { options, runbook, signInFormAt, fillSourcesOf } = host

  const rolesOfCredential = (
    credential: ConfiguredCredential,
    sources: FillSources = fillSourcesOf(credential.node, signInFormAt),
  ): ReadonlyArray<RoleRead> => {
    const { reach } = credential.block
    if (reach === undefined) return []
    return reach.roles(credential.node.props).map((role) => ({
      role,
      id: roleIdOf(role, sources, reach.idProblem),
    }))
  }

  const rolesNeededBy = (
    slot: Slot,
  ): ReadonlyArray<{
    readonly signIn: ConfiguredCredential
    readonly wanted: ReadonlyArray<string>
  }> => {
    const node = configuredAs(slot.node, "task")
    if (node === undefined) return []
    return (node.shared.envFrom ?? []).flatMap(({ id: block, needs }) => {
      const target = runbook().slots.find((candidate) => candidate.id === block)
      const signIn = target === undefined ? undefined : runbook().credentialSlotAt.get(target.index)
      return signIn === undefined || needs === undefined ? [] : [{ signIn, wanted: needs.names }]
    })
  }

  const ignoresTargetsOf = (state: {
    readonly identity: { readonly kind: IdentityKind }
  }): boolean =>
    options.machineLoginTargets === "ignore" && machineLogin(state.identity.kind) !== undefined

  const credentialPropsOf = (
    { node }: ConfiguredCredential,
    sources: FillSources,
  ): Result.Result<FilledProps<unknown>, PropError> => {
    const filled = fillProps(node.block.props, node.props, sources, [], "use")
    if (Result.isFailure(filled)) {
      const { prop, message } = filled.failure
      return Result.fail(new PropError({ prop, message: `is refused once filled: ${message}` }))
    }
    const read = ({ prop }: { readonly prop: string }) => !onlyShows(node.block, prop)
    const unread = filled.success.missing.filter(read)
    const missing = unread.find(({ waits }) => waits === undefined) ?? unread[0]
    if (missing !== undefined)
      return Result.fail(
        new PropError({
          prop: missing.prop,
          message:
            missing.waits === undefined
              ? `reads ${missing.written}, which has no value.`
              : waitsMessage(missing.waits),
        }),
      )
    const [templated] = filled.success.templated.filter(read)
    if (templated === undefined) return Result.succeed(filled.success)
    const where = filled.success.sensitive?.includes(templated.prop)
      ? ""
      : ` at character ${templateAt(templated.text)}`
    return Result.fail(
      new PropError({
        prop: templated.prop,
        message: `is refused once filled: it still holds {{ }}${where}, which nothing fills in.`,
      }),
    )
  }

  const credentialRequestOf = (slot: Slot): Result.Result<HeldRequest, PropError> => {
    const credential = runbook().credentialSlotAt.get(slot.index)
    if (credential === undefined) throw bugInRunbooksError(`${slot.id} is not a credential block`)
    const { node } = credential
    const read = new Set<string>()
    const sources = notedReads(fillSourcesOf(node, signInFormAt), read)
    return Result.map(credentialPropsOf(credential, sources), (filled) => {
      const requestFrom = (props: unknown) =>
        withEnvPrefix(node.block.request(props), options.envPrefixes.get(slot.id))
      const use = requestFrom(filled.value)
      if (filled.sensitive === undefined) return use
      const shown = maskedPropsOf(node, filled.value, filled.sensitive, sources)
      return (
        (shown === undefined ? undefined : holdDifferences(use, requestFrom(shown))) ??
        holdContaining(use, Array.from(read))
      )
    })
  }

  const credentialSecretsOf = (block: BlockId): ReadonlyArray<string> => {
    const target = runbook().slots.find((candidate) => candidate.id === block)
    const credential =
      target === undefined ? undefined : runbook().credentialSlotAt.get(target.index)
    if (credential === undefined) return []
    const { node } = credential
    const read = new Set<string>()
    const sources = notedReads(fillSourcesOf(node, signInFormAt), read)
    fillProps(node.block.props, node.props, sources, [], "use")
    for (const { id: role } of rolesOfCredential(credential, sources))
      if (role._tag === "Known" && Redacted.isRedacted(role.id)) read.add(Redacted.value(role.id))
    return Array.from(read)
  }

  const credentialInstructionOf = (slot: Slot): Instruction | undefined => {
    const credential = runbook().credentialSlotAt.get(slot.index)
    if (credential === undefined) return undefined
    const { block, props } = credential.node
    const filled = fillProps(block.props, props, fillSourcesOf(credential.node, signInFormAt))
    return block.instruction(Result.isSuccess(filled) ? filled.success.value : props)
  }

  return {
    rolesOfCredential,
    rolesNeededBy,
    ignoresTargetsOf,
    credentialRequestOf,
    credentialSecretsOf,
    credentialInstructionOf,
  }
}
