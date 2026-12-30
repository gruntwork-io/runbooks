import { Deferred, Effect, Exit, Option, Redacted, Schema, type Scope, Stream } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import type {
  CredentialEnv,
  CredentialProvider,
  Identity,
  ProviderInfo,
} from "../credential/provider.ts"

export const ACCOUNTS = ["111", "222"]

/** How the provider may answer. */
export const Answering = Schema.Struct({
  /** The calls it answers in the order they were asked: all of them, or all but a look for a lost login. */
  inOrder: Schema.optionalKey(Schema.Literals(["all", "all but looks"])),
  /** It refuses more: a sign-in lacks a scope, an account needs a sign-in of its own, a login has expired. */
  refusesMore: Schema.optionalKey(Schema.Literal(true)),
  /** The account is chosen in the form, before the sign-in, and the provider holds its login in memory, as GitAuth does. */
  choosesFirst: Schema.optionalKey(Schema.Literal(true)),
  /** A look can find the login at the other account. */
  movesAccount: Schema.optionalKey(Schema.Literal(true)),
  /** A look can find someone else's login. */
  findsOthers: Schema.optionalKey(Schema.Literal(true)),
  /** A sign-in to an account can be someone else's. */
  signsInOthers: Schema.optionalKey(Schema.Literal(true)),
})
export type Answering = typeof Answering.Type

/** One open provider. A `login` of 0 is none, and each sign-in makes the next number. */
export interface Opened {
  login: number
  account: string | undefined
  alive: boolean
}

type Answers<A> = Readonly<{ [answer: string]: () => Effect.Effect<A, CredentialError> }>

export interface Asked {
  readonly at: Opened
  readonly what: string
  readonly turn: number | undefined
  readonly upon: string
  readonly answers: ReadonlyArray<string>
  readonly answer: (how: string) => void
}

const LOOK = "detect held"

const failed = (kind: CredentialError["kind"]) =>
  Effect.fail(new CredentialError({ kind, message: kind }))

const identityOf = (principal: string, account?: string): Identity => ({
  principal,
  kind: "user",
  method: "sso",
  targets: account === undefined ? {} : { account: { id: account, name: account } },
})

const found = (principal: string, account: string) =>
  Effect.succeed(Option.some({ identity: identityOf(principal, account), source: "env" }))

const tokenOf = (account: string, login: number) => Redacted.make(`${account}-${login}`)

export const heldIn = (token: Redacted.Redacted<string> | undefined) => {
  const [account = "", login = ""] = token === undefined ? [] : Redacted.value(token).split("-")
  return { account, login: Number(login) }
}

export const loginIn = (env: CredentialEnv) =>
  heldIn(env.values.find(({ name }) => name === "CLOUD_TOKEN")?.value)

/** A provider of one credential block that answers a call only when a test says how. */
export class AskedProvider {
  asked: ReadonlyArray<Asked> = []
  readonly opened = new Map<CredentialProvider, Opened>()
  readonly signedOut = new Set<number>()
  private readonly others = new Set<number>()
  /** Each login whose place a sign-in gave to another person's. */
  readonly became = new Map<number, number>()
  private logins = 0
  private readonly answering: Answering
  private readonly now: () => { readonly turn: number | undefined; readonly upon: string }

  constructor(
    answering: Answering,
    now: AskedProvider["now"] = () => ({ turn: undefined, upon: "" }),
  ) {
    this.answering = answering
    this.now = now
  }

  /** The calls it may answer next. */
  get next(): ReadonlyArray<Asked> {
    const { inOrder } = this.answering
    const working = new Set<Opened>()
    return this.asked.filter(({ at, what }) => {
      if (inOrder !== undefined && working.has(at)) return false
      if (inOrder !== "all but looks" || !what.startsWith(LOOK)) working.add(at)
      return true
    })
  }

  whose(login: number) {
    return this.others.has(login) ? "bob" : "ada"
  }

  loses(at: Opened) {
    at.login = 0
    at.account = undefined
  }

  private ends(at: Opened) {
    this.loses(at)
    for (const call of this.asked.filter((each) => each.at === at)) call.answer("it ended")
  }

  private signsIn(at: Opened, account: string | undefined, login = ++this.logins) {
    at.login = login
    at.account = account
  }

  private latest(login: number): number {
    const next = this.became.get(login)
    return next === undefined ? login : this.latest(next)
  }

  private signsInOther(at: Opened) {
    const before = at.login
    this.signsIn(at, at.account)
    this.others.add(at.login)
    this.became.set(before, at.login)
    return Effect.void
  }

  private ask<A>(at: Opened, what: string, answers: Answers<A>): Effect.Effect<A, CredentialError> {
    return Effect.suspend(() => {
      if (!at.alive) return failed("providerFailed")
      const answered = Deferred.makeUnsafe<A, CredentialError>()
      const drop = () => {
        this.asked = this.asked.filter((each) => each !== call)
      }
      const call: Asked = {
        at,
        what,
        ...this.now(),
        answers: Object.keys(answers),
        answer: (how) => {
          drop()
          Deferred.doneUnsafe(
            answered,
            Effect.suspend(answers[how] ?? (() => failed("providerFailed"))),
          )
        },
      }
      this.asked = [...this.asked, call]
      return Effect.onExit(Deferred.await(answered), (exit) =>
        Effect.sync(() => {
          drop()
          // Stopping a call ends the plugin's process, and the next call goes to one with no login.
          if (Exit.hasInterrupts(exit)) this.ends(at)
        }),
      )
    })
  }

