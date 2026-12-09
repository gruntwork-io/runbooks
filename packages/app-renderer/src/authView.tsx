/**
 * The common auth view: every credential block's default view, drawn from
 * the lifecycle state the engine sends (`BlockView.credential`). The tabs
 * and fields are the provider's sign-in methods, from its `describe`
 * answer; the pickers are the targets the engine offers at one level; the
 * card is the `Identity`. Each button sends the action the state takes
 * (`ActOnCredential`), and the engine moves the block. Check again, and
 * the picker's Reload, which sends it too, show only while the engine
 * takes CheckAgain (`BlockView.credentialActions`): a block that looks in
 * no source, signed out, has neither. While detection waits for the block
 * a source names, the engine takes CheckAgain but sends no state, and the
 * view draws nothing. Signed out, a target picked in the form above the
 * tabs is looked at alone (CheckAgain with `targets`), while the engine
 * takes CheckAgain: a switch's form looks at none.
 *
 * The tab the person chose, and what they typed into each tab's fields but
 * a secret, stay while the block is drawn. A sign-in that fails, is
 * cancelled, or expires and is signed out comes back to SignedOut, which
 * draws the tabs anew from them. The engine's `defaultMethod` is the tab
 * until the person chooses one, or once a SignedOut no longer offers theirs.
 * A field the person has not typed in shows its method's default, the one
 * the engine last sent: a block's props fill from forms, so a form's Submit
 * may send another.
 *
 * A Ready block whose state names a level to change (`Ready.change`) has a
 * button beside Sign out, "Change tenant", which sends ChangeTarget for it.
 * The picker that follows marks the target the block has (`current`), and
 * its Cancel goes back to the signed-in block. One whose state names a level
 * to switch (`Ready.switch`), as GitAuth's host, has "Switch host" there
 * too: it draws the sign-in form again (Switching), as a signed-out block
 * has it but for Reload, starting on the target the block has, with the
 * login it keeps on show and a Cancel that goes back to it. A sign-in that
 * fails comes back to the form, with why.
 *
 * A path field (its look's `browse`) has a Browse… beside its box, which
 * asks main for the OS's file dialog and enters the path picked as if it
 * were typed.
 *
 * At a level that takes a typed target (`Level.typed`), its label is the
 * last choice: it opens a field, labelled with the level, to type one the
 * engine does not list, as a self-hosted instance's host. What the engine
 * says of it, the provider's words when it refuses it, shows at the field.
 *
 * Secrets travel one way. A secret field is a password input the page
 * holds nothing of: its value goes into the sign-in action as a Redacted,
 * and the field is emptied once the action is sent. Nothing keeps what is
 * typed into it. No state the engine sends holds a secret, so nothing here
 * shows one.
 *
 * A provider adds a view of its own only for what this one cannot draw.
 *
 * It looks as today's AwsAuth does (AuthTabs.tsx, CredentialsForm.tsx,
 * DetectedCredentialsPrompt.tsx, AuthSuccess.tsx): amber tabs, today's
 * fields, an amber Sign in, a found login in a blue box to confirm with a
 * blue button, "Confirming…" in that box while it is checked, a
 * signed-in card tinted green, warnings in amber, and
 * today's small outline Buttons for the rest (`@runbooks/ui/button`).
 * Signed out, the levels the block's form asks come first, as today's
 * GitAuth's host picker (`authChoices.tsx`), with Reload; without them,
 * Check again is today's blue text button above the tabs
 * (DetectionHint.tsx), after "No existing credentials found." and the
 * block's words for it, or "Sign in below.", when detection found
 * nothing. Each tab has the icon its block
 * gives it, the chosen one opens with the line saying what it does
 * (MethodGuide.tsx's `MethodLead`), each field has its block's
 * placeholder and line of help, a field its block lists values for is
 * today's region picker (`Picker`), the method's questions follow its button
 * as disclosures (`SetupGuide`), and a field the method doesn't need
 * says "(optional)", as today's GoogleAuth and AwsAuth forms do, but not a
 * picker the method fills with a default and that has no row to empty it,
 * as today's AwsAuth Default Region: a picker with one, as GoogleAuth's
 * has, is optional.
 *
 * A field its provider lists choices for is a select, which shows what the
 * sign-in will use: the value the person picked or the block filled in (a
 * row of its own when the provider does not list it), else its first row. An
 * optional field's first row is what an absent field uses, so it is left out
 * of the sign-in until the person picks a row, except a first row the
 * provider lists for none (an empty value), which is sent present and empty
 * as shown.
 */
