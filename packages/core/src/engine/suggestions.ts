import { Cause, Clock, Deferred, Effect, Exit, Fiber, Function, Option, type Scope } from "effect"
import {
  type BlockId,
  CredentialError,
  type CredentialErrorKind,
  type SuggestList,
  type Suggests,
} from "@runbooks/blocks-core/contract"
import { trimLikeRust } from "@runbooks/blocks-core/given"
import { targetText } from "../credential/lifecycle.ts"
import type { Choice, Identity, ProviderInfo, Target, TargetList } from "../credential/provider.ts"
import { CHOICE_PARENT_TOO_LONG, MAX_CHOICE_PARENT, MAX_CHOICES } from "../credential/provider.ts"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"
import { characterCount } from "../services/ProcessSpawner.ts"
import { type Held, visible } from "./held.ts"
import { LIMITS, type Suggestion, type SuggestReply } from "./protocol.ts"

const MAX_HELD_TARGETS = 5_000
const MAX_HELD_LISTS = 20
const REFUSAL_KEPT_MILLIS = 30_000
// A text input drops these from its value.
const LINE_BREAK = /[\n\r]/

interface Item {
  readonly id: string
  readonly name: string
  readonly detail?: string
}

type ListRead =
  | {
      readonly _tag: "Listed"
      readonly items: ReadonlyArray<Item>
      readonly cut: boolean
      readonly note?: string
    }
  | { readonly _tag: "Refused"; readonly error: CredentialError; readonly at: number }

interface HeldRead {
  readonly answer: Deferred.Deferred<ListRead>
  read: ListRead | undefined
}

/** What one login's lists answered: a login that changes gets another one. */
export type LoginLists = Map<string, HeldRead>

export interface Login {
  readonly info: ProviderInfo
  readonly identity: Identity
  readonly lists: LoginLists
  /** The list reads of this sign-in that are under way, whichever login began them. */
  readonly reading: Set<Fiber.Fiber<unknown, unknown>>
  readonly targets: (
    level: string,
    parent: Option.Option<string>,
  ) => Effect.Effect<TargetList, CredentialError>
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
  readonly lists: Suggests["lists"]
  readonly parent: () => Parent
  readonly value: "id" | "name"
  readonly query: string
  readonly refresh: boolean
}

type Parent = Held<string> | { readonly waitsFor: string } | undefined

const keyOf = (list: string, parent: Option.Option<string>): string =>
  JSON.stringify([list, Option.getOrNull(parent)])

const listed = (
  items: ReadonlyArray<Item>,
  most: number,
  cut: boolean,
  note?: string,
): Extract<ListRead, { readonly _tag: "Listed" }> => ({
  _tag: "Listed",
  items: items.slice(0, most),
  cut: cut || items.length > most,
  ...(note === undefined ? {} : { note }),
})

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

const hold = (lists: LoginLists, key: string, held: HeldRead) => {
  lists.delete(key)
  lists.set(key, held)
  const [oldest] = lists.keys()
  if (lists.size > MAX_HELD_LISTS && oldest !== undefined) lists.delete(oldest)
}

export const keepTargets = (
  lists: LoginLists,
  level: string,
  parent: Option.Option<string>,
  targets: ReadonlyArray<Target>,
  cut: boolean,
) => {
  const read = listed(targets.map(targetItem), MAX_HELD_TARGETS, cut)
  hold(lists, keyOf(level, parent), { answer: Deferred.makeUnsafe(), read })
}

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
): Suggestion | undefined => {
  const given = value === "name" ? name : id
  return isTemplateString(given) ||
    LINE_BREAK.test(given) ||
    characterCount(given) > MAX_CHOICE_PARENT ||
    [id, name, detail ?? ""].some(hides)
    ? undefined
    : {
        value: given,
        label: targetText(name),
        ...(detail === undefined ? {} : { detail: targetText(detail) }),
      }
}

