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
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  type BlockView,
  canSignInWith,
  machineLogin,
  MAX_FORM_TARGETS,
  MAX_TYPED_TARGET,
  markedOneLine,
  providerWords,
  signInFixes,
  type TargetNoun,
  unmetName,
  whyUnreached,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { NO_ROW } from "@runbooks/ui/command"
import { Popover, PopoverTrigger } from "@runbooks/ui/popover"
import { ignoreStillPointer } from "@runbooks/ui/still-pointer"
import { numbered, useNewestAnswer } from "./answerLines.ts"
import {
  anyShown,
  ChoiceFields,
  ChoiceRows,
  formTargets,
  type Picked,
  type Picks,
} from "./authChoices.tsx"
import { Announced } from "./announced.tsx"
import { BlockLink } from "./blockLink.tsx"
import { ChoicesContent } from "./choicesPopover.tsx"
import { ICONS } from "./icons.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { focusUnlessTypingElsewhere, lendFocus } from "./lendFocus.ts"
import { CodeMarkdown, linkTarget } from "./markdown.tsx"
import type { PathBrowse, Picked as PathPicked } from "./pickPath.ts"
import { ScriptText } from "./scriptText.tsx"
import { useStepNames } from "./following.ts"
import { TARGETS } from "./targetWords.ts"
import { UNSEEN } from "./unseen.ts"
import { useSlow } from "./useSlow.ts"
import { ValueNote } from "./valueNote.tsx"

type State = NonNullable<Extract<BlockView, { readonly class: "credential" }>["credential"]>
type Identity = Extract<State, { readonly _tag: "Ready" }>["identity"]
type Row = NonNullable<Extract<State, { readonly _tag: "Ready" }>["reach"]>[number]
type Method = Extract<State, { readonly _tag: "SignedOut" }>["methods"][number]
type Action = Extract<ViewRequest, { readonly _tag: "ActOnCredential" }>["action"]
type Choice = NonNullable<Extract<State, { readonly _tag: "SignedOut" }>["choices"]>[number]
type Typed = ReadonlyMap<string, ReadonlyMap<string, string>>

const focusNext = (id: string) => focusUnlessTypingElsewhere(document.getElementById(id))

const SIGNING_OUT = "Signing out…"

export function AuthView({
  state,
  takes,
  act,
  ask,
  pickPath,
  block,
  onPage,
  noun,
  signingOut,
}: {
  readonly state: State | undefined
  readonly takes: ReadonlyArray<Action["_tag"]>
  readonly act: (request: ViewRequest) => Effect.Effect<void>
  readonly ask: (request: ViewRequest) => Effect.Effect<string | undefined>
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<PathPicked>
  readonly block: string | undefined
  readonly onPage: ReadonlySet<string>
  readonly noun?: TargetNoun | undefined
  readonly signingOut?: boolean | undefined
}) {
  const [asked, setAsked] = useState<State["_tag"]>()
  const leaving = signingOut === true || (asked !== undefined && asked === state?._tag)
  const slow = useSlow(leaving) && leaving
  const [lineFocused, setLineFocused] = useState(false)
  if (lineFocused && !slow) setLineFocused(false)
  const send = (action: Action) => {
    if (leaving) return
    const sent = act({ _tag: "ActOnCredential", action })
    if (action._tag !== "SignOut") {
      Effect.runFork(sent)
      return
    }
    setAsked(state?._tag)
    Effect.runFork(
      Effect.ensuring(
        sent,
        Effect.sync(() => setAsked(undefined)),
      ),
    )
  }
  const say = (action: Action) =>
    leaving ? Effect.succeed(undefined) : ask({ _tag: "ActOnCredential", action })
  const signOutId = `${useId()}-sign-out`
  const line = slow ? (
    <SigningOut signOutId={signOutId} onFocus={() => setLineFocused(true)} />
  ) : undefined
  return (
    <>
      {slow && !lineFocused ? <Announced>{SIGNING_OUT}</Announced> : null}
      <StateView
        state={state}
        takes={takes}
        send={send}
        say={say}
        pickPath={pickPath}
        block={block}
        onPage={onPage}
        noun={noun}
        line={line}
        signOutId={signOutId}
      />
    </>
  )
}