import { Popover, PopoverContent, PopoverPortal, PopoverTrigger } from "@radix-ui/react-popover"
import { CommandEmpty, CommandInput, CommandItem, CommandList, CommandRoot } from "cmdk"
import { DateTime, Effect, Function, Redacted } from "effect"
import {
  AlertTriangle,
  CheckCircle2,
  CheckIcon,
  ChevronsUpDown,
  CircleDashed,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Loader2,
  MinusCircle,
  XCircle,
} from "lucide-react"
import {
  createElement,
  type FormEvent,
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  type BlockView,
  canSignInWith,
  MAX_FORM_TARGETS,
  MAX_TYPED_TARGET,
  markedOneLine,
  providerWords,
  signInFixes,
  unmetName,
  whyUnreached,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import {
  anyShown,
  ChoiceFields,
  ChoiceRows,
  formTargets,
  type Picked,
  type Picks,
} from "./authChoices.tsx"
import { BlockLink } from "./blockLink.tsx"
import { ICONS } from "./icons.ts"
import { CodeMarkdown, linkTarget } from "./markdown.tsx"
import type { PathBrowse, Picked as PathPicked } from "./pickPath.ts"
import { ScriptText } from "./scriptText.tsx"
import { ValueNote } from "./valueNote.tsx"

/** A credential block's lifecycle state: only a credential block has one. */
type State = NonNullable<Extract<BlockView, { readonly class: "credential" }>["credential"]>
type Identity = Extract<State, { readonly _tag: "Ready" }>["identity"]
type Row = NonNullable<Extract<State, { readonly _tag: "Ready" }>["reach"]>[number]
type Method = Extract<State, { readonly _tag: "SignedOut" }>["methods"][number]
type Action = Extract<ViewRequest, { readonly _tag: "ActOnCredential" }>["action"]
type Choice = NonNullable<Extract<State, { readonly _tag: "SignedOut" }>["choices"]>[number]
/** The text the person typed or picked in each method's fields, by method, then field. */
type Typed = ReadonlyMap<string, ReadonlyMap<string, string>>

export function AuthView({
  state,
  takes,
  act,
  ask,
  pickPath,
  block,
  onPage,
}: {
  readonly state: State | undefined
  /** The actions the engine takes from the block now (`BlockView.credentialActions`). */
  readonly takes: ReadonlyArray<Action["_tag"]>
  readonly act: (request: ViewRequest) => void
  /** As `act`, and gives what to tell the person of the engine's answer, which this view shows itself. */
  readonly ask: (request: ViewRequest) => Effect.Effect<string | undefined>
  /** Shows the OS's dialog for a path field's Browse…, and gives what came of it (`pickPath.ts`). */
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<PathPicked>
  /** The block's own id. */
  readonly block: string | undefined
  /** The ids of the blocks on the page, which a link to one scrolls to. */
  readonly onPage: ReadonlySet<string>
}) {
  const [chosen, choose] = useState<string>()
  const [typed, setTyped] = useState<Typed>(() => new Map())
  const keep = (method: string, field: string, text: string) =>
    setTyped((before) => new Map(before).set(method, new Map(before.get(method)).set(field, text)))
  const send = (action: Action) => act({ _tag: "ActOnCredential", action })
  const formId = useId()
  // What the person picked or typed at each level the form asks, and what the engine said of a typed one.
  const [picks, setPicks] = useState<Picks>(() => new Map())
  const [refused, setRefused] = useState<string>()
  const pick = (level: string, picked: Picked) => {
    setPicks((before) => new Map(before).set(level, picked))
    setRefused(undefined)
  }
  const typedFields = useRef(new Map<string, HTMLInputElement>())
  // The picker of a change takes the focus the Change button had, and gives it back where it closes.
  const picking = state?._tag === "ChoosingTarget" && state.current !== undefined
  const ready = state?._tag === "Ready"
  const wasPicking = useRef(false)
  useEffect(() => {
    if (picking && !wasPicking.current) document.getElementById(`${formId}-picker`)?.focus()
    else if (!picking && wasPicking.current && ready)
      document.getElementById(`${formId}-change`)?.focus()
    wasPicking.current = picking
  }, [picking, ready, formId])
  // A switch's form takes the focus the Switch button had, on the first level it asks, and gives it back where it closes.
  const switchLevel = state?._tag === "Switching" ? state.choices[0]?.level.name : undefined
  const switching = switchLevel !== undefined
  const wasSwitching = useRef(false)
  useEffect(() => {
    if (switching && !wasSwitching.current)
      document.getElementById(`${formId}-${switchLevel}-pick`)?.focus()
    else if (!switching && wasSwitching.current && ready)
      document.getElementById(`${formId}-switch`)?.focus()
    wasSwitching.current = switching
  }, [switching, switchLevel, ready, formId])
  const [seen, setSeen] = useState(state?._tag)
  if (seen !== state?._tag) {
    setSeen(state?._tag)
    // A switch starts on the target the block has, not on one picked before it signed in.
    if (seen === "Ready" && state?._tag === "Switching") {
      setPicks(new Map())
      setRefused(undefined)
    }
  }
  if (state === undefined) return null
  const checksAgain = takes.includes("CheckAgain")
  /** Check again, while the engine takes it. */
  const checkAgain = checksAgain ? [["Check again", { _tag: "CheckAgain" }] as const] : []
  /**
   * A sign-in form: the levels it asks above its tabs, with Reload when
   * `reload` is given, then the tabs. A typed target goes by `ask`, so what
   * the engine says of it shows at its field.
   */
  const signInForm = (
    methods: ReadonlyArray<Method>,
    first: string | undefined,
    choices: ReadonlyArray<Choice>,
    reload: (() => void) | undefined,
    lookAt: ((level: string, id: string) => void) | undefined,
  ) => {
    const form = formTargets(choices, picks)
    const signIn = (action: Action) => {
      if (form.typed === undefined) return send(action)
      Effect.runFork(
        Effect.flatMap(ask({ _tag: "ActOnCredential", action }), (said) =>
          Effect.sync(() => setRefused(said)),
        ),
      )
    }
    return {
      rows: (
        <ChoiceRows
          id={formId}
          choices={choices}
          picks={picks}
          pick={pick}
          reload={reload}
          lookAt={lookAt}
          focusTyped={(level) => typedFields.current.get(level)?.focus()}
        />
      ),
      tabs: (
        <SignIn
          methods={methods}
          first={first}
          chosen={chosen}
          choose={choose}
          typed={typed}
          keep={keep}
          send={signIn}
          pickPath={pickPath}
          levels={{
            fields: (
              <ChoiceFields
                id={formId}
                choices={choices}
                picks={picks}
                pick={pick}
                refused={refused}
                fieldRef={(level) => (field) => {
                  if (field === null) typedFields.current.delete(level)
                  else typedFields.current.set(level, field)
                }}
              />
            ),
            targets: form.targets,
            typed: form.typed,
            ready: form.ready,
            key: form.key,
          }}
        />
      ),
    }
  }
  switch (state._tag) {
    case "Detecting":
      return <p className="block-status">Looking for a login.</p>
    case "Found":
      return (
        <div className="auth-found">
          <p className="block-status">
            <FoundIn source={state.source} block={block} onPage={onPage} /> Use it?
          </p>
          <IdentityCard identity={state.identity} />
          <Buttons
            buttons={[
              ["Use this login", { _tag: "Confirm" }],
              ["Sign in another way", { _tag: "Decline" }],
            ]}
            send={send}
            lead={FILLED}
          />
        </div>
      )
    case "Confirming":
      return (
        <div className="auth-found">
          <p className="block-status">Confirming…</p>
          <IdentityCard identity={state.identity} />
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} />
        </div>
      )
    case "SignedOut": {
      const choices = state.choices ?? []
      // The picker's Reload looks again, as today's GitAuth's did, in place of Check again.
      const reloads = anyShown(choices)
      // A pick looks for a login at what the form then shows at each level, the target picked among them.
      const lookAt = (level: string, id: string) => {
        const { targets } = formTargets(choices, new Map(picks).set(level, { id }))
        if (targets !== undefined) send({ _tag: "CheckAgain", targets })
      }
      const { rows, tabs } = signInForm(
        state.methods,
        state.defaultMethod,
        choices,
        checksAgain ? () => send({ _tag: "CheckAgain" }) : undefined,
        checksAgain ? lookAt : undefined,
      )
      const again = checksAgain && !reloads
      return (
        <>
          {rows}
          {state.lastError === undefined ? null : (
            <p className="form-error" role="alert">
              {"Not signed in: "}
              <ProviderText text={state.lastError.message} />
            </p>
          )}
          {state.lastError?.interaction?.name === undefined ? null : (
            <p className="block-status">
              {"Sign in to "}
              <ProviderText text={state.lastError.interaction.name} />
              {" below."}
            </p>
          )}
          {state.nothingFound !== true && !again ? null : (
            <div className="auth-check-again">
              {state.nothingFound === true ? (
                <span>{`No existing credentials found. ${state.nothingFoundHint ?? "Sign in below."}`}</span>
              ) : null}
              {again ? (
                <button type="button" onClick={() => send({ _tag: "CheckAgain" })}>
                  Check again
                </button>
              ) : null}
            </div>
          )}
          {tabs}
        </>
      )
    }
    case "Switching": {
      // The sign-in form as a signed-out block has it, without Reload, and a pick looks at nothing: the login it has stays.
      const { rows, tabs } = signInForm(
        state.methods,
        state.defaultMethod,
        state.choices,
        undefined,
        undefined,
      )
      const where = state.choices[0]?.look.label
      return (
        <>
          <p className="block-status">
            {where === undefined ? "Sign in again below." : `Sign in at another ${where} below.`}{" "}
            The login you have stays until the new sign-in is accepted.
          </p>
          <IdentityCard identity={state.identity} />
          {rows}
          {state.lastError === undefined ? null : (
            <p className="form-error" role="alert">
              {"Not switched: "}
              <ProviderText text={state.lastError.message} />
            </p>
          )}
          {tabs}
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} />
        </>
      )
    }
    case "SigningIn":
      return (
        <>
          <p className="block-status">Signing in.</p>
          <Prompt url={state.url} code={state.code} waiting={state.waiting} />
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} />
        </>
      )
    case "SigningInTo":
      return (
        <>
          <p className="block-status">
            {"Signing in to "}
            <ScriptText text={signingInTo(state)} oneLine />
            {"."}
          </p>
          <Prompt url={state.url} code={state.code} waiting={state.waiting} />
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} />
        </>
      )
    case "ChoosingTarget":
      return (
        <>
          {state.identity === undefined ? null : <IdentityCard identity={state.identity} />}
          {state.note === undefined ? null : <p className="block-status">{state.note}</p>}
          <Targets
            // A level of its own each time, so nothing typed at one shows at the next.
            key={state.level.name}
            id={`${formId}-picker`}
            state={state}
            send={send}
            ask={(action) => ask({ _tag: "ActOnCredential", action })}
          />
          {state.lastError === undefined ? null : (
            <p className="form-error" role="alert">
              {"Not changed: "}
              <ProviderText text={state.lastError.message} />
            </p>
          )}
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} />
        </>
      )
    case "RequirementNotMet":
      return (
        <>
          <p className="form-error" role="alert">
            {"The login lacks what the block requires: "}
            <ScriptText text={state.unmet.map(unmetWords).join("; ")} />
            {state.unmetMore === undefined ? "" : `, and ${state.unmetMore} more`}.
          </p>
          {state.message === undefined ? null : <ProviderWords text={state.message} />}
          {state.identity === undefined ? null : <IdentityCard identity={state.identity} />}
          <Buttons buttons={[...checkAgain, ["Sign out", { _tag: "SignOut" }]]} send={send} />
        </>
      )
    case "Ready": {
      // A service principal has no user to sign in again.
      const person = state.identity.kind !== "servicePrincipal"
      const signInTo = (state.reach ?? []).flatMap((row) =>
        person && row.id !== undefined && signInFixes(row.status)
          ? [
              [
                `Sign in to ${tenantName(row)}`,
                { _tag: "SignInTo", role: row.role },
                <>
                  {"Sign in to "}
                  <ScriptText text={tenantName(row)} oneLine />
                </>,
              ] as const,
            ]
          : [],
      )
      // A row with a bad ID is the runbook's to fix, not the principal's.
      const cannotSignIn =
        !person &&
        (state.reach ?? []).some(
          (row) => row.status !== "invalid" && whyUnreached(row.status) !== undefined,
        )
      return (
        <>
          <p className="block-status">Signed in.</p>
          <IdentityCard identity={state.identity} />
          {state.reach === undefined ? null : <TenantRows rows={state.reach} onPage={onPage} />}
          {cannotSignIn ? (
            <p className="block-status">
              A service principal can&apos;t sign in to another tenant here. Give it access to the
              tenants it needs, then Check again.
            </p>
          ) : null}
          <Buttons
            buttons={[
              ...signInTo,
              ...(state.reach === undefined || state.reach.length === 0 ? [] : checkAgain),
              ...(state.change === undefined
                ? []
                : [
                    [
                      `Change ${inSentence(state.change.label)}`,
                      { _tag: "ChangeTarget", level: state.change.level },
                    ] as const,
                  ]),
              ...(state.switch === undefined
                ? []
                : [
                    [
                      `Switch ${inSentence(state.switch.label)}`,
                      { _tag: "Switch", level: state.switch.level },
                    ] as const,
                  ]),
              ["Sign out", { _tag: "SignOut" }],
            ]}
            {...(state.change === undefined && state.switch === undefined
              ? {}
              : {
                  ids: {
                    ...(state.change === undefined
                      ? {}
                      : { [`Change ${inSentence(state.change.label)}`]: `${formId}-change` }),
                    ...(state.switch === undefined
                      ? {}
                      : { [`Switch ${inSentence(state.switch.label)}`]: `${formId}-switch` }),
                  },
                })}
            send={send}
          />
        </>
      )
    }
    case "Expired":
      return (
        <>
          <p className="form-error" role="alert">
            The login has expired or is about to. Sign out, then sign in again.
          </p>
          <IdentityCard identity={state.identity} />
          <Buttons buttons={[...checkAgain, ["Sign out", { _tag: "SignOut" }]]} send={send} />
        </>
      )
    case "Unavailable":
      return (
        <>
          <p className="form-error" role="alert">
            {"Can't sign in: "}
            <ProviderText text={state.error.message} />
          </p>
          {state.error.tool === undefined ? null : (
            <ToolLink name={state.error.tool.name} url={state.error.tool.installUrl} />
          )}
          {checksAgain ? <Buttons buttons={checkAgain} send={send} /> : null}
        </>
      )
    default: {
      const unhandled: never = state
      throw new Error(`The auth view has no view of the state ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * Where a login was found, in words. The engine's source is `env`, a
 * block's id for the outputs it read (the block's own, for the login it
 * had before), or the name of a source the provider looks in itself, as
 * `cli`. An `env` source under a prefix is `env` too.
 */
function FoundIn({
  source,
  block,
  onPage,
}: {
  readonly source: string
  readonly block: string | undefined
  readonly onPage: ReadonlySet<string>
}) {
  if (source === "env") return "Found a login in the environment Runbooks started in."
  if (source === block) return "Found the login this block had before."
  if (onPage.has(source))
    return (
      <>
        {"Found a login in the outputs of "}
        <BlockLink block={source} onPage={onPage} />.
      </>
    )
  return `Found a login in the ${source} source.`
}

/**
 * The filled button of every sign-in block, to sign in or to use a login it
 * found: today's blue (DetectedCredentialsPrompt.tsx, and GoogleAuth's,
 * AzureAuth's and GitAuth's sign-in), with the text colour that reads on it
 * at 4.5:1 light and dark, where today's white reads at 2.68:1 in dark
 * (theme.test.ts). Its fill stays on hover, where today's lightens, which
 * would read at 4.14:1 in light; a deeper shadow says it is under the pointer.
 */
const FILLED = "bg-info text-info-foreground hover:bg-info hover:shadow-md"

/**
 * A row of buttons, each sending its action: today's small outline
 * Buttons, the first a filled one in `lead`'s colours when given.
 */
function Buttons({
  buttons,
  send,
  lead,
  last,
  current,
  ids,
}: {
  /** Each button's label, its action, and what to draw in place of the label's text, such as text with marks in it. */
  readonly buttons: ReadonlyArray<readonly [string, Action, ReactNode?]>
  readonly send: (action: Action) => void
  /** The element id of the button with a label, for one the view moves the focus to. */
  readonly ids?: Readonly<Record<string, string>>
  readonly lead?: string
  /** A button of the caller's own after them, in the same row. */
  readonly last?: ReactNode
  /** The label of the button that is what the block has now: marked as the current one. */
  readonly current?: string | undefined
}) {
  return (
    <div className="block-actions">
      {buttons.map(([label, action, shown], index) => (
        <Button
          key={label}
          id={ids?.[label]}
          type="button"
          size="sm"
          {...(index === 0 && lead !== undefined
            ? { variant: "default", className: lead }
            : { variant: "outline" })}
          aria-current={label === current ? "true" : undefined}
          onClick={() => send(action)}
        >
          {shown ?? label}
          {label === current ? (
            <>
              {" "}
              <span className="auth-current">current</span>
            </>
          ) : null}
        </Button>
      ))}
      {last}
    </div>
  )
}

/** A level offering more targets than this has a search, which narrows them by name or id. */
const SEARCH_FROM = 8

/** Whether `target`'s name or id holds `query`, as typed: any case, no surrounding space. */
const matchesQuery = (target: { readonly id: string; readonly name: string }, query: string) => {
  const wanted = query.trim().toLowerCase()
  return (
    wanted === "" ||
    target.name.toLowerCase().includes(wanted) ||
    target.id.toLowerCase().includes(wanted)
  )
}

/**
 * The targets the engine offers at one level, a button each, None at an
 * optional level, and last, at a level that takes a typed target, its
 * label, which opens a field to type one in. A level offering more than
 * `SEARCH_FROM` has a search above them, which narrows them by name or id
 * as today's SSO account and role pickers did, and the buttons drawn are
 * at most `MAX_FORM_TARGETS`, with a line saying how many more match. What the engine answers for a
 * typed one shows at the field until the person edits it, and nothing once
 * it takes it: the block moves on. Escape closes the field.
 */
function Targets({
  id: groupId,
  state,
  send,
  ask,
}: {
  /** The group's id, which the view moves the focus to when a change opens it. */
  readonly id: string
  readonly state: Extract<State, { readonly _tag: "ChoosingTarget" }>
  readonly send: (action: Action) => void
  readonly ask: (action: Action) => Effect.Effect<string | undefined>
}) {
  const id = useId()
  const opener = useRef<HTMLButtonElement>(null)
  const [typing, setTyping] = useState(false)
  const [refused, setRefused] = useState<string>()
  const [query, setQuery] = useState("")
  const { level } = state
  const matching = state.options.filter((target) => matchesQuery(target, query))
  const searchable = state.options.length > SEARCH_FROM
  // What the block has at this level now, when the person is changing it: its option, or None.
  const held =
    state.current === undefined || state.current === null
      ? undefined
      : state.options.find((target) => target.id === state.current)
  const current = state.current === null ? "None" : held && targetName(held)
  const choose = (target: string | null): Action => ({
    _tag: "ChooseTarget",
    level: level.name,
    id: target,
  })
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const control = event.currentTarget.elements.namedItem("typed")
    if (control === null || !("value" in control)) return
    Effect.runFork(
      Effect.flatMap(ask(choose(control.value)), (said) => Effect.sync(() => setRefused(said))),
    )
  }
  const closeOnEscape = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Escape") return
    setTyping(false)
    setRefused(undefined)
    opener.current?.focus()
  }
  return (
    <div
      id={groupId}
      tabIndex={-1}
      role="group"
      aria-label={`Choose the ${level.label}`}
      className="auth-targets"
    >
      <p className="form-label">{`Choose the ${level.label}:`}</p>
      {searchable ? (
        <input
          type="search"
          className="auth-search"
          aria-label={`Search the ${level.label}`}
          placeholder={`Search the ${level.label}…`}
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      ) : null}
      {searchable && matching.length === 0 ? (
        <p className="auth-more">{`No ${level.label} matches "${query.trim()}".`}</p>
      ) : null}
      <Buttons
        buttons={[
          ...matching
            .slice(0, MAX_FORM_TARGETS)
            .map(
              (target) =>
                [
                  targetName(target),
                  choose(target.id),
                  <ScriptText key={target.id} text={targetName(target)} oneLine />,
                ] as const,
            ),
          ...(level.optional === true ? [["None", choose(null)] as const] : []),
        ]}
        send={send}
        current={current}
        last={
          level.typed === undefined ? null : (
            <Button
              ref={opener}
              type="button"
              size="sm"
              variant="outline"
              aria-expanded={typing}
              aria-controls={typing ? `${id}-typed` : undefined}
              onClick={() => setTyping(true)}
            >
              {level.typed.label}
            </Button>
          )
        }
      />
      {matching.length > MAX_FORM_TARGETS ? (
        <p className="auth-more">{`and ${matching.length - MAX_FORM_TARGETS} more: type to find one`}</p>
      ) : null}
      {state.needsSignIn === undefined ? null : (
        <div className="auth-needs-sign-in">
          <p className="form-error" role="alert">
            <ProviderText text={state.needsSignIn.name} />
            {" needs you to sign in again."}
          </p>
          {state.needsSignIn.message === undefined ? null : (
            <ProviderWords text={state.needsSignIn.message} />
          )}
          <Buttons
            buttons={[
              [
                `Sign in to ${state.needsSignIn.name}`,
                { _tag: "SignInTo", level: level.name, id: state.needsSignIn.id },
                <>
                  {"Sign in to "}
                  <ScriptText text={state.needsSignIn.name} oneLine />
                </>,
              ],
            ]}
            send={send}
            lead={FILLED}
          />
        </div>
      )}
      {level.typed === undefined || !typing ? null : (
        <form
          id={`${id}-typed`}
          className="form auth-form"
          onSubmit={submit}
          onKeyDown={closeOnEscape}
        >
          <div className="form-field">
            <label htmlFor={`${id}-field`} className="form-label">
              {level.label}
            </label>
            <input
              id={`${id}-field`}
              name="typed"
              type="text"
              required
              maxLength={MAX_TYPED_TARGET}
              autoFocus
              spellCheck={false}
              autoComplete="off"
              placeholder={level.typed.placeholder}
              aria-invalid={refused !== undefined}
              aria-describedby={refused === undefined ? undefined : `${id}-refused`}
              onChange={() => setRefused(undefined)}
            />
            {refused === undefined ? null : (
              <p id={`${id}-refused`} className="form-error" role="alert">
                <ProviderText text={refused} />
              </p>
            )}
          </div>
          <div className="block-actions">
            <Button type="submit" size="sm">
              Use
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

/**
 * The levels a method's form asks (`authChoices.tsx`): their fields, the
 * targets a SignIn sends and the text it typed, whether it can, and what
 * the levels show, which the token typed is bound to.
 */
interface FormLevels {
  readonly fields: ReactNode
  readonly targets: Readonly<Record<string, string>> | undefined
  readonly typed: Readonly<Record<string, string>> | undefined
  readonly ready: boolean
  readonly key: string
}

/** One tab per sign-in method, and the chosen one's form. */
function SignIn({
  methods,
  first,
  chosen,
  choose,
  typed,
  keep,
  send,
  pickPath,
  levels,
}: {
  readonly methods: ReadonlyArray<Method>
  readonly first: string | undefined
  readonly chosen: string | undefined
  readonly choose: (method: string) => void
  readonly typed: Typed
  readonly keep: (method: string, field: string, text: string) => void
  readonly send: (action: Action) => void
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<PathPicked>
  readonly levels: FormLevels
}) {
  const id = useId()
  const method =
    methods.find((offered) => offered.name === chosen) ??
    methods.find((offered) => offered.name === first) ??
    methods[0]
  if (method === undefined) return null
  return (
    <>
      <div role="tablist" aria-label="Sign-in methods" className="auth-tabs">
        {methods.map((offered) => (
          <button
            key={offered.name}
            type="button"
            role="tab"
            id={`${id}-${offered.name}`}
            aria-selected={offered.name === method.name}
            onClick={() => choose(offered.name)}
          >
            {offered.look?.icon === undefined
              ? null
              : createElement(ICONS[offered.look.icon], { "aria-hidden": "true" })}
            {offered.label}
          </button>
        ))}
      </div>
      <MethodForm
        // A form per method, so a field another tab left is not sent with this one.
        key={method.name}
        id={id}
        method={method}
        typed={typed.get(method.name)}
        keep={(field, text) => keep(method.name, field, text)}
        send={send}
        pickPath={pickPath}
        levels={levels}
      />
    </>
  )
}

/**
 * A method's fields and its button, which is off until each required
 * field, and one field of each `oneOf` group, holds a value: one the
 * person typed, or the block's default. Of a secret field it knows only
 * whether it holds one, which it forgets once the sign-in is sent.
 */
function MethodForm({
  id,
  method,
  typed,
  keep,
  send,
  pickPath,
  levels,
}: {
  readonly id: string
  readonly method: Method
  /** What the person typed or picked in the method's fields, by field. */
  readonly typed: ReadonlyMap<string, string> | undefined
  readonly keep: (field: string, text: string) => void
  readonly send: (action: Action) => void
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<PathPicked>
  /** The levels the form asks, above its fields: their targets go with the sign-in. */
  readonly levels: FormLevels
}) {
  const [secrets, setSecrets] = useState<ReadonlySet<string>>(() => new Set())
  // How many sign-ins the form sent: each draws its secret fields anew, empty and hidden.
  const [sent, setSent] = useState(0)
  // What the levels showed when the secret fields were last drawn. A token typed while
  // one target was shown is not sent to another: a change of what shows draws them anew.
  const [shownFor, setShownFor] = useState(levels.key)
  if (shownFor !== levels.key) {
    setShownFor(levels.key)
    setSecrets(new Set())
    setSent((before) => before + 1)
  }
  const shown = (field: Method["fields"][number]): string | undefined =>
    field.secret
      ? undefined
      : (typed?.get(field.name) ??
        (Object.hasOwn(method.defaults, field.name) ? method.defaults[field.name] : undefined))
  const holds = (field: Method["fields"][number] | undefined): boolean => {
    if (field === undefined) return false
    if (field.secret) return secrets.has(field.name)
    const held = shown(field)
    // A required field's select shows its first choice, which the sign-in uses until another is picked.
    if (held === undefined) return field.required && (field.choices?.[0]?.value ?? "") !== ""
    return held !== ""
  }
  const fieldNamed = (name: string) => method.fields.find((field) => field.name === name)
  // Why a method can't be used, or, for one that can, what its provider says is not set up yet.
  const unusable = canSignInWith(method) ? undefined : method.unavailable
  const note = canSignInWith(method) ? method.unavailable : undefined
  const ready =
    levels.ready &&
    method.fields.every((field) => !field.required || holds(field)) &&
    (method.oneOf ?? []).every((group) => group.some((name) => holds(fieldNamed(name))))
  /**
   * Whether the person emptied the field with its picker's row that
   * empties it. It signs in present and empty, which says "none", where a
   * field left out says nothing and a blank text box is left out.
   */
  const emptied = (field: Method["fields"][number]): boolean =>
    !field.secret &&
    typed?.get(field.name) === "" &&
    method.look !== undefined &&
    Object.hasOwn(method.look.fields, field.name) &&
    method.look.fields[field.name]?.picker !== undefined
  /**
   * Whether the field's control gives the sign-in a value. A select shows
   * its first row until one is picked or the block fills one in, and what it
   * shows is what the sign-in uses. A row the provider lists for none, which
   * the select shows, signs in present and empty. Another row signs in once
   * it is picked or filled in, or when the field needs one: an optional
   * field's first row is what an absent field uses, and says it by being left
   * out.
   */
  const gives = (field: Method["fields"][number], control: { readonly value: string }): boolean => {
    if (field.choices === undefined || field.secret) return control.value !== "" || emptied(field)
    if (control.value === "") return field.choices.some((choice) => choice.value === "")
    return field.required || shown(field) !== undefined
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    // Entries, not assignment: a provider may name a field `__proto__`.
    const fields: Array<readonly [string, Redacted.Redacted<string>]> = []
    for (const field of method.fields) {
      const control = event.currentTarget.elements.namedItem(field.name)
      if (control === null || !("value" in control)) continue
      if (gives(field, control)) fields.push([field.name, Redacted.make(control.value)])
    }
    setSecrets(new Set())
    // The page keeps no secret once it is sent, and shows none typed after.
    setSent((before) => before + 1)
    send({
      _tag: "SignIn",
      method: method.name,
      fields: Object.fromEntries(fields),
      ...(levels.targets === undefined ? {} : { targets: levels.targets }),
      ...(levels.typed === undefined ? {} : { typed: levels.typed }),
    })
  }
  const holdsSecret = (name: string, holding: boolean) =>
    setSecrets((before) => {
      if (before.has(name) === holding) return before
      const next = new Set(before)
      if (holding) next.add(name)
      else next.delete(name)
      return next
    })
  return (
    <form
      role="tabpanel"
      aria-labelledby={`${id}-${method.name}`}
      className="form auth-form"
      onSubmit={submit}
    >
      {method.look?.description === undefined ? null : (
        <p className="auth-lead">
          <CodeMarkdown tree={method.look.description} inline />
        </p>
      )}
      {note === undefined ? null : (
        <p className="auth-provider-words" role="note">
          <ProviderText text={note.message} />
        </p>
      )}
      {levels.fields}
      {method.fields.map((field) => {
        const fallback = Object.hasOwn(method.defaults, field.name)
          ? method.defaults[field.name]
          : undefined
        const look =
          method.look !== undefined && Object.hasOwn(method.look.fields, field.name)
            ? method.look.fields[field.name]
            : undefined
        return (
          <Field
            // A control takes its value once, so a new default draws a new one, as a send does a secret's.
            key={JSON.stringify([field.name, fallback ?? null, field.secret ? sent : 0])}
            id={`${id}-${method.name}-${field.name}`}
            field={field}
            optional={
              !field.required &&
              !(method.oneOf ?? []).some((group) => group.includes(field.name)) &&
              (look?.picker === undefined ||
                fallback === undefined ||
                look.picker.none !== undefined)
            }
            value={shown(field)}
            fallback={fallback}
            look={look}
            pickPath={pickPath}
            keep={(text) =>
              field.secret ? holdsSecret(field.name, text !== "") : keep(field.name, text)
            }
          />
        )
      })}
      {(method.oneOf ?? []).map((group) => (
        <p
          key={group.join()}
          className="form-description"
        >{`Give one of: ${group.map((name) => labelOf(method, name)).join(", ")}.`}</p>
      ))}
      {unusable === undefined ? (
        <div className="block-actions">
          <Button type="submit" className={FILLED} disabled={!ready}>
            {method.look?.submit ?? "Authenticate"}
          </Button>
        </div>
      ) : (
        <p className="form-error">
          {`${method.label} can't be used: `}
          <ProviderText text={unusable.message} />
        </p>
      )}
      {method.look === undefined || method.look.help.length === 0 ? null : (
        <div className="auth-helps">
          {method.look.help.map(({ question, answer }) => (
            <details key={question} className="auth-help">
              <summary>{question}</summary>
              <div>
                <CodeMarkdown tree={answer} />
              </div>
            </details>
          ))}
        </div>
      )}
    </form>
  )
}

