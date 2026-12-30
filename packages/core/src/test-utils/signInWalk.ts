import { Clock, Effect, Exit, type Fiber, Option, Schema, Scope, Semaphore } from "effect"
import type { Scheduler, SchedulerDispatcher } from "effect/Scheduler"
import { BlockId } from "@runbooks/blocks-core/contract"
import type {
  CredentialAction,
  CredentialState,
  CredentialStateTag,
} from "../credential/lifecycle.ts"
import type { Identity } from "../credential/provider.ts"
import { type Credentials, makeCredentials } from "../engine/credentials.ts"
import { makeCredentialStore } from "../engine/credentialStore.ts"
import { ACCOUNTS, Answering, AskedProvider, loginIn, type Opened } from "./askedProvider.ts"
import { TOY_REGISTRY } from "./toyRegistry.ts"

/** What may happen in a walk, besides what a person does and what the provider answers. */
export const Lets = Schema.Struct({
  ...Answering.fields,
  /** How many of the person's actions wait for an answer at once: 2, unless it says. */
  actions: Schema.optionalKey(Schema.Literals([1, 3])),
  startsOver: Schema.optionalKey(Schema.Literal(true)),
  losesLogin: Schema.optionalKey(Schema.Literal(true)),
  runs: Schema.optionalKey(Schema.Literals([1, 2])),
})
export type Lets = typeof Lets.Type

type Credential = ReturnType<Credentials["enter"]>[number]
type Event = readonly [name: string, happens: () => void]

interface Act {
  readonly what: string
  readonly from: CredentialState | undefined
  readonly fiber: Fiber.Fiber<unknown>
}

interface Run {
  readonly login: number
  readonly account: string
  readonly at: Opened | undefined
}

const ID = Schema.decodeSync(BlockId)("cloud")
const MOST_TURNS = 100_000

const clock: Clock.Clock = {
  currentTimeMillisUnsafe: () => 0,
  currentTimeMillis: Effect.succeed(0),
  currentTimeNanosUnsafe: () => 0n,
  currentTimeNanos: Effect.succeed(0n),
  monotonicTimeNanosUnsafe: () => 0n,
  monotonicTimeNanos: Effect.succeed(0n),
  sleep: () => Effect.never,
}

export const cloudLogin = (choosesFirst?: true) => ({
  ...TOY_REGISTRY.CloudLogin,
  request: (props: Parameters<typeof TOY_REGISTRY.CloudLogin.request>[0]) => ({
    ...TOY_REGISTRY.CloudLogin.request(props),
    levels: {
      account: choosesFirst === undefined ? { offersChange: true } : { look: { label: "Account" } },
    },
  }),
})

const accountOf = (identity: Identity | undefined) => identity?.targets["account"]?.id

const shownPerson = (state: CredentialState | undefined) =>
  state !== undefined && "identity" in state ? state.identity?.principal : undefined

const shownAccount = (state: CredentialState | undefined) =>
  state !== undefined && "identity" in state ? accountOf(state.identity) : undefined

const isOver = (fiber: Fiber.Fiber<unknown>) => fiber.pollUnsafe() !== undefined

/** One sign-in on the engine's own code: each thing that happens to it is an event, and the test picks each. */
export class SignIn {
  private readonly lets: Lets
  private readonly provider: AskedProvider
  private readonly credentials: Credentials
  private readonly request: ReturnType<typeof TOY_REGISTRY.CloudLogin.request>
  private readonly store = makeCredentialStore([ID])
  private readonly scope = Effect.runSync(Scope.make())
  private readonly lock = Semaphore.makeUnsafe(1)
  private readonly tasks: Array<() => void> = []
  private readonly acts: Array<Act> = []
  private readonly brokenByRuns = new Set<string>()
  private credential: Credential | undefined
  private locked = false
  private run: Run | "asks" | undefined
  private runs = 0
  private startedOver = false
  private lost = false
  private before: Identity | undefined
  private now = "it opens"