function StateView({
  state,
  takes,
  send,
  say,
  pickPath,
  block,
  onPage,
  noun = TARGETS,
  line,
  signOutId,
}: {
  readonly state: State | undefined
  readonly takes: ReadonlyArray<Action["_tag"]>
  readonly send: (action: Action) => void
  readonly say: (action: Action) => Effect.Effect<string | undefined>
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<PathPicked>
  readonly block: string | undefined
  readonly onPage: ReadonlySet<string>
  readonly noun?: TargetNoun | undefined
  readonly line: ReactNode
  readonly signOutId: string
}) {
  const [chosen, choose] = useState<string>()
  const [typed, setTyped] = useState<Typed>(() => new Map())
  const keep = (method: string, field: string, text: string) =>
    setTyped((before) => new Map(before).set(method, new Map(before.get(method)).set(field, text)))
  const formId = useId()
  const [picks, setPicks] = useState<Picks>(() => new Map())
  const { said: refused, say: sayRefused, forget: forgetRefused } = useNewestAnswer()
  const pick = (level: string, picked: Picked) => {
    setPicks((before) => new Map(before).set(level, picked))
    forgetRefused()
  }
  const typedFields = useRef(new Map<string, HTMLInputElement>())
  const picking = state?._tag === "ChoosingTarget" && state.current !== undefined
  const ready = state?._tag === "Ready"
  const wasPicking = useRef(false)
  useEffect(() => {
    if (picking && !wasPicking.current) focusNext(`${formId}-picker`)
    else if (!picking && wasPicking.current && ready) focusNext(`${formId}-change`)
    wasPicking.current = picking
  }, [picking, ready, formId])
  const switchLevel = state?._tag === "Switching" ? state.choices[0]?.level.name : undefined
  const switching = switchLevel !== undefined
  const wasSwitching = useRef(false)
  useEffect(() => {
    if (switching && !wasSwitching.current) focusNext(`${formId}-${switchLevel}-pick`)
    else if (!switching && wasSwitching.current && ready) focusNext(`${formId}-switch`)
    wasSwitching.current = switching
  }, [switching, switchLevel, ready, formId])
  const [seen, setSeen] = useState(state?._tag)
  if (seen !== state?._tag) {
    setSeen(state?._tag)
    if (seen === "Ready" && state?._tag === "Switching") {
      setPicks(new Map())
      forgetRefused()
    }
  }
  const slow = line !== undefined
  const overButtons = line === undefined ? null : <p className="auth-over">{line}</p>
  const checksAgain = takes.includes("CheckAgain")
  const checkAgain = checksAgain ? [["Check again", { _tag: "CheckAgain" }] as const] : []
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
      Effect.runFork(numbered(say(action), sayRefused))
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
  if (state === undefined)
    return line === undefined ? null : (
      <p className="block-status" data-testid="block-status">
        {line}
      </p>
    )
  switch (state._tag) {
    case "Detecting":
      return <StateLine leaving={line}>Looking for a login.</StateLine>
    case "Found":
      return (
        <div className="auth-found">
          <p className="block-status" data-testid="block-status">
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
          <p className="block-status" data-testid="block-status">
            Confirming…
          </p>
          <IdentityCard identity={state.identity} />
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} />
        </div>
      )
    case "SignedOut": {
      const choices = state.choices ?? []
      const reloads = anyShown(choices)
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
            <p className="form-error" data-testid="form-error" role="alert">
              {"Not signed in: "}
              <ProviderText text={state.lastError.message} />
            </p>
          )}
          {state.lastError?.interaction?.name === undefined ? null : (
            <p className="block-status" data-testid="block-status">
              {"Sign in to "}
              <ProviderText text={state.lastError.interaction.name} />
              {" below."}
            </p>
          )}
          {state.nothingFound !== true && !again ? null : (
            <div className="auth-check-again" data-testid="auth-check-again">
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
          <p className="block-status" data-testid="block-status">
            {where === undefined ? "Sign in again below." : `Sign in at another ${where} below.`}{" "}
            The login you have stays until the new sign-in is accepted.
          </p>
          <IdentityCard identity={state.identity} />
          {rows}
          {state.lastError === undefined ? null : (
            <p className="form-error" data-testid="form-error" role="alert">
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
          <StateLine leaving={line}>Signing in.</StateLine>
          <Replaced by={line}>
            <Prompt url={state.url} code={state.code} waiting={state.waiting} />
          </Replaced>
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} unseen={slow} />
        </>
      )
    case "SigningInTo":
      return (
        <>
          <StateLine leaving={line}>
            {"Signing in to "}
            <ScriptText text={signingInTo(state)} oneLine />
            {"."}
          </StateLine>
          <Replaced by={line}>
            <Prompt url={state.url} code={state.code} waiting={state.waiting} />
          </Replaced>
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} unseen={slow} />
        </>
      )
    case "ChoosingTarget":
      return (
        <>
          {state.identity === undefined ? null : <IdentityCard identity={state.identity} />}
          {state.note === undefined ? null : (
            <p className="block-status" data-testid="block-status">
              {state.note}
            </p>
          )}
          <Replaced by={line}>
            <Targets
              key={state.level.name}
              id={`${formId}-picker`}
              state={state}
              send={send}
              ask={say}
            />
          </Replaced>
          {state.lastError === undefined ? null : (
            <p className="form-error" data-testid="form-error" role="alert">
              {"Not changed: "}
              <ProviderText text={state.lastError.message} />
            </p>
          )}
          {overButtons}
          <Buttons buttons={[["Cancel", { _tag: "Cancel" }]]} send={send} unseen={slow} />
        </>
      )
    case "RequirementNotMet":
      return (
        <>
          <p className="form-error" data-testid="form-error" role="alert">
            {"The login lacks what the block requires: "}
            <ScriptText text={state.unmet.map(unmetWords).join("; ")} />
            {state.unmetMore === undefined ? "" : `, and ${state.unmetMore} more`}.
          </p>
          {state.message === undefined ? null : <ProviderWords text={state.message} />}
          {state.identity === undefined ? null : <IdentityCard identity={state.identity} />}
          {overButtons}
          <Buttons
            buttons={[...checkAgain, ["Sign out", { _tag: "SignOut" }]]}
            send={send}
            ids={{ "Sign out": signOutId }}
            unseen={slow}
          />
        </>
      )
    case "Ready": {
      const machine = machineLogin(state.identity.kind)
      const signInTo = (state.reach ?? []).flatMap((row) =>
        machine === undefined && row.id !== undefined && signInFixes(row.status)
          ? [
              [
                `Sign in to ${rowName(row)}`,
                { _tag: "SignInTo", role: row.role },
                <>
                  {"Sign in to "}
                  <ScriptText text={rowName(row)} oneLine />
                </>,
              ] as const,
            ]
          : [],
      )
      const cannotSignIn =
        machine !== undefined &&
        (state.reach ?? []).some(
          (row) => row.status !== "invalid" && whyUnreached(row.status) !== undefined,
        )
      return (
        <>
          <StateLine leaving={line}>Signed in.</StateLine>
          <IdentityCard identity={state.identity} />
          {state.reach === undefined ? null : (
            <ReachRows rows={state.reach} noun={noun} onPage={onPage} />
          )}
          {cannotSignIn ? (
            <p className="block-status" data-testid="block-status">
              {`${machine} can't sign in to another ${noun.one} here. Give it access to the ${noun.many} it needs, then Check again.`}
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
            ids={{
              "Sign out": signOutId,
              ...(state.change === undefined
                ? {}
                : { [`Change ${inSentence(state.change.label)}`]: `${formId}-change` }),
              ...(state.switch === undefined
                ? {}
                : { [`Switch ${inSentence(state.switch.label)}`]: `${formId}-switch` }),
            }}
            send={send}
            unseen={slow}
          />
        </>
      )
    }
    case "Expired":
      return (
        <>
          <p className="form-error" data-testid="form-error" role="alert">
            The login has expired or is about to. Sign out, then sign in again.
          </p>
          <IdentityCard identity={state.identity} />
          {overButtons}
          <Buttons
            buttons={[...checkAgain, ["Sign out", { _tag: "SignOut" }]]}
            send={send}
            ids={{ "Sign out": signOutId }}
            unseen={slow}
          />
        </>
      )
    case "Unavailable":
      return (
        <>
          <p className="form-error" data-testid="form-error" role="alert">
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

function SigningOut({
  signOutId,
  onFocus,
}: {
  readonly signOutId: string
  readonly onFocus: () => void
}) {
  const line = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const element = line.current
    if (element === null) return
    const page = element.ownerDocument
    const block = element.closest("section[data-class]")
    const active = page.activeElement
    if (active !== null && active.closest("[inert]") !== null && block?.contains(active) === true)
      lendFocus(element)
    return () => {
      if (page.activeElement !== element) return
      queueMicrotask(() => {
        if (element.isConnected) return
        const next =
          block?.querySelector<HTMLElement>(".auth-leaving") ?? page.getElementById(signOutId)
        if (next === null) return
        ignoreHeldKey()
        lendFocus(next)
      })
    }
  }, [signOutId])
  return (
    <span ref={line} className="auth-leaving" data-testid="auth-leaving" onFocus={onFocus}>
      <Loader2 aria-hidden="true" className="animate-spin" />
      {SIGNING_OUT}
    </span>
  )
}

function StateLine({
  leaving,
  children,
}: {
  readonly leaving: ReactNode
  readonly children: ReactNode
}) {
  return (
    <p
      className={leaving === undefined ? "block-status" : "block-status auth-holds"}
      data-testid="block-status"
    >
      {leaving === undefined ? (
        children
      ) : (
        <>
          <span style={UNSEEN}>{children}</span>
          {leaving}
        </>
      )}
    </p>
  )
}

function Replaced({ by, children }: { readonly by: ReactNode; readonly children: ReactNode }) {
  const gone = by !== undefined
  return (
    <div className="auth-contents" style={gone ? UNSEEN : undefined} inert={gone}>
      {children}
    </div>
  )
}

function FoundIn({
  source,
  block,
  onPage,
}: {
  readonly source: string
  readonly block: string | undefined
  readonly onPage: ReadonlySet<string>
}) {
  const nameOf = useStepNames()
  if (source === "env") return "Found a login in the environment Runbooks started in."
  if (source === block) return "Found the login this block had before."
  if (onPage.has(source))
    return (
      <>
        {"Found a login in the outputs of "}
        <BlockLink block={source} onPage={onPage} />.
      </>
    )
  return `Found a login in the ${markedOneLine(nameOf(source))} source.`
}

const FILLED = "bg-info text-info-foreground hover:bg-info hover:shadow-md"

function Buttons({
  buttons,
  send,
  lead,
  last,
  current,
  ids,
  unseen = false,
}: {
  readonly buttons: ReadonlyArray<readonly [string, Action, ReactNode?]>
  readonly send: (action: Action) => void
  readonly ids?: Readonly<Record<string, string>>
  readonly lead?: string
  readonly last?: ReactNode
  readonly current?: string | undefined
  readonly unseen?: boolean
}) {
  return (
    <div
      className="block-actions"
      data-testid="block-actions"
      style={unseen ? UNSEEN : undefined}
      inert={unseen}
    >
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

const SEARCH_FROM = 8

const matchesQuery = (target: { readonly id: string; readonly name: string }, query: string) => {
  const wanted = query.trim().toLowerCase()
  return (
    wanted === "" ||
    target.name.toLowerCase().includes(wanted) ||
    target.id.toLowerCase().includes(wanted)
  )
}

function Targets({
  id: groupId,
  state,
  send,
  ask,
}: {
  readonly id: string
  readonly state: Extract<State, { readonly _tag: "ChoosingTarget" }>
  readonly send: (action: Action) => void
  readonly ask: (action: Action) => Effect.Effect<string | undefined>
}) {
  const id = useId()
  const opener = useRef<HTMLButtonElement>(null)
  const [typing, setTyping] = useState(false)
  const { said: refused, say: sayRefused, forget: forgetRefused } = useNewestAnswer()
  const [query, setQuery] = useState("")
  const { level } = state
  const matching = state.options.filter((target) => matchesQuery(target, query))
  const searchable = state.options.length > SEARCH_FROM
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
    Effect.runFork(numbered(ask(choose(control.value)), sayRefused))
  }
  const closeOnEscape = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return
    setTyping(false)
    forgetRefused()
    opener.current?.focus()
  }
  return (
    <div
      id={groupId}
      tabIndex={-1}
      role="group"
      aria-label={`Choose the ${level.label}`}
      className="auth-targets"
      data-testid="auth-targets"
    >
      <p className="form-label">{`Choose the ${level.label}:`}</p>
      {state.hint === undefined ? null : <p className="auth-field-help">{state.hint}</p>}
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
          <p className="form-error" data-testid="form-error" role="alert">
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
              onChange={forgetRefused}
            />
            {refused === undefined ? null : (
              <p id={`${id}-refused`} className="form-error" data-testid="form-error" role="alert">
                <ProviderText text={refused} />
              </p>
            )}
          </div>
          <div className="block-actions" data-testid="block-actions">
            <Button type="submit" size="sm">
              Use
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

interface FormLevels {
  readonly fields: ReactNode
  readonly targets: Readonly<Record<string, string>> | undefined
  readonly typed: Readonly<Record<string, string>> | undefined
  readonly ready: boolean
  readonly key: string
}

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
        key={method.name}
        id={id}
        method={method}
        typed={typed.get(method.name)}
        ownFields={
          new Set(
            method.fields
              .filter((field) =>
                methods.every(
                  (other) =>
                    other === method || other.fields.every((each) => each.name !== field.name),
                ),
              )
              .map((field) => field.name),
          )
        }
        keep={(field, text) => keep(method.name, field, text)}
        send={send}
        pickPath={pickPath}
        levels={levels}
      />
    </>
  )
}

function MethodForm({
  id,
  method,
  typed,
  ownFields,
  keep,
  send,
  pickPath,
  levels,
}: {
  readonly id: string
  readonly method: Method
  readonly typed: ReadonlyMap<string, string> | undefined
  readonly ownFields: ReadonlySet<string>
  readonly keep: (field: string, text: string) => void
  readonly send: (action: Action) => void
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<PathPicked>
  readonly levels: FormLevels
}) {
  const [secrets, setSecrets] = useState<ReadonlySet<string>>(() => new Set())
  const [sent, setSent] = useState(0)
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
    if (held === undefined) return field.required && (field.choices?.[0]?.value ?? "") !== ""
    return held !== ""
  }
  const fieldNamed = (name: string) => method.fields.find((field) => field.name === name)
  const unusable = canSignInWith(method) ? undefined : method.unavailable
  const entered = (field: Method["fields"][number]): boolean =>
    field.secret ? secrets.has(field.name) : (typed?.get(field.name) ?? "") !== ""
  const filled =
    method.unavailable?.kind === "notConfigured" &&
    method.fields.some((field) => ownFields.has(field.name) && entered(field))
  const note = canSignInWith(method) && !filled ? method.unavailable : undefined
  const ready =
    levels.ready &&
    method.fields.every((field) => !field.required || holds(field)) &&
    (method.oneOf ?? []).every((group) => group.some((name) => holds(fieldNamed(name))))
  const emptied = (field: Method["fields"][number]): boolean =>
    !field.secret &&
    typed?.get(field.name) === "" &&
    method.look !== undefined &&
    Object.hasOwn(method.look.fields, field.name) &&
    method.look.fields[field.name]?.picker !== undefined
  const gives = (field: Method["fields"][number], control: { readonly value: string }): boolean => {
    if (field.choices === undefined || field.secret) return control.value !== "" || emptied(field)
    if (control.value === "") return field.choices.some((choice) => choice.value === "")
    return field.required || shown(field) !== undefined
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields: Array<readonly [string, Redacted.Redacted<string>]> = []
    for (const field of method.fields) {
      const control = event.currentTarget.elements.namedItem(field.name)
      if (control === null || !("value" in control)) continue
      if (gives(field, control)) fields.push([field.name, Redacted.make(control.value)])
    }
    setSecrets(new Set())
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
        <p className="auth-provider-words" data-testid="auth-provider-words" role="note">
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
            // A control reads its defaultValue once: a new default, or a sent secret, remounts it.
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
        <div className="block-actions" data-testid="block-actions">
          <Button type="submit" className={FILLED} disabled={!ready}>
            {method.look?.submit ?? "Authenticate"}
          </Button>
        </div>
      ) : (
        <p className="form-error" data-testid="form-error">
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

type FieldRow = NonNullable<Method["fields"][number]["choices"]>[number]

const selectRows = (
  field: Method["fields"][number],
  fallback: string | undefined,
): ReadonlyArray<FieldRow> => {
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
  readonly optional: boolean
  readonly value: string | undefined
  readonly fallback: string | undefined
  readonly look: NonNullable<Method["look"]>["fields"][string] | undefined
  readonly pickPath: (browse: PathBrowse) => Effect.Effect<PathPicked>
  readonly keep: (text: string) => void
}) {
  const box = useRef<HTMLInputElement>(null)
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
  const detailed = field.choices?.some(
    (choice) => choice.detail !== undefined || choice.unavailable !== undefined,
  )
  const browse = look?.browse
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
      {detailed ? (
        <ChoiceList
          id={id}
          field={field}
          rows={rows}
          value={value}
          describedBy={helpId}
          keep={keep}
        />
      ) : field.choices !== undefined ? (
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
        <p className="form-error" data-testid="form-error" role="alert">
          <ScriptText text={notPicked} />
        </p>
      )}
      {field.choices === undefined ? <ValueNote value={value} /> : null}
      {help}
    </div>
  )
}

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
  const [picked, setPicked] = useState(value ?? "")
  const pick = (next: string) => {
    setPicked(next)
    keep(next)
  }
  const named = picker.choices.find((choice) => choice.value === picked)
  return (
    <>
      <input type="hidden" name={field.name} value={picked} />
      <SearchPopover
        id={id}
        label={field.label}
        describedBy={describedBy}
        search={picker.search}
        noMatch={picker.noMatch}
        selected={named?.value.trim() ?? NO_ROW}
        closed={
          picked === "" ? (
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
          )
        }
        renderRows={(close) => (
          <>
            {picked === "" || picker.none === undefined ? null : (
              <CommandItem
                value={picker.none}
                aria-checked={false}
                onSelect={() => {
                  pick("")
                  close()
                }}
              >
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
                onSelect={() => {
                  if (choice.value !== picked) pick(choice.value)
                  close()
                }}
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
          </>
        )}
      />
    </>
  )
}

/** cmdk's own search matches letters spread over a text: this keeps only a row that holds what is typed. */
const holdsTyped = (_value: string, search: string, keywords?: ReadonlyArray<string>): number => {
  const typed = search.trim().toLowerCase()
  return keywords?.some((text) => text.toLowerCase().includes(typed)) ? 1 : 0
}

function ChoiceList({
  id,
  field,
  rows,
  value,
  describedBy,
  keep,
}: {
  readonly id: string
  readonly field: Method["fields"][number]
  readonly rows: ReadonlyArray<FieldRow>
  readonly value: string | undefined
  readonly describedBy: string | undefined
  readonly keep: (text: string) => void
}) {
  const [picked, setPicked] = useState(value)
  const row = rows.find((each) => each.value === picked) ?? rows[0]
  const reasonId = row?.unavailable === undefined ? undefined : `${id}-unavailable`
  return (
    <>
      <input type="hidden" name={field.name} value={row?.value ?? ""} />
      <SearchPopover
        id={id}
        label={field.label}
        describedBy={[reasonId, describedBy].filter(Boolean).join(" ") || undefined}
        search="Search…"
        noMatch="Nothing matches."
        selected={JSON.stringify(row?.value ?? "")}
        filter={holdsTyped}
        closed={
          <span className="auth-picker-picked">
            <span>
              <ScriptText text={row?.label ?? ""} oneLine />
            </span>
            {row?.detail === undefined ? null : (
              <span className="truncate text-xs text-muted-foreground">
                <ScriptText text={row.detail} oneLine />
              </span>
            )}
          </span>
        }
        renderRows={(close) =>
          rows.map((each) => (
            <CommandItem
              key={each.value}
              // cmdk can't select a row whose value is empty with the keyboard.
              value={JSON.stringify(each.value)}
              keywords={[each.value, each.label, each.detail ?? "", each.unavailable ?? ""]}
              aria-label={markedOneLine(
                [each.label, each.detail, each.unavailable]
                  .filter((text) => text !== undefined)
                  .join(", "),
              )}
              aria-checked={each === row}
              onSelect={() => {
                if (each !== row) {
                  setPicked(each.value)
                  keep(each.value)
                }
                close()
              }}
            >
              <CheckIcon aria-hidden="true" className="auth-picker-check" />
              <span className="flex min-w-0 flex-col wrap-anywhere">
                <span className="text-foreground">
                  <ScriptText text={each.label} oneLine />
                </span>
                {each.detail === undefined ? null : (
                  <span className="text-xs text-muted-foreground">
                    <ScriptText text={each.detail} oneLine />
                  </span>
                )}
                {each.unavailable === undefined ? null : (
                  <span className="text-xs text-warning-foreground">
                    <ScriptText text={each.unavailable} oneLine />
                  </span>
                )}
              </span>
            </CommandItem>
          ))
        }
      />
      {row?.unavailable === undefined ? null : (
        <p id={reasonId} className="auth-field-help text-warning-foreground">
          <ScriptText text={row.unavailable} oneLine />
        </p>
      )}
    </>
  )
}

function SearchPopover({
  id,
  label,
  describedBy,
  closed,
  search: placeholder,
  noMatch,
  selected,
  filter,
  renderRows,
}: {
  readonly id: string
  readonly label: string
  readonly describedBy: string | undefined
  readonly closed: ReactNode
  readonly search: string
  readonly noMatch: string
  readonly selected: string
  readonly filter?: typeof holdsTyped
  readonly renderRows: (close: () => void) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [active, setActive] = useState<string>()
  // cmdk names the active row to the search field before React has drawn it.
  const followActive = (root: HTMLDivElement | null) => {
    if (root === null) return
    const read = () => setActive(root.querySelector('[role="option"][aria-selected="true"]')?.id)
    read()
    const observer = new MutationObserver(read)
    observer.observe(root, { subtree: true, childList: true, attributeFilter: ["aria-selected"] })
    return () => observer.disconnect()
  }
  const close = () => {
    setOpen(false)
    setSearch("")
  }
  return (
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
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown") return
            event.preventDefault()
            setOpen(true)
          }}
        >
          {closed}
          <ChevronsUpDown aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <ChoicesContent className="auth-picker-popover" aria-label={label}>
        <CommandRoot
          ref={followActive}
          label={`Search ${label}`}
          defaultValue={selected}
          {...(filter === undefined ? {} : { filter })}
        >
          <CommandInput asChild placeholder={placeholder} value={search} onValueChange={setSearch}>
            <input aria-activedescendant={active} />
          </CommandInput>
          <div role="status">
            <CommandEmpty>{noMatch}</CommandEmpty>
          </div>
          {/* Workaround: cmdk 1.1.1 sorts rows before new matches mount, so key the list (https://github.com/dip/cmdk/pull/425). */}
          <CommandList key={search} label={label} onPointerMoveCapture={ignoreStillPointer()}>
            {renderRows(close)}
          </CommandList>
        </CommandRoot>
      </ChoicesContent>
    </Popover>
  )
}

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
          // WAI-ARIA's toggle button keeps its name and says its state with aria-pressed.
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
      {waiting ? (
        <p className="block-status" data-testid="block-status">
          Waiting for you to finish signing in.
        </p>
      ) : null}
    </>
  )
}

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

