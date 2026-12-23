import { Effect, Function, Option, Result } from "effect"
import {
  type BlockId,
  type CredentialError,
  type CredentialErrorKind,
  type SuggestList,
} from "@runbooks/blocks-core/contract"
import { targetText } from "../credential/lifecycle.ts"
import type { Choice, Identity, ProviderInfo, Target } from "../credential/provider.ts"
import { type Held, visible } from "./held.ts"
import { LIMITS, type Suggestion, type SuggestReply } from "./protocol.ts"

interface Item {
  readonly id: string
  readonly name: string
  readonly detail?: string
}

interface Listed {
  readonly items: ReadonlyArray<Item>
  readonly note?: string
}

export interface Login {
  readonly info: ProviderInfo
  readonly identity: Identity
  readonly targets: (
    level: string,
    parent: Option.Option<string>,
  ) => Effect.Effect<ReadonlyArray<Target>, CredentialError>
  readonly choices?: (
    list: string,
    parent: Option.Option<string>,
  ) => Effect.Effect<ReadonlyArray<Choice>, CredentialError>
  readonly hides: (text: string) => boolean
  readonly words: (text: string) => string
}

interface ListAsk {
  readonly block: BlockId
  readonly name: string
  readonly list: SuggestList
  readonly parent: Option.Option<Held<string>>
  readonly value: "id" | "name"
  readonly query: string
}

const targetItem = ({ id, name }: Target): Item => ({
  id,
  name: name === "" ? id : name,
  ...(name === "" || name === id ? {} : { detail: id }),
})

const choiceItem = ({ value, label, detail }: Choice): Item => ({
  id: value,
  name: label === "" ? value : label,
  ...(detail === undefined ? {} : { detail }),
})

function asksSignIn(kind: CredentialErrorKind): boolean {
  switch (kind) {
    case "notSignedIn":
    case "expired":
      return true
    case "invalidParams":
    case "interactionRequired":
    case "pinMismatch":
    case "requirementNotMet":
    case "accessDenied":
    case "cancelled":
    case "timedOut":
    case "network":
    case "tlsError":
    case "toolMissing":
    case "notConfigured":
    case "unsupportedProtocolVersion":
    case "providerFailed":
    case "internal":
    case "unknown":
      return false
  }
}

const suggestionOf = (
  { id, name, detail }: Item,
  { value }: ListAsk,
  { hides }: Login,
): Suggestion | undefined =>
  [id, name, detail ?? ""].some(hides)
    ? undefined
    : {
        value: value === "name" ? name : id,
        label: targetText(name),
        ...(detail === undefined ? {} : { detail: targetText(detail) }),
      }

function matching(
  { items, note }: Listed,
  query: string,
  shown: (item: Item) => Suggestion | undefined,
): Extract<SuggestReply, { readonly _tag: "Items" }> {
  const wanted = query.trim().toLowerCase()
  const starting: Item[] = []
  const holding: Item[] = []
  for (const item of items) {
    const texts = [item.id, item.name, item.detail ?? ""].map((text) => text.toLowerCase())
    if (texts.some((text) => text.startsWith(wanted))) starting.push(item)
    else if (texts.some((text) => text.includes(wanted))) holding.push(item)
  }
  const found: Suggestion[] = []
  let more = false
  for (const item of [...starting, ...holding]) {
    if (found.length === LIMITS.maxSuggestions) {
      more = true
      break
    }
    const suggestion = shown(item)
    if (suggestion === undefined) more = true
    else found.push(suggestion)
  }
  return { _tag: "Items", items: found, more, ...(note === undefined ? {} : { note }) }
}

type Call = Effect.Effect<Listed, CredentialError>

function callOf(
  { info, identity, targets, choices }: Login,
  { name, list }: ListAsk,
  parent: Option.Option<string>,
): Call | undefined {
  switch (list.from) {
    case "choices":
      return choices === undefined || info.choiceLists?.includes(name) !== true
        ? undefined
        : Effect.map(choices(name, parent), (found) => ({ items: found.map(choiceItem) }))
    case "targets": {
      if (!info.levels.some((level) => level.name === name)) return undefined
      const current = identity.targets[name]
      const above = list.under === undefined ? undefined : identity.targets[list.under]?.id
      return targets(name, parent).pipe(
        Effect.map((found): Listed => ({ items: found.map(targetItem) })),
        Effect.catchIf(
          (error) => error.kind === "invalidParams",
          (error) =>
            current == null || Option.getOrUndefined(parent) !== above
              ? Effect.fail(error)
              : Effect.succeed({ items: [targetItem(current)], note: error.message }),
        ),
      )
    }
    default:
      return Function.absurd(list.from)
  }
}

const visibleText = (held: Held<string>): Option.Option<string> => {
  const seen = visible(held)
  return seen._tag === "Shown" ? Option.some(seen.value) : Option.none()
}

const parentOf = ({ identity }: Login, { list, parent }: ListAsk): Option.Option<string> =>
  Option.orElse(Option.flatMap(parent, visibleText), () =>
    list.from === "targets" && list.under !== undefined
      ? Option.fromNullishOr(identity.targets[list.under]?.id)
      : Option.none(),
  )

const isHidden = (held: Held<string>, { hides }: Login): boolean =>
  !Option.exists(visibleText(held), (text) => !hides(text))

export const suggestionsIn = Effect.fnUntraced(function* (
  login: Login,
  ask: ListAsk,
): Effect.fn.Return<SuggestReply> {
  if (Option.exists(ask.parent, (held) => isHidden(held, login)))
    return {
      _tag: "Unavailable",
      message: "The value this list is read under is hidden, so nothing is listed.",
    }
  const call = callOf(login, ask, parentOf(login, ask))
  if (call === undefined) return { _tag: "NotOffered" }
  const read = yield* Effect.result(call)
  if (Result.isFailure(read))
    return asksSignIn(read.failure.kind)
      ? { _tag: "SignIn", block: ask.block }
      : { _tag: "Unavailable", message: login.words(read.failure.message) }
  const { items, note } = read.success
  return matching(
    { items, ...(note === undefined ? {} : { note: login.words(note) }) },
    ask.query,
    (item) => suggestionOf(item, ask, login),
  )
})
