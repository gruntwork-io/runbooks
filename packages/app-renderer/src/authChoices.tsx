import { RefreshCw } from "lucide-react"
import { type BlockView, MAX_TYPED_TARGET, providerWords } from "@runbooks/core/protocol"
import { focusUnlessTypingElsewhere } from "./lendFocus.ts"
import { CodeMarkdown } from "./markdown.tsx"
import { ScriptText } from "./scriptText.tsx"

type State = NonNullable<Extract<BlockView, { readonly class: "credential" }>["credential"]>
type Choice = NonNullable<Extract<State, { readonly _tag: "SignedOut" }>["choices"]>[number]
type Target = Choice["options"][number]

export interface Picked {
  readonly id?: string
  readonly text?: string
  readonly typing?: boolean
}

export type Picks = ReadonlyMap<string, Picked>

const OTHER = "other"

const TYPED = "typed"

const NONE = ""

const shows = (choice: Choice): boolean =>
  choice.options.length > 1 || choice.level.typed !== undefined

const shownOf = (choice: Choice, picked: Picked | undefined): Target | undefined => {
  if (picked?.id !== undefined) return choice.options.find((target) => target.id === picked.id)
  return (
    choice.options.find((target) => target.default === true) ??
    (choice.options.length === 1 ? choice.options[0] : undefined)
  )
}

const typedFieldOf = (choice: Choice, picked: Picked | undefined) => {
  if (choice.look.typed !== undefined) return choice.look.typed
  if (picked?.typing === true && choice.level.typed !== undefined)
    return { label: choice.look.label, placeholder: choice.level.typed.placeholder }
  return undefined
}

const moreWords = (choice: Choice): string => {
  const left = `and ${choice.optionsMore ?? 0} more not listed`
  if (choice.look.typed !== undefined)
    return `${left}: type one in the ${choice.look.typed.label} field`
  if (choice.level.typed !== undefined) return `${left}: choose ${choice.level.typed.label}`
  return left
}

const optionName = (choice: Choice, target: Target): string =>
  choice.options.filter((other) => other.name === target.name).length > 1 &&
  target.name !== target.id
    ? `${target.name} (${target.id})`
    : target.name

export function formTargets(
  choices: ReadonlyArray<Choice>,
  picks: Picks,
): {
  readonly targets: Readonly<Record<string, string>> | undefined
  readonly typed: Readonly<Record<string, string>> | undefined
  readonly ready: boolean
  readonly key: string
} {
  const listed: Array<readonly [string, string]> = []
  const typed: Array<readonly [string, string]> = []
  const shown: Array<ReadonlyArray<string>> = []
  let ready = true
  for (const choice of choices.filter(shows)) {
    const picked = picks.get(choice.level.name)
    const text = picked?.text?.trim() ?? ""
    const target = shownOf(choice, picked)
    const typing = picked?.typing === true
    if (typedFieldOf(choice, picked) !== undefined && text !== "") {
      typed.push([choice.level.name, text])
      shown.push([choice.level.name, TYPED, text])
      continue
    }
    shown.push([choice.level.name, typing ? OTHER : (target?.id ?? NONE)])
    if (typing && choice.look.typed === undefined) ready = false
    else if (target !== undefined) listed.push([choice.level.name, target.id])
    else if (choice.options.length > 0) ready = false
  }
  return {
    targets: listed.length === 0 ? undefined : Object.fromEntries(listed),
    typed: typed.length === 0 ? undefined : Object.fromEntries(typed),
    ready,
    key: JSON.stringify(shown),
  }
}

export const anyShown = (choices: ReadonlyArray<Choice>): boolean => choices.some(shows)