const rowName = (row: Row): string => row.name ?? row.id ?? row.label ?? row.role

const signingInTo = (state: Extract<State, { readonly _tag: "SigningInTo" }>): string =>
  state.purpose._tag === "Role"
    ? targetOfRole(state.reach, state.purpose.role)
    : state.purpose.target.name

const targetOfRole = (rows: ReadonlyArray<Row> | undefined, role: string): string => {
  const row = rows?.find((candidate) => candidate.role === role)
  return row === undefined ? role : rowName(row)
}

function ReachRows({
  rows,
  noun,
  onPage,
}: {
  readonly rows: ReadonlyArray<Row>
  readonly noun: TargetNoun
  readonly onPage: ReadonlySet<string>
}) {
  return (
    <ul className="auth-tenants" aria-label={`${capitalized(noun.many)} this runbook uses`}>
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

const labelOf = (method: Method, name: string) =>
  method.fields.find((field) => field.name === name)?.label ?? name

const targetName = (target: { readonly id: string; readonly name: string }) =>
  target.name === target.id ? target.id : `${target.name} (${target.id})`

const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

const inSentence = (label: string) =>
  /^[A-Z]{2}/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1)

function ProviderText({
  text,
  oneLine = false,
}: {
  readonly text: string
  readonly oneLine?: boolean
}) {
  return <ScriptText text={providerWords(text)} oneLine={oneLine} />
}

function ProviderWords({ text }: { readonly text: string }) {
  return (
    <p className="auth-provider-words" data-testid="auth-provider-words">
      <ProviderText text={text} />
    </p>
  )
}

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