/**
 * The rows of a field's select: a row for the block's value that its
 * choices lack, which the provider answers for when the sign-in uses it; a
 * None row where the field may be left out and no choice is empty; then its
 * choices. The first is what the closed select shows until a row is picked.
 * A select draws an option as plain text, so its label is written with each
 * invisible character as its mark (`markedOneLine`) where it is drawn; its
 * value, which a sign-in sends, is as it is.
 */
const selectRows = (
  field: Method["fields"][number],
  fallback: string | undefined,
): ReadonlyArray<{ readonly value: string; readonly label: string }> => {
  const choices = field.choices ?? []
  const unlisted =
    fallback !== undefined &&
    fallback !== "" &&
    !choices.some((choice) => choice.value === fallback)
      ? [{ value: fallback, label: fallback }]
      : []
  const none =
    field.required || choices.some((choice) => choice.value === "")
      ? []
      : [{ value: "", label: "None" }]
  return [...unlisted, ...none, ...choices]
}

function Field({
  id,
  field,
  optional,
  value,
  fallback,
  look,
  pickPath,
  keep,
}: {
  readonly id: string
  readonly field: Method["fields"][number]
  /** Whether the method signs in without it: not required, and in no `oneOf` group. */
  readonly optional: boolean
  readonly value: string | undefined
  /** What its block fills it in with, which a select keeps a row for though the provider doesn't list it. */
  readonly fallback: string | undefined
  /** Its placeholder and the line of help under it, as its block gives them. */
  readonly look: NonNullable<Method["look"]>["fields"][string] | undefined
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<PathPicked>
  /** Keeps what the person typed or picked; of a secret field, the caller keeps only whether it holds a value. */
  readonly keep: (text: string) => void
}) {
  const box = useRef<HTMLInputElement>(null)
  // While the dialog shows, and why the last Browse… brought no path.
  const [picking, setPicking] = useState(false)
  const [notPicked, setNotPicked] = useState<string>()
  const label = (
    <label htmlFor={id} className="form-label">
      {field.label}
      {field.required ? <span className="form-required">*</span> : null}
      {optional ? (
        <>
          {" "}
          <span className="form-optional">(optional)</span>
        </>
      ) : null}
    </label>
  )
  const rows = selectRows(field, fallback)
  const browse = look?.browse
  // A pick is entered as if typed: the box holds it, and the sign-in sends it.
  const browseFor = (asked: PathBrowse) => {
    setNotPicked(undefined)
    setPicking(true)
    Effect.runFork(
      pickPath(asked).pipe(
        Effect.flatMap((picked) =>
          Effect.sync(() => {
            switch (picked._tag) {
              case "Picked":
                if (box.current !== null) box.current.value = picked.text
                keep(picked.text)
                return
              case "Cancelled":
                return
              case "Failed":
                setNotPicked(picked.said)
                return
              default:
                Function.absurd<void>(picked)
            }
          }),
        ),
        Effect.ensuring(Effect.sync(() => setPicking(false))),
      ),
    )
  }
  const helpId = look?.help === undefined ? undefined : `${id}-help`
  const help =
    look?.help === undefined ? null : (
      <p id={helpId} className="auth-field-help">
        <CodeMarkdown tree={look.help} inline />
      </p>
    )
  if (field.secret)
    return (
      <SecretField
        id={id}
        field={field}
        label={label}
        help={help}
        helpId={helpId}
        look={look}
        keep={keep}
      />
    )
  return (
    <div className="form-field">
      {label}
      {field.choices !== undefined ? (
        <select
          id={id}
          name={field.name}
          defaultValue={value ?? rows[0]?.value ?? ""}
          aria-describedby={helpId}
          onChange={(event) => keep(event.currentTarget.value)}
        >
          {rows.map((row) => (
            <option key={row.value} value={row.value}>
              {markedOneLine(row.label)}
            </option>
          ))}
        </select>
      ) : look?.picker !== undefined ? (
        <Picker
          id={id}
          field={field}
          picker={look.picker}
          value={value}
          placeholder={look.placeholder}
          describedBy={helpId}
          keep={keep}
        />
      ) : (
        <div className={browse === undefined ? undefined : "form-browse"}>
          <input
            ref={box}
            id={id}
            name={field.name}
            type="text"
            defaultValue={value}
            spellCheck={false}
            placeholder={look?.placeholder}
            aria-describedby={helpId}
            onChange={(event) => keep(event.currentTarget.value)}
          />
          {browse === undefined ? null : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={`Browse for ${markedOneLine(field.label)}`}
              disabled={picking}
              onClick={() => browseFor(browse)}
            >
              <FolderOpen aria-hidden="true" className="mr-1 size-4" />
              Browse…
            </Button>
          )}
        </div>
      )}
      {notPicked === undefined ? null : (
        <p className="form-error" role="alert">
          <ScriptText text={notPicked} />
        </p>
      )}
      {/* What the block was given to start the box with: a sign-in's own words, not typed here. */}
      {field.choices === undefined ? <ValueNote value={value} /> : null}
      {help}
    </div>
  )
}