  constructor(lets: Lets) {
    this.lets = lets
    const block = cloudLogin(lets.choosesFirst)
    this.request = block.request({})
    this.provider = new AskedProvider(lets, () => ({ turn: this.credential?.turn, upon: this.now }))
    this.credentials = makeCredentials([{ index: 0, id: ID, block, outputs: block.outputs({}) }], {
      // The session saves after a change, so other work can come between two of them.
      update: (change) =>
        Effect.tap(
          Effect.sync(() => change(() => {})),
          () => Effect.yieldNow,
        ),
      unlocked: (work) =>
        Effect.acquireUseRelease(
          Effect.suspend(() => {
            this.locked = false
            return this.lock.release(1)
          }),
          () => work,
          () => Effect.andThen(this.lock.take(1), this.holdsLock(true)),
        ),
      usersOf: () => (this.run === undefined ? [] : [ID]),
      closing: () => false,
      sourceRun: () => ({ _tag: "Pending" }),
      sourceEnded: () => Effect.never,
      scope: this.scope,
      stateFolder: "/state",
      environmentNow: () => Effect.succeed(new Map()),
      secrets: [],
      secretsRead: () => [],
      store: this.store,
      network: Effect.succeed({ caBundleFile: Option.none(), proxy: Option.none() }),
      rereadTrust: Effect.void,
      resuming: new Map(),
      roles: () => [],
    })
    this.fork(this.enter())
    this.settle()
  }

  private readonly dispatcher: SchedulerDispatcher = {
    scheduleTask: (task) => void this.tasks.push(task),
    flush: () => this.settle(),
  }

  private readonly scheduler: Scheduler = {
    executionMode: "sync",
    shouldYield: () => false,
    makeDispatcher: () => this.dispatcher,
  }

  private settle() {
    for (let turns = 0; this.tasks.length > 0; turns++) {
      if (turns === MOST_TURNS) throw new Error("the sign-in never settles")
      this.tasks.shift()?.()
    }
  }

  private fork(work: Effect.Effect<unknown>) {
    return Effect.runFork(Effect.provideService(work, Clock.Clock, clock), {
      scheduler: this.scheduler,
    })
  }

  private holdsLock(locked: boolean) {
    return Effect.sync(() => {
      this.locked = locked
    })
  }

  private withLock(work: Effect.Effect<unknown>) {
    return this.lock.withPermit(
      Effect.andThen(this.holdsLock(true), Effect.ensuring(work, this.holdsLock(false))),
    )
  }

  private enter() {
    return Effect.suspend(() => {
      const started = this.credentials.enter(
        () => this.request,
        () => {},
      )
      this.credential = started[0]
      return this.credentials.begin(started, this.provider.open)
    })
  }

  private get state() {
    return this.credentials.stateOf(0)
  }

  get tag(): CredentialStateTag | undefined {
    return this.state?._tag
  }

  /** What a person sees of it, and what it waits for. */
  get shown(): string {
    const { own, state } = this
    const error = state !== undefined && "lastError" in state ? state.lastError?.kind : undefined
    const asked = this.provider.asked.map(({ what }) => what)
    return [
      [state?._tag, shownAccount(state), error].filter(Boolean).join(" "),
      `provider at ${own === undefined || own.login === 0 ? "no login" : own.account}`,
      ...(asked.length === 0 ? [] : [`asked ${asked.join(", ")}`]),
    ].join("; ")
  }

  private get loginBefore(): Identity | undefined {
    const choosing = this.credential && Option.getOrUndefined(this.credential.choosing)
    const from = choosing?._tag === "Accept" ? choosing.from : this.credential?.returnTo
    return from?.identity
  }

  private get own(): Opened | undefined {
    const opened = this.credential?.opened
    return opened === undefined || Option.isNone(opened)
      ? undefined
      : this.provider.opened.get(opened.value.provider)
  }

  private get waiting() {
    return this.acts.filter(({ fiber }) => !isOver(fiber))
  }

