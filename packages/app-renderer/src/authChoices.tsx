/**
 * The levels a sign-in form asks (SignedOut's `choices`), as today's
 * GitAuth asks its host (HostSelect.tsx, PatForm.tsx): above the tabs,
 * "GitLab host:", a select of the targets the engine listed, then the
 * chosen one's badges, where it was found (gh, glab, env), and Reload,
 * which looks for a login again (CheckAgain); in the method's form, above
 * its fields, the block's field for a typed target, as today's GitLab
 * Instance URL, which takes the place of the one picked when it holds
 * text. At a level that takes a typed target, the select's last choice is
 * the level's own ("Other instance…"): it focuses that field, or opens one
 * labelled as the picker is when the block gives none.
 *
 * A level shows when it offers a choice: two targets or more, or one
 * typed. What the person picked is kept by id; once a listing no longer
 * holds it, as after Reload, the first target listed is the one shown and
 * the one sent, never the id the listing dropped.
 */
import { RefreshCw } from "lucide-react"
import { type BlockView, MAX_TYPED_TARGET, providerWords } from "@runbooks/core/protocol"
import { CodeMarkdown } from "./markdown.tsx"
import { ScriptText } from "./scriptText.tsx"

type State = NonNullable<Extract<BlockView, { readonly class: "credential" }>["credential"]>
type Choice = NonNullable<Extract<State, { readonly _tag: "SignedOut" }>["choices"]>[number]
type Target = Choice["options"][number]

/** What the person did at one level: the target they picked, the text they typed, and whether they asked to type one. */
export interface Picked {
  readonly id?: string
  readonly text?: string
  readonly typing?: boolean
}

/** What the person did at each level the form asks, by level name. */
export type Picks = ReadonlyMap<string, Picked>

/** The select's value for the level's own choice, which no target's is: each target's is its index. */
const OTHER = "other"

/** Whether the level offers a choice, so the form shows it. */
const shows = (choice: Choice): boolean =>
  choice.options.length > 1 || choice.level.typed !== undefined

/** The target picked at the level, or the first listed once the listing lacks it. */
const pickedOf = (choice: Choice, picked: Picked | undefined): Target | undefined =>
  choice.options.find((target) => target.id === picked?.id) ?? choice.options[0]

/** The field the form shows at the level for a typed target, if any: the block's, or one the person opened. */
const typedFieldOf = (choice: Choice, picked: Picked | undefined) => {
  if (choice.look.typed !== undefined) return choice.look.typed
  if (picked?.typing === true && choice.level.typed !== undefined)
    return { label: choice.look.label, placeholder: choice.level.typed.placeholder }
  return undefined
}

/** A target as the select lists it: its name, and its id too when another has that name. */
const optionName = (choice: Choice, target: Target): string =>
  choice.options.filter((other) => other.name === target.name).length > 1 &&
  target.name !== target.id
    ? `${target.name} (${target.id})`
    : target.name

/**
 * What a SignIn sends from the form's levels: each shown level's target,
 * the typed text in its place when there is some (`typed` then says the
 * engine checks one); `ready` is false while a field the person opened is
 * empty.
 */
export function formTargets(
  choices: ReadonlyArray<Choice>,
  picks: Picks,
): {
  readonly targets: Readonly<Record<string, string>> | undefined
  readonly typed: boolean
  readonly ready: boolean
} {
  const entries: Array<readonly [string, string]> = []
  let typed = false
  let ready = true
  for (const choice of choices.filter(shows)) {
    const picked = picks.get(choice.level.name)
    const text = picked?.text?.trim() ?? ""
    if (typedFieldOf(choice, picked) !== undefined && text !== "") {
      entries.push([choice.level.name, text])
      typed = true
    } else if (picked?.typing === true && choice.look.typed === undefined) ready = false
    else {
      const target = pickedOf(choice, picked)
      if (target !== undefined) entries.push([choice.level.name, target.id])
    }
  }
  return {
    targets: entries.length === 0 ? undefined : Object.fromEntries(entries),
    typed,
    ready,
  }
}

/** Whether any level the form asks shows, so its picker row carries Reload in place of Check again. */
export const anyShown = (choices: ReadonlyArray<Choice>): boolean => choices.some(shows)

/** The picker rows above the tabs: one per level that shows, the last with Reload. */
export function ChoiceRows({
  id,
  choices,
  picks,
  pick,
  reload,
  focusTyped,
}: {
  readonly id: string
  readonly choices: ReadonlyArray<Choice>
  readonly picks: Picks
  readonly pick: (level: string, picked: Picked) => void
  /** Looks for a login again: CheckAgain. */
  readonly reload: () => void
  /** Focuses the level's typed field. */
  readonly focusTyped: (level: string) => void
}) {
  const shown = choices.filter(shows)
  return shown.map((choice, index) => {
    const { level, look, options } = choice
    const picked = picks.get(level.name)
    const target = pickedOf(choice, picked)
    const typing = picked?.typing === true && look.typed === undefined
    const selectId = `${id}-${level.name}-pick`
    const choose = (value: string) => {
      if (value !== OTHER) {
        // A pick takes the place of what was typed, as today's did.
        pick(level.name, { id: options[Number(value)]?.id ?? "" })
        return
      }
      if (look.typed === undefined) pick(level.name, { ...picked, typing: true })
      else focusTyped(level.name)
    }
    const badges = typing ? undefined : target?.foundIn
    return (
      <div key={level.name} className="auth-choice">
        <label htmlFor={selectId}>{`${look.label}:`}</label>
        <select
          id={selectId}
          value={typing || target === undefined ? OTHER : String(options.indexOf(target))}
          onChange={(event) => choose(event.currentTarget.value)}
        >
          {options.map((option, at) => (
            <option key={option.id} value={String(at)}>
              {optionName(choice, option)}
            </option>
          ))}
          {level.typed === undefined ? null : <option value={OTHER}>{level.typed.label}</option>}
        </select>
        {badges === undefined || badges.length === 0 ? null : (
          <ul className="auth-badges" aria-label="Found in">
            {badges.map((badge) => (
              <li key={badge}>
                <ScriptText text={badge} />
              </li>
            ))}
          </ul>
        )}
        {index < shown.length - 1 ? null : (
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

/**
 * The typed fields in the method's form, above its fields: one per level
 * that shows one, with the block's help, and what the engine said of the
 * text sent, until the person edits it.
 */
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
  /** What the engine said of the typed text last sent, which it did not take. */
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
      <div key={choice.level.name} className="form-field">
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
          // A field the person opened from the select: theirs to type in at once.
          autoFocus={choice.look.typed === undefined}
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
          <p id={`${fieldId}-refused`} className="form-error" role="alert">
            <ScriptText text={providerWords(refused)} />
          </p>
        )}
      </div>
    )
  })
}