function matching(
  { items, cut, note }: Extract<ListRead, { readonly _tag: "Listed" }>,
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
  let more = cut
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

const refusalIn = (cause: Cause.Cause<CredentialError>): CredentialError =>
  Option.getOrElse(
    Cause.findErrorOption(cause),
    () => new CredentialError({ kind: "cancelled", message: "The list was not read." }),
  )

type Call = Effect.Effect<Extract<ListRead, { readonly _tag: "Listed" }>, CredentialError>

function callOf(
  { info, identity, targets, choices }: Login,
  { name, list }: ListAsk,
  parent: Option.Option<string>,
): Call | undefined {
  switch (list.from) {
    case "choices":
      return choices === undefined || info.choiceLists?.includes(name) !== true
        ? undefined
        : Effect.map(choices(name, parent), (found) =>
            listed(found.map(choiceItem), MAX_CHOICES, false),
          )
    case "targets": {
      if (!info.levels.some((level) => level.name === name)) return undefined
      const current = identity.targets[name]
      const above = list.under === undefined ? undefined : identity.targets[list.under]?.id
      return targets(name, parent).pipe(
        Effect.map((found) => listed(found.map(targetItem), MAX_HELD_TARGETS, found.more === true)),
        Effect.catchIf(
          (error) => error.kind === "invalidParams",
          (error) =>
            current == null || Option.getOrUndefined(parent) !== above
              ? Effect.fail(error)
              : Effect.succeed(listed([targetItem(current)], 1, false, error.message)),
        ),
      )
    }
    default:
      return Function.absurd(list.from)
  }
}

const visibleText = (held: Held<string>): Option.Option<string> => {
  const seen = visible(held)
  return seen._tag === "Shown" ? Option.some(trimLikeRust(seen.value)) : Option.none()
}

const parentOf = (
  { identity }: Login,
  { list }: ListAsk,
  parent: Option.Option<Held<string>>,
): Option.Option<string> =>
  Option.orElse(Option.flatMap(parent, visibleText), () =>
    list.from === "targets" && list.under !== undefined
      ? Option.fromNullishOr(identity.targets[list.under]?.id)
      : Option.none(),
  )

const levelAbove = (lists: ListAsk["lists"], { under }: SuggestList): string | undefined => {
  const above = under === undefined ? undefined : lists[under]
  if (above === undefined) return undefined
  return above.from === "targets" ? under : levelAbove(lists, above)
}

/** The label of the level a provider's list is read under, where the login has none chosen at it. */
const levelWithNone = ({ info, identity }: Login, { list, lists }: ListAsk): string | undefined => {
  if (list.from !== "choices") return undefined
  const level = levelAbove(lists, list)
  return level !== undefined &&
    (identity.targets[level] === null || identity.noTarget?.includes(level) === true)
    ? (info.levels.find(({ name }) => name === level)?.label ?? level)
    : undefined
}

/** An ask that comes to read under something else while it waits starts over. */
const readUnder = (login: Login, ask: ListAsk, parent: Parent): string =>
  JSON.stringify(
    parent !== undefined && "waitsFor" in parent
      ? parent
      : [
          parent === undefined ? null : Option.getOrNull(visibleText(parent)),
          Option.getOrNull(parentOf(login, ask, Option.fromUndefinedOr(parent))),
        ],
  )

// A longer one can outgrow a plugin's request, which ends its session.
const tooLong = (held: Held<string>): boolean =>
  Option.exists(visibleText(held), (text) => characterCount(text) > MAX_CHOICE_PARENT)

// Asked of the text as typed: a trim could cut a hidden value so that it isn't found.
const isHidden = (held: Held<string>, { hides }: Login): boolean => {
  const seen = visible(held)
  return seen._tag === "Hidden" || hides(seen.value)
}

export function makeSuggestions(scope: Scope.Scope) {
  let reading = 0

  // Counts and holds the read before the effect runs, so no other ask can start the same one.
  const readNow = ({ lists, reading: own }: Login, key: string, call: Call) => {
    const held: HeldRead = { answer: Deferred.makeUnsafe(), read: undefined }
    hold(lists, key, held)
    reading += 1
    const done = (exit: Exit.Exit<ListRead, CredentialError>) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) => {
        reading -= 1
        held.read = Exit.match(exit, {
          onSuccess: (read) => read,
          onFailure: (cause) => ({ _tag: "Refused", error: refusalIn(cause), at }) as const,
        })
        return Deferred.succeed(held.answer, held.read)
      })
    // The read's own `onExit` never runs where the session's end stops it before it starts.
    return Effect.forkIn(call, scope).pipe(
      Effect.flatMap((fiber) => {
        own.add(fiber)
        return Effect.forkDetach(
          Effect.flatMap(Fiber.await(fiber), (exit) => {
            own.delete(fiber)
            return done(exit)
          }),
        )
      }),
      Effect.as(held),
    )
  }

  const readOf = (
    login: Login,
    key: string,
    call: Call,
    refresh: boolean,
    now: number,
  ): Effect.Effect<HeldRead | "busy"> => {
    const held = login.lists.get(key)
    const stale =
      held?.read !== undefined &&
      (refresh || (held.read._tag === "Refused" && now - held.read.at >= REFUSAL_KEPT_MILLIS))
    if (held !== undefined && !stale) return Effect.succeed(held)
    if (reading >= LIMITS.maxSuggestReadsInFlight) return Effect.succeed("busy")
    return readNow(login, key, call)
  }

  return Effect.fnUntraced(function* (
    login: () => Login | { readonly settles: Effect.Effect<void> } | undefined,
    ask: ListAsk,
  ): Effect.fn.Return<SuggestReply | "busy"> {
    for (let refresh = ask.refresh; ;) {
      const at = login()
      if (at === undefined) return { _tag: "SignIn", block: ask.block }
      if ("settles" in at) {
        yield* at.settles
        continue
      }
      const written = ask.parent()
      if (written !== undefined && "waitsFor" in written)
        return { _tag: "Waiting", on: [written.waitsFor] }
      const held = Option.fromUndefinedOr(written)
      if (Option.exists(held, (value) => isHidden(value, at)))
        return {
          _tag: "Unavailable",
          message: "The value this list is read under is hidden, so nothing is listed.",
        }
      const under = readUnder(at, ask, written)
      const parent = parentOf(at, ask, held)
      const call = callOf(at, ask, parent)
      if (call === undefined) return { _tag: "NotOffered" }
      const unchosen = levelWithNone(at, ask)
      if (unchosen !== undefined)
        return {
          _tag: "Unavailable",
          message: at.words(`The sign-in's ${unchosen} is None, so nothing is listed.`),
        }
      if (Option.exists(held, tooLong))
        return { _tag: "Unavailable", message: CHOICE_PARENT_TOO_LONG }
      const now = yield* Clock.currentTimeMillis
      const key = keyOf(ask.name, parent)
      // An ask given up in between would leave a place taken with nobody reading.
      const asked = yield* Effect.uninterruptible(
        Effect.suspend(() => readOf(at, key, call, refresh, now)),
      )
      if (asked === "busy") return "busy"
      refresh = false
      const read = asked.read ?? (yield* Deferred.await(asked.answer))
      const after = login()
      if (after === undefined || "settles" in after || after.lists !== at.lists) continue
      if (readUnder(after, ask, ask.parent()) !== under) continue
      if (read._tag === "Refused")
        return asksSignIn(read.error.kind)
          ? { _tag: "SignIn", block: ask.block }
          : { _tag: "Unavailable", message: after.words(read.error.message) }
      const note = read.note === undefined ? {} : { note: after.words(read.note) }
      return matching({ ...read, ...note }, ask.query, (item) => suggestionOf(item, ask, after))
    }
  })
}