/**
 * A field's picker (its look's `picker`), as today's AwsAuth and
 * GoogleAuth pick a Default Region (DefaultRegionPicker.tsx,
 * RegionPicker.tsx): a box showing the value picked, beside its name when
 * the picker lists it, or the field's placeholder while it holds none. It
 * opens a search over the values and their names, with a check by the one
 * picked. Once a value is picked, a picker whose look has a row that empties
 * it offers it, whatever the method fills in: a sign-in then holds the field
 * present and empty, which a provider may read as "none". The value picked
 * goes into the sign-in through an input of the field's name, as a typed one
 * does.
 *
 * The popover is not modal, as the form's choices' (formView.tsx's
 * ChoicesControl): a modal one locks the page's scroll with a `<style>`
 * element, which the CSP refuses.
 */
function Picker({
  id,
  field,
  picker,
  value,
  placeholder,
  describedBy,
  keep,
}: {
  readonly id: string
  readonly field: Method["fields"][number]
  readonly picker: NonNullable<NonNullable<Method["look"]>["fields"][string]["picker"]>
  readonly value: string | undefined
  readonly placeholder: string | undefined
  readonly describedBy: string | undefined
  readonly keep: (text: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [picked, setPicked] = useState(value ?? "")
  const pick = (next: string) => {
    setPicked(next)
    keep(next)
    setOpen(false)
    setSearch("")
  }
  const named = picker.choices.find((choice) => choice.value === picked)
  return (
    <>
      <input type="hidden" name={field.name} value={picked} />
      <Popover
        open={open}
        onOpenChange={(opened) => {
          setOpen(opened)
          if (!opened) setSearch("")
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            id={id}
            role="combobox"
            aria-describedby={describedBy}
            className="form-choices-picker"
          >
            {picked === "" ? (
              <span className="auth-picker-empty">{placeholder}</span>
            ) : (
              <span className="auth-picker-picked">
                <span className="auth-picker-value">
                  <ScriptText text={picked} oneLine />
                </span>
                {named === undefined ? null : (
                  <span>
                    <ScriptText text={named.label} oneLine />
                  </span>
                )}
              </span>
            )}
            <ChevronsUpDown aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverContent
            className="form-choices-popover auth-picker-popover"
            align="start"
            sideOffset={4}
            aria-label={field.label}
          >
            <CommandRoot label={`Search ${field.label}`}>
              <CommandInput placeholder={picker.search} value={search} onValueChange={setSearch} />
              {/*
                A list for each search. cmdk sorts its rows when the search changes,
                before the rows that now match are in the page, so a query that
                brings rows back at once, as a paste does, left the first row the one
                that was first before. A list drawn afresh registers its rows after
                the change, and cmdk sorts again and selects the first then.
              */}
              <CommandList key={search} label={field.label}>
                <CommandEmpty>{picker.noMatch}</CommandEmpty>
                {picked === "" || picker.none === undefined ? null : (
                  <CommandItem value={picker.none} aria-checked={false} onSelect={() => pick("")}>
                    <CheckIcon aria-hidden="true" className="auth-picker-check" />
                    <span className="auth-picker-none">{picker.none}</span>
                  </CommandItem>
                )}
                {picker.choices.map((choice) => (
                  <CommandItem
                    key={choice.value}
                    value={choice.value}
                    keywords={[choice.label]}
                    aria-label={markedOneLine(`${choice.value} ${choice.label}`)}
                    aria-checked={choice.value === picked}
                    onSelect={() => pick(choice.value)}
                  >
                    <CheckIcon aria-hidden="true" className="auth-picker-check" />
                    <span className="auth-picker-value">
                      <ScriptText text={choice.value} oneLine />
                    </span>
                    <span className="auth-picker-label">
                      <ScriptText text={choice.label} oneLine />
                    </span>
                  </CommandItem>
                ))}
              </CommandList>
            </CommandRoot>
          </PopoverContent>
        </PopoverPortal>
      </Popover>
    </>
  )
}

/**
 * A secret field: a password box, and today's eye button beside it, a
 * toggle that shows what was typed while the person asks and hides it
 * again. The box keeps what was typed; the page keeps nothing of it, and
 * a send draws the field anew, hidden (`MethodForm`).
 */
function SecretField({
  id,
  field,
  label,
  help,
  helpId,
  look,
  keep,
}: {
  readonly id: string
  readonly field: Method["fields"][number]
  readonly label: ReactNode
  readonly help: ReactNode
  readonly helpId: string | undefined
  readonly look: NonNullable<Method["look"]>["fields"][string] | undefined
  readonly keep: (text: string) => void
}) {
  const [shown, setShown] = useState(false)
  const Icon = shown ? EyeOff : Eye
  return (
    <div className="form-field">
      {label}
      <div className="auth-secret">
        <input
          id={id}
          name={field.name}
          type={shown ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          placeholder={look?.placeholder}
          aria-describedby={helpId}
          onChange={(event) => keep(event.currentTarget.value)}
        />
        <button
          type="button"
          // A toggle keeps its name and says whether it is on (WAI-ARIA's button pattern).
          aria-label={`Show ${field.label}`}
          aria-pressed={shown}
          onClick={() => setShown(!shown)}
        >
          <Icon aria-hidden="true" />
        </button>
      </div>
      {help}
    </div>
  )
}

/** What a sign-in shows the person: the page to open, the code to give it, and that it waits. */
function Prompt({
  url,
  code,
  waiting,
}: {
  readonly url: string | undefined
  readonly code: string | undefined
  readonly waiting: boolean
}) {
  const target = url === undefined ? undefined : linkTarget(url)
  return (
    <>
      {url === undefined ? null : target === undefined ? (
        <p>
          {"Open "}
          <ScriptText text={url} oneLine />
          {" in your browser."}
        </p>
      ) : (
        <p>
          <a href={target}>Open the sign-in page</a>
        </p>
      )}
      {code === undefined ? null : (
        <p>
          {"Code: "}
          <code>
            <ScriptText text={code} oneLine />
          </code>
        </p>
      )}
      {waiting ? <p className="block-status">Waiting for you to finish signing in.</p> : null}
    </>
  )
}

/** How each status of a row reads, with the icon and colour it has. */
const ROW_STATUS = {
  reachable: { words: "Ready", icon: CheckCircle2, tone: "text-success" },
  needsMfa: { words: "Needs MFA", icon: KeyRound, tone: "text-warning" },
  needsSignIn: { words: "Needs sign-in", icon: KeyRound, tone: "text-warning" },
  noAccess: { words: "No access", icon: XCircle, tone: "text-destructive" },
  unknown: { words: "Couldn't check", icon: AlertTriangle, tone: "text-warning" },
  pending: { words: "Pending", icon: CircleDashed, tone: "text-muted-foreground" },
  notNeeded: { words: "Not needed", icon: MinusCircle, tone: "text-muted-foreground" },
  unchecked: { words: "Checking…", icon: Loader2, tone: "text-info" },
  invalid: { words: "Bad ID", icon: XCircle, tone: "text-destructive" },
} satisfies Record<Row["status"], { words: string; icon: typeof CheckCircle2; tone: string }>

/** How a row names its tenant: its name, else its id, else what the role is for. */
const tenantName = (row: Row): string => row.name ?? row.id ?? row.label ?? row.role

/** The target a sign-in to one more is for, as a sentence names it. */
const signingInTo = (state: Extract<State, { readonly _tag: "SigningInTo" }>): string =>
  state.purpose._tag === "Role"
    ? tenantOfRole(state.reach, state.purpose.role)
    : state.purpose.target.name

/** The tenant of the role `role` in `rows`, as a sentence names it: by its name, else the role. */
const tenantOfRole = (rows: ReadonlyArray<Row> | undefined, role: string): string => {
  const row = rows?.find((candidate) => candidate.role === role)
  return row === undefined ? role : tenantName(row)
}

/**
 * The roles a block lists (`Reach`), one row each: what the role is for,
 * its tenant by name and id, how it stands, when the runbook needs it, and
 * why when it is not reachable. A role whose id waits for a block on the
 * page links to it.
 */
function TenantRows({
  rows,
  onPage,
}: {
  readonly rows: ReadonlyArray<Row>
  readonly onPage: ReadonlySet<string>
}) {
  return (
    <ul className="auth-tenants" aria-label="Tenants this runbook uses">
      {rows.map((row) => {
        const { words, icon: Icon, tone } = ROW_STATUS[row.status]
        const pending = row.pendingOn ?? []
        return (
          <li key={row.role} data-status={row.status}>
            <Icon
              className={`auth-tenant-icon ${tone}${row.status === "unchecked" ? " animate-spin" : ""}`}
              aria-hidden="true"
            />
            <div>
              <p className="auth-tenant-line">
                <span className="auth-tenant-role">
                  <ScriptText text={row.label ?? row.role} oneLine />
                </span>
                {row.id === undefined ? null : (
                  <span>
                    <ScriptText
                      text={
                        row.name === undefined ? row.id : targetName({ id: row.id, name: row.name })
                      }
                      oneLine
                    />
                  </span>
                )}
                <span className={`auth-tenant-status ${tone}`}>
                  {row.status === "pending" && pending.length > 0 ? (
                    <>
                      {"Pending: set by "}
                      {pending.map((block, index) => (
                        <Fragment key={block}>
                          {index === 0 ? null : ", "}
                          <BlockLink block={block} onPage={onPage} />
                        </Fragment>
                      ))}
                    </>
                  ) : (
                    words
                  )}
                </span>
              </p>
              {row.when === undefined ? null : (
                <p className="auth-tenant-when">{`Needed when ${row.when}`}</p>
              )}
              {row.message === undefined || row.status === "reachable" ? null : (
                <p className="auth-tenant-message">
                  <ProviderText text={row.message} />
                </p>
              )}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

/** Who signed in, what is selected at each level, and when it expires. */
function IdentityCard({ identity }: { readonly identity: Identity }) {
  return (
    <>
      <dl className="auth-identity" aria-label="Signed in as">
        <dt>signed in as</dt>
        <dd>
          <ScriptText text={identity.principal} oneLine />
        </dd>
        {Object.entries(identity.targets).map(([level, target]) => (
          <Fragment key={level}>
            <dt>{level}</dt>
            <dd>{target === null ? "none" : <ScriptText text={targetName(target)} oneLine />}</dd>
          </Fragment>
        ))}
        {identity.expiresAt === undefined ? null : (
          <>
            <dt>expires</dt>
            <dd>{DateTime.formatIso(identity.expiresAt)}</dd>
          </>
        )}
      </dl>
      {(identity.warnings ?? []).map((warning) => (
        <p key={warning.message} className="auth-warning">
          <AlertTriangle aria-hidden="true" />
          <span>
            <ScriptText text={warning.message} oneLine />
          </span>
        </p>
      ))}
    </>
  )
}

/**
 * The tool a provider needs and where to get it, as the provider names
 * them: each one line, marked and cut as a provider's words are
 * (`ProviderText`), the address a link only when it is a web page.
 */
function ToolLink({ name, url }: { readonly name: string; readonly url: string }) {
  const target = linkTarget(url)
  return target === undefined ? (
    <p>
      {"It needs "}
      <ProviderText text={name} oneLine />
      {": "}
      <ProviderText text={url} oneLine />
    </p>
  ) : (
    <p>
      {"It needs "}
      <ProviderText text={name} oneLine />
      {": "}
      <a href={target}>
        {"install "}
        <ProviderText text={name} oneLine />
      </a>
    </p>
  )
}

/** A field of `method` as the person reads it: its label, or its name when the method has no such field. */
const labelOf = (method: Method, name: string) =>
  method.fields.find((field) => field.name === name)?.label ?? name

const targetName = (target: { readonly id: string; readonly name: string }) =>
  target.name === target.id ? target.id : `${target.name} (${target.id})`

/** A level's label inside a sentence: its first letter lower case, unless it starts an acronym ("AWS account"). */
const inSentence = (label: string) =>
  /^[A-Z]{2}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1)

/**
 * A provider's words, which may hold text the runbook gave it, drawn as
 * plain text: no markup or link, each invisible character marked where it
 * is (`ScriptText`), cut to a page as the engine cuts them
 * (`providerWords`), saying so. Every place the card draws them, inside a
 * sentence of its own or alone.
 */
function ProviderText({
  text,
  oneLine = false,
}: {
  readonly text: string
  /** A name or an address, one line: its line breaks and tabs are marked too. */
  readonly oneLine?: boolean
}) {
  return <ScriptText text={providerWords(text)} oneLine={oneLine} />
}

/** A provider's message under the card's own sentence, its line breaks kept (`ProviderText`). */
function ProviderWords({ text }: { readonly text: string }) {
  return (
    <p className="auth-provider-words">
      <ProviderText text={text} />
    </p>
  )
}

/**
 * What a login lacks, in words: each name cut as the engine cuts it
 * (`unmetName`), not the whole, so the names after a long one still show.
 */
const unmetWords = (
  unmet: Extract<State, { readonly _tag: "RequirementNotMet" }>["unmet"][number],
): string =>
  unmet.kind === "scopes"
    ? `scopes ${unmet.scopes.map(unmetName).join(", ")}`
    : `roles ${unmet.roles
        .map(({ role, scope }) =>
          scope === undefined ? unmetName(role) : `${unmetName(role)} at ${unmetName(scope)}`,
        )
        .join(", ")}`