  private act(what: string, action: CredentialAction): Event {
    const { credentials, provider } = this
    const work = Effect.suspend(() => credentials.act(0, action, provider.open, "person"))
    return [
      what,
      () => {
        const from = this.state
        this.acts.push({ what, from, fiber: this.fork(this.withLock(work)) })
      },
    ]
  }

  private get actions(): ReadonlyArray<Event> {
    if (this.waiting.length >= (this.lets.actions ?? 2)) return []
    const { state } = this
    const needs = state?._tag === "ChoosingTarget" ? state.needsSignIn : undefined
    const signIn = { method: "sso", fields: {} }
    const level = "account"
    return this.credentials.taken(0).flatMap((_tag) => {
      switch (_tag) {
        case "SignIn":
          return this.lets.choosesFirst === undefined
            ? [this.act("SignIn", { _tag, ...signIn })]
            : ACCOUNTS.map((account) =>
                this.act(`SignIn ${account}`, { _tag, ...signIn, targets: { account } }),
              )
        case "ChooseTarget":
          return ACCOUNTS.map((id) => this.act(`Choose ${id}`, { _tag, level, id }))
        case "SignInTo":
          return needs === undefined
            ? []
            : [this.act(`SignInTo ${needs.id}`, { _tag, level, id: needs.id })]
        case "ChangeTarget":
        case "Switch":
          return [this.act(_tag, { _tag, level })]
        case "Confirm":
        case "Decline":
        case "Cancel":
        case "CheckAgain":
        case "SignOut":
          return [this.act(_tag, { _tag })]
      }
    })
  }

  /** Of two calls alike, `#2` is the one asked later. */
  private get answers(): ReadonlyArray<Event> {
    const alike = new Map<string, number>()
    return this.provider.next.flatMap(({ at, what, answers, answer }) => {
      const name = at === this.own ? what : `other ${what}`
      const nth = (alike.get(name) ?? 0) + 1
      alike.set(name, nth)
      return answers.map((how): Event => [
        `${name}${nth === 1 ? "" : ` #${nth}`}=${how}`,
        () => answer(how),
      ])
    })
  }

  private get takesRun() {
    return this.tag === "Ready" && !this.credentials.signingOut(0)
  }

  private readonly runGets = (login: Pick<Run, "account" | "login">) => {
    this.run = { ...login, at: this.own }
    if (this.tag !== "Ready" || shownAccount(this.state) !== login.account)
      this.brokenByRuns.add("a run gets the login of the account the block shows")
    if (this.provider.whose(login.login) !== shownPerson(this.state))
      this.brokenByRuns.add("a run gets the login of the person the block shows")
    if (this.provider.signedOut.has(login.login) || this.credentials.signingOut(0))
      this.brokenByRuns.add("a run gets no login that is signed out")
  }

  private readonly startsRun = Effect.suspend(() => {
    if (!this.takesRun) return Effect.void
    this.run = "asks"
    return Effect.forkIn(
      Effect.match(this.credentials.handle(0).env, {
        onFailure: () => {
          this.run = undefined
        },
        onSuccess: (env) => this.runGets(loginIn(env)),
      }),
      this.scope,
    )
  })

  private get others(): ReadonlyArray<Event> {
    const { lets, own, run } = this
    const startOver = Effect.suspend(() =>
      Effect.forkIn(Effect.andThen(this.credentials.restart(0), this.enter()), this.scope),
    )
    return [
      ...(lets.startsOver === undefined || this.startedOver
        ? []
        : [
            [
              "the block starts over",
              () => {
                this.startedOver = true
                this.fork(startOver)
              },
            ] as const,
          ]),
      ...(lets.losesLogin === undefined || this.lost || !own?.login || this.tag !== "Ready"
        ? []
        : [
            [
              "the login is lost",
              () => {
                this.lost = true
                this.provider.loses(own)
              },
            ] as const,
          ]),
      ...(run === undefined && this.runs < (lets.runs ?? 0) && this.takesRun
        ? [
            [
              "a run starts",
              () => {
                this.runs += 1
                this.fork(this.withLock(this.startsRun))
              },
            ] as const,
          ]
        : []),
      ...(run === undefined || run === "asks"
        ? []
        : [
            [
              "the run ends",
              () => {
                this.run = undefined
              },
            ] as const,
          ]),
    ]
  }

