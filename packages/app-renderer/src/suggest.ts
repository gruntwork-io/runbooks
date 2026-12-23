import { Effect } from "effect"
import {
  type BlockView,
  type EngineClient,
  type FieldView,
  LIMITS,
  type SessionId,
  type SuggestReply,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "./defect.ts"

export interface SuggestAsk {
  readonly field: string
  readonly query: string
  readonly refresh: boolean
}

export type Suggested = SuggestReply | { readonly _tag: "Refused"; readonly said: string }

const readsAny = (
  { parts }: Extract<FieldView, { readonly name: string }>,
  names: ReadonlySet<string>,
): boolean =>
  parts?.some(({ key = [], value }) =>
    [...key, ...value].some(
      (part) =>
        part._tag === "Part" &&
        part.key.startsWith("inputs.") &&
        names.has(part.key.slice("inputs.".length)),
    ),
  ) === true

/**
 * What the views show that a field's list can depend on. The field, and those that read it, are
 * left out, as typing changes them; so is what a renewal of the login changes.
 */
export function listBasis(
  blocks: ReadonlyMap<string, BlockView>,
  field: string,
  signIn: string,
): string {
  const views = [...blocks.values()]
  const fields = views.flatMap((view) => ("fields" in view ? (view.fields ?? []) : []))
  const typed = new Set([field])
  for (let size = 0; size < typed.size;) {
    size = typed.size
    for (const each of fields) if (readsAny(each, typed)) typed.add(each.name)
  }
  const login = blocks.get(signIn)
  const credential = login !== undefined && "credential" in login ? login.credential : undefined
  const identity =
    credential !== undefined && "identity" in credential ? credential.identity : undefined
  return JSON.stringify([
    views.map((view) => [
      view.block,
      "fields" in view
        ? view.fields
            ?.filter(({ name }) => !typed.has(name))
            .map(({ name, value, resolvedValue, unresolved }) => [
              name,
              value,
              resolvedValue,
              unresolved,
            ])
        : undefined,
      "outputs" in view ? view.outputs : undefined,
    ]),
    credential?._tag,
    identity && [identity.principal, identity.method, identity.targets, identity.noTarget],
  ])
}

const NOT_SUGGESTED = failureLines(", so nothing was suggested")

const refused = (said: string): Suggested => ({ _tag: "Refused", said })

export const suggest = (
  engine: EngineClient,
  session: SessionId,
  block: BlockView["block"],
  { field, query, refresh }: SuggestAsk,
): Effect.Effect<Suggested> =>
  engine
    .Suggest({
      session,
      block,
      field,
      query: query.slice(0, LIMITS.maxSuggestQueryChars),
      ...(refresh ? { refresh } : {}),
    })
    .pipe(
      Effect.catchTags({
        SuggestRefused: (error) => Effect.succeed(refused(error.message)),
        UnknownSession: () => Effect.succeed(refused(NOT_SUGGESTED.closed)),
        UnknownBlock: (error) => Effect.succeed(refused(NOT_SUGGESTED.noBlock(error.block))),
        Forbidden: (error) => Effect.succeed(refused(NOT_SUGGESTED.refused(error.command))),
        InstructionModeOn: () => Effect.succeed(refused(NOT_SUGGESTED.instructionModeOn)),
        RpcClientError: (error) => Effect.succeed(refused(NOT_SUGGESTED.unanswered(error))),
      }),
      catchUnlessInterrupted((cause) => Effect.succeed(refused(NOT_SUGGESTED.failed(cause)))),
    )