  private get info(): ProviderInfo {
    const { choosesFirst, refusesMore } = this.answering
    return {
      methods: [{ name: "sso", label: "SSO", fields: [] }],
      levels: [
        {
          name: "account",
          label: "Account",
          chosen: choosesFirst === undefined ? "afterSignIn" : "beforeSignIn",
          ...(refusesMore === undefined ? {} : { reach: true }),
        },
      ],
      sources: ["env"],
      requirements: [],
      names: ["CLOUD_TOKEN"],
    }
  }

  private detect(at: Opened, held: { readonly account: string; readonly login: number }) {
    const login = this.latest(held.login)
    if (this.signedOut.has(login)) return Effect.succeed(Option.none())
    const finds = (account: string) => () => {
      this.signsIn(at, account, login)
      return found(this.whose(login), account)
    }
    const findsOther = () => {
      this.signsIn(at, held.account)
      this.others.add(at.login)
      return found(this.whose(at.login), held.account)
    }
    const other = ACCOUNTS.find((account) => account !== held.account) ?? held.account
    return this.ask(at, `${LOOK} ${held.account}`, {
      ok: finds(held.account),
      ...(this.answering.movesAccount === undefined ? {} : { elsewhere: finds(other) }),
      ...(this.answering.findsOthers === undefined ? {} : { "someone else": findsOther }),
      none: () => Effect.succeed(Option.none()),
      timedOut: () => failed("timedOut"),
    })
  }

  private select(at: Opened, account: string) {
    const { inOrder, refusesMore } = this.answering
    const before = at.account
    const takes = () => {
      if (at.login > 0) at.account = account
    }
    const refuses = () => {
      if (at.account === account) at.account = before
    }
    // It can take the account before it answers, but not before its turn.
    if (inOrder === undefined) takes()
    return this.ask(at, `select ${account}`, {
      ok: () => {
        if (at.login === 0) return failed("notSignedIn")
        takes()
        return Effect.succeed(identityOf(this.whose(at.login), account))
      },
      accessDenied: () => {
        refuses()
        return failed("accessDenied")
      },
      timedOut: () => {
        takes()
        return failed("timedOut")
      },
      ...(refusesMore === undefined
        ? {}
        : {
            interactionRequired: () => {
              refuses()
              return Effect.fail(
                new CredentialError({
                  kind: "interactionRequired",
                  message: "interactionRequired",
                  interaction: { level: "account", id: account },
                }),
              )
            },
          }),
    })
  }

  private providerAt(at: Opened): CredentialProvider {
    const { choosesFirst, refusesMore } = this.answering
    return {
      describe: Effect.succeed(this.info),
      detect: ([source]) =>
        source?.kind === "values"
          ? this.detect(at, heldIn(source.values["CLOUD_TOKEN"]?.value))
          : this.ask(at, "detect", {
              ok: () => {
                this.signsIn(at, "111")
                return found("ada", "111")
              },
              none: () => Effect.succeed(Option.none()),
              providerFailed: () => failed("providerFailed"),
            }),
      signIn: (_method, _fields, { pins: { account } }) =>
        Stream.fromEffect(
          this.ask(at, account === undefined ? "signIn" : `signIn ${account}`, {
            ok: () => {
              this.signsIn(at, account ?? "111")
              return Effect.succeed({
                _tag: "SignedIn" as const,
                identity: identityOf("ada", account),
              })
            },
            accessDenied: () => failed("accessDenied"),
            ...(refusesMore === undefined
              ? {}
              : { requirementNotMet: () => failed("requirementNotMet") }),
          }),
        ),
      targets: () =>
        this.ask(at, "targets", {
          ok: () => Effect.succeed(ACCOUNTS.map((id) => ({ id, name: id }))),
          accessDenied: () => failed("accessDenied"),
        }),
      select: ({ account }) => Effect.suspend(() => this.select(at, account ?? "")),
      env: this.ask(at, "env", {
        ok: () =>
          at.login > 0 && at.account !== undefined
            ? Effect.succeed({
                values: [
                  {
                    name: "CLOUD_TOKEN",
                    value: tokenOf(at.account, at.login),
                    sensitive: true,
                    to: ["env" as const],
                    file: false,
                  },
                ],
                expiresAt: Option.none(),
              })
            : failed("notSignedIn"),
        ...(choosesFirst === undefined ? { timedOut: () => failed("timedOut") } : {}),
        ...(refusesMore === undefined ? {} : { expired: () => failed("expired") }),
      }),
      signOut: this.ask(at, "signOut", {
        ok: () => {
          if (at.login > 0) this.signedOut.add(at.login)
          this.loses(at)
          return Effect.void
        },
        providerFailed: () => failed("providerFailed"),
      }),
      ...(refusesMore === undefined
        ? {}
        : {
            signInTo: () =>
              Stream.fromEffectDrain(
                this.ask(at, "signInTo", {
                  ok: () => Effect.void,
                  accessDenied: () => failed("accessDenied"),
                  ...(this.answering.signsInOthers === undefined
                    ? {}
                    : { "someone else": () => this.signsInOther(at) }),
                }),
              ),
          }),
    }
  }

  readonly open = (): Effect.Effect<CredentialProvider, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const at: Opened = { login: 0, account: undefined, alive: true }
        const provider = this.providerAt(at)
        this.opened.set(provider, at)
        return provider
      }),
      (provider) =>
        Effect.sync(() => {
          const at = this.opened.get(provider)
          if (at === undefined) return
          at.alive = false
          this.ends(at)
        }),
    )
}