  /** What can happen next. */
  get events(): ReadonlyMap<string, () => void> {
    return new Map([...this.answers, ...this.actions, ...this.others])
  }

  step(event: string) {
    const happens = this.events.get(event)
    this.now = event
    if (happens === undefined)
      throw new Error(
        `"${event}" can't happen now. What can: ${[...this.events.keys()].join(", ")}`,
      )
    this.before = this.loginBefore
    happens()
    this.settle()
  }

  /** What tells this state from another: two that differ only in what isn't here count as one. */
  get print(): string {
    const { credential, own, run, state } = this
    const env = this.store.get(ID)
    const held = env === undefined ? undefined : loginIn(env)
    const choosing =
      credential === undefined ? undefined : Option.getOrUndefined(credential.choosing)
    const works = credential?.call !== undefined && !isOver(credential.call)
    const asked = this.provider.asked.map(
      ({ at, what, turn, upon }) => `${at === own} ${turn === credential?.turn} ${what} ${upon}`,
    )
    return JSON.stringify([
      state?._tag,
      shownAccount(state),
      state !== undefined && "lastError" in state ? state.lastError?.kind : undefined,
      state !== undefined && "choices" in state ? state.choices?.length : undefined,
      state?._tag === "ChoosingTarget" ? [state.current, state.needsSignIn?.id, state.note] : [],
      state?._tag === "Unavailable" ? state.error.kind : undefined,
      choosing?._tag,
      choosing?._tag === "Accept" ? accountOf(choosing.from?.identity) : undefined,
      accountOf(credential?.returnTo?.identity),
      this.loginBefore?.principal,
      credential && Option.getOrUndefined(credential.opened)?.astray,
      shownPerson(state),
      this.provider.whose(own?.login ?? 0),
      this.provider.whose(held?.login ?? 0),
      credential?.switched,
      credential?.looking,
      credential?.acting,
      credential?.finding,
      (credential?.again?.times ?? 0) > 1,
      credential?.choices.length,
      credential?.switchChoices.length,
      works,
      works && credential.finding > 0 ? this.acts.at(-1)?.what : undefined,
      this.credentials.signingOut(0),
      this.credentials.comesBack(0),
      held?.account,
      held?.login === own?.login,
      this.provider.became.has(held?.login ?? 0),
      this.provider.signedOut.has(held?.login ?? 0),
      Array.from(this.provider.opened.values())
        .filter(({ alive }) => alive)
        .map((at) => `${at === own} ${at.login > 0} ${at.account}`)
        .sort(),
      this.lets.inOrder === undefined ? asked.sort() : asked,
      this.waiting.map(({ what, from }) => `${what} ${from === state}`).sort(),
      run === undefined || run === "asks" ? run : run.account,
      this.startedOver,
      this.runs,
      this.lost,
    ])
  }