export function ChoiceRows({
  id,
  choices,
  picks,
  pick,
  reload,
  lookAt,
  focusTyped,
}: {
  readonly id: string
  readonly choices: ReadonlyArray<Choice>
  readonly picks: Picks
  readonly pick: (level: string, picked: Picked) => void
  readonly reload: (() => void) | undefined
  readonly lookAt: ((level: string, id: string) => void) | undefined
  readonly focusTyped: (level: string) => void
}) {
  const shown = choices.filter(shows)
  return shown.map((choice, index) => {
    const { level, look, options } = choice
    const picked = picks.get(level.name)
    const target = shownOf(choice, picked)
    const typing = picked?.typing === true && look.typed === undefined
    const selectId = `${id}-${level.name}-pick`
    const choose = (value: string) => {
      if (value !== OTHER) {
        const listed = options[Number(value)]?.id
        pick(level.name, { id: listed ?? "" })
        if (listed !== undefined) lookAt?.(level.name, listed)
        return
      }
      if (look.typed === undefined) pick(level.name, { ...picked, typing: true })
      else focusTyped(level.name)
    }
    const badges = typing ? undefined : target?.foundIn
    return (
      <div key={level.name} className="auth-choice" data-testid="auth-choice">
        <label htmlFor={selectId}>{`${look.label}:`}</label>
        <select
          id={selectId}
          value={
            typing || (target === undefined && options.length === 0)
              ? OTHER
              : target === undefined
                ? NONE
                : String(options.indexOf(target))
          }
          onChange={(event) => choose(event.currentTarget.value)}
        >
          {typing || target !== undefined || options.length === 0 ? null : (
            <option value={NONE} disabled>
              {`Choose a ${look.label}`}
            </option>
          )}
          {options.map((option, at) => (
            <option key={option.id} value={String(at)}>
              {optionName(choice, option)}
            </option>
          ))}
          {level.typed === undefined ? null : <option value={OTHER}>{level.typed.label}</option>}
        </select>
        {choice.optionsMore === undefined ? null : (
          <span className="auth-more" data-testid="auth-more">
            {moreWords(choice)}
          </span>
        )}
        {badges === undefined || badges.length === 0 ? null : (
          <ul className="auth-badges" aria-label="Found in">
            {badges.map((badge) => (
              <li key={badge}>
                <ScriptText text={badge} />
              </li>
            ))}
          </ul>
        )}
        {index < shown.length - 1 || reload === undefined ? null : (
          <button
            type="button"
            className="auth-reload"
            title="Re-read the CLI's config, refresh trust, and re-check credentials"
            onClick={reload}
          >
            <RefreshCw aria-hidden="true" />
            Reload
          </button>
        )}
      </div>
    )
  })
}

const focusNewField = (box: HTMLDivElement | null) =>
  focusUnlessTypingElsewhere(box?.querySelector("input") ?? null)

export function ChoiceFields({
  id,
  choices,
  picks,
  pick,
  refused,
  fieldRef,
}: {
  readonly id: string
  readonly choices: ReadonlyArray<Choice>
  readonly picks: Picks
  readonly pick: (level: string, picked: Picked) => void
  readonly refused: string | undefined
  readonly fieldRef: (level: string) => (field: HTMLInputElement | null) => void
}) {
  return choices.filter(shows).map((choice) => {
    const picked = picks.get(choice.level.name)
    const field = typedFieldOf(choice, picked)
    if (field === undefined) return null
    const fieldId = `${id}-${choice.level.name}-typed`
    const help = "help" in field ? field.help : undefined
    const describedBy = [
      ...(help === undefined ? [] : [`${fieldId}-help`]),
      ...(refused === undefined ? [] : [`${fieldId}-refused`]),
    ].join(" ")
    return (
      <div
        key={choice.level.name}
        ref={choice.look.typed === undefined ? focusNewField : undefined}
        className="form-field"
      >
        <label htmlFor={fieldId} className="form-label">
          {field.label}
        </label>
        <input
          ref={fieldRef(choice.level.name)}
          id={fieldId}
          type="text"
          value={picked?.text ?? ""}
          maxLength={MAX_TYPED_TARGET}
          spellCheck={false}
          autoComplete="off"
          placeholder={field.placeholder}
          aria-invalid={refused !== undefined}
          aria-describedby={describedBy === "" ? undefined : describedBy}
          onChange={(event) =>
            pick(choice.level.name, { ...picked, text: event.currentTarget.value })
          }
        />
        {help === undefined ? null : (
          <p id={`${fieldId}-help`} className="auth-field-help">
            <CodeMarkdown tree={help} inline />
          </p>
        )}
        {refused === undefined ? null : (
          <p id={`${fieldId}-refused`} className="form-error" data-testid="form-error" role="alert">
            <ScriptText text={providerWords(refused)} />
          </p>
        )}
      </div>
    )
  })
}