  /** The rules that don't hold now. */
  get broken(): ReadonlyArray<string> {
    const { own, run, state } = this
    const env = this.store.get(ID)
    const held = env === undefined ? undefined : loginIn(env)
    const shown = shownAccount(state)
    const ready = state?._tag === "Ready"
    const asked = this.provider.asked.length > 0
    const waits = this.waiting.length > 0
    const alive = Array.from(this.provider.opened.values()).filter((at) => at.alive)
    const user = run === "asks" ? undefined : run
    const works = this.credential?.call !== undefined && !isOver(this.credential.call)
    const signsOut = new Set(
      this.provider.asked.filter(({ what }) => what === "signOut").map(({ at }) => at),
    )
    const rules: Readonly<Record<string, boolean>> = {
      "no action dies": !this.acts.some(({ fiber }) => {
        const exit = fiber.pollUnsafe()
        return exit !== undefined && Exit.isFailure(exit)
      }),
      "a block holds a login while it is Ready, and only then": ready === (held !== undefined),
      "a block holds the login of the account it shows": !ready || held?.account === shown,
      "a block holds the login of the person it shows":
        !ready || this.provider.whose(held?.login ?? 0) === shownPerson(state),
      "no env, detect or select is asked beside a signOut": !this.provider.asked.some(
        ({ at, what }) => signsOut.has(at) && /^(env|detect|select)\b/.test(what),
      ),
      "the account stays while a run uses it":
        !user?.at?.alive || user.at.login !== user.login || user.at.account === user.account,
      "the session is free while a provider answers": !asked || !this.locked,
      "at rest, each action is answered": asked || !waits,
      "at rest, no block is Ready with a login that was signed out":
        asked || waits || !ready || !this.provider.signedOut.has(held?.login ?? 0),
      "at rest, no block is at work":
        asked ||
        !["Detecting", "Confirming", "SigningIn", "SigningInTo"].includes(state?._tag ?? ""),
      "at rest, no work is under way": asked || !works,
      "at rest, no sign-out is under way": asked || !this.credentials.signingOut(0),
      "at rest, no run waits for its login": asked || run !== "asks",
      "at rest, only the block's own provider is open": asked || alive.every((at) => at === own),
      "a choice that is refused signs out no login that works":
        state?._tag !== "SignedOut" ||
        !/^select .*=accessDenied$/.test(this.now) ||
        this.before === undefined ||
        !own?.login,
      "at rest, the provider holds the login of the person the block shows":
        asked || !ready || !own?.login || this.provider.whose(own.login) === shownPerson(state),
      "at rest, the provider is at the account the block shows":
        asked || !ready || !own?.login || own.account === shown,
    }
    return [...this.brokenByRuns, ...Object.keys(rules).filter((rule) => rules[rule] === false)]
  }
}

export const signInAfter = (lets: Lets, path: ReadonlyArray<string>): SignIn => {
  const signIn = new SignIn(lets)
  for (const event of path) signIn.step(event)
  return signIn
}

export interface Walked {
  /** Each state by its print, in the order they were first reached. */
  readonly states: ReadonlySet<string>
  readonly tags: ReadonlySet<CredentialStateTag>
  /** Each rule that didn't hold, with a shortest path to where it didn't. */
  readonly broken: ReadonlyMap<string, ReadonlyArray<string>>
  /** Whether it ended with nothing left to visit, as far as it was asked to go. */
  readonly ended: boolean
}

/** Visits each state a sign-in can reach, the nearest first, and goes on from each where the rules hold. */
export function walk(lets: Lets, mostStates: number, furthest = Number.POSITIVE_INFINITY): Walked {
  const states = new Set<string>()
  const tags = new Set<CredentialStateTag>()
  const broken = new Map<string, ReadonlyArray<string>>()
  const visit = (signIn: SignIn, path: ReadonlyArray<string>) => {
    const { broken: rules, print, tag } = signIn
    for (const rule of rules) if (!broken.has(rule)) broken.set(rule, path)
    if (states.has(print)) return []
    states.add(print)
    if (tag !== undefined) tags.add(tag)
    return rules.length > 0 ? [] : [{ signIn, path }]
  }
  let nearest = visit(new SignIn(lets), [])
  for (let far = 0; far < furthest && nearest.length > 0 && states.size < mostStates; far++)
    nearest = nearest.flatMap(({ signIn, path }) => {
      const events = [...signIn.events.keys()]
      return events.flatMap((event, index) => {
        // The last event goes to the sign-in that is there already.
        const next = index === events.length - 1 ? signIn : signInAfter(lets, path)
        next.step(event)
        return visit(next, [...path, event])
      })
    })
  return { states, tags, broken, ended: nearest.length === 0 || states.size < mostStates }
}
