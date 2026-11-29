/**
 * The contract suite's own checks: what its scenarios refuse, and what
 * its account cases report of a provider that breaks the contract. A
 * scripted provider breaks one rule at a time; the fake keeps them all
 * (`../credential/fake.test.ts` runs the suite on it).
 */
import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Stream } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import type { Identity, ProviderConfig, ProviderInfo } from "../credential/provider.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import {
  accountCases,
  type ContractDetection,
  type ContractNamedSignIn,
  type ContractSignIn,
  ContractScenarios,
  type CredentialSubject,
  decodeScenarios,
  withCase,
  FAKE_SCENARIOS,
} from "./credentialProviderContract.ts"
import {
  type ProviderCall,
  type ScriptedProvider,
  testCredentialProviders,
} from "./TestCredentialProviders.ts"
import { testFileSystem } from "./TestFileSystem.ts"

const HOME = "/home/case"
const STATE = "/case/state/s1/block"
const CREDENTIALS = `${STATE}/credentials`
/** What a scenario gives: the suite must never report it. */
const SECRET = "scenario-secret-0001"

/** One rule the scripted provider breaks. */
type Fault =
  | "undeclaredName"
  | "secretNotSensitive"
  | "givenToNothing"
  | "fileOutside"
  | "fileReadable"
  | "keepsFile"
  | "keepsLogin"
  | "rewritesHomeFile"
  | "removesHomeFile"
  | "quotesSecret"
  | "diesQuotingSecret"
  | "ignoresPins"
  | "unmetUnnamed"

const INFO: ProviderInfo = {
  methods: [
    {
      name: "token",
      label: "Token",
      fields: [{ name: "token", label: "Token", required: true, secret: true }],
    },
  ],
  levels: [],
  sources: ["cli"],
  requirements: [],
  names: ["P_TOKEN", "P_FILE"],
}

const identity = (method: string): Identity => ({
  principal: "scripted@example.com",
  kind: "user",
  method,
  targets: {},
})

/**
 * A provider that finds its token in `P_TOKEN`, in the file `P_TOKEN_FILE`
 * names (by `tokenFile`), in a values source's `P_TOKEN` or the file its
 * `P_TOKEN_FILE` names, or in `cli`; env
 * gives it and a credentials file in the state folder; signOut deletes
 * the file. Each fault breaks one rule.
 */
const scripted =
  (faults: ReadonlyArray<Fault>, typed: Array<Readonly<Record<string, string>>> = []) =>
  (config: ProviderConfig, files: FileSystemShape): ScriptedProvider => {
    const has = (fault: Fault) => faults.includes(fault)
    const variable = (name: string) =>
      Option.map(Option.fromUndefinedOr(config.environment.get(name)), Redacted.value)
    let token: string | undefined
    const found = (value: string, method: string, source: string) =>
      Effect.gen(function* () {
        if (has("quotesSecret"))
          return yield* new CredentialError({
            kind: "accessDenied",
            message: `The token ${value} is not one it knows.`,
          })
        if (has("diesQuotingSecret")) return yield* Effect.die(new Error(`It broke on ${value}.`))
        token = value
        return Option.some({ identity: identity(method), source })
      })
    return {
      info: INFO,
      detect: (sources) =>
        Effect.gen(function* () {
          for (const source of sources) {
            if (source.kind === "env") {
              const prefix = Option.getOrElse(source.prefix, () => "")
              const direct = variable(`${prefix}P_TOKEN`)
              if (Option.isSome(direct)) return yield* found(direct.value, "env", "env")
              const file = variable(`${prefix}P_TOKEN_FILE`)
              if (Option.isNone(file)) continue
              const text = yield* Effect.orDie(files.readFile(file.value))
              return yield* found(text.trim(), "tokenFile", "env")
            }
            if (source.kind === "values") {
              const value = source.values["P_TOKEN"]
              if (value !== undefined)
                return yield* found(Redacted.value(value.value), "values", source.from)
              const file = source.values["P_TOKEN_FILE"]
              if (file === undefined) continue
              const text = yield* Effect.orDie(files.readFile(Redacted.value(file.value)))
              return yield* found(text.trim(), "tokenFile", source.from)
            }
            if (source.kind === "named" && source.name === "cli")
              return yield* found("scripted-cli-token", "cli", "cli")
          }
          return Option.none()
        }),
      signIn: (method, fields, constraints) =>
        Stream.fromEffect(
          Effect.gen(function* () {
            // Its one login is at no pin, and meets no requirement.
            if (Object.keys(constraints.pins).length > 0 && !has("ignoresPins"))
              return yield* new CredentialError({
                kind: "pinMismatch",
                message: "Its login is at no pin.",
              })
            if (constraints.requirements.length > 0)
              return yield* new CredentialError({
                kind: "requirementNotMet",
                message: "Its login meets no requirement.",
                ...(has("unmetUnnamed") ? {} : { unmet: constraints.requirements }),
              })
            typed.push(
              Object.fromEntries(
                Object.entries(fields).map(([name, value]) => [name, Redacted.value(value)]),
              ),
            )
            token = Redacted.value(fields["token"] ?? Redacted.make(""))
            return { _tag: "SignedIn" as const, identity: identity(method) }
          }),
        ),
      env: Effect.gen(function* () {
        if (token === undefined)
          return yield* new CredentialError({ kind: "notSignedIn", message: "Sign in first." })
        const file = has("fileOutside") ? "/case/state/s1/credentials" : CREDENTIALS
        yield* Effect.orDie(
          files.writeFile(file, token, { mode: has("fileReadable") ? 0o644 : 0o600 }),
        )
        return {
          values: [
            {
              name: "P_TOKEN",
              value: Redacted.make(token),
              sensitive: !has("secretNotSensitive"),
              to: has("givenToNothing") ? [] : ["env" as const],
              file: false,
            },
            {
              name: "P_FILE",
              value: Redacted.make(file),
              sensitive: false,
              to: ["env" as const],
              file: true,
            },
            ...(has("undeclaredName")
              ? [
                  {
                    name: "P_UNDECLARED",
                    value: Redacted.make("x"),
                    sensitive: false,
                    to: ["env" as const],
                    file: false,
                  },
                ]
              : []),
          ],
          expiresAt: Option.none(),
        }
      }),
      signOut: Effect.gen(function* () {
        if (!has("keepsLogin")) token = undefined
        if (!has("keepsFile")) yield* Effect.orDie(files.rm(CREDENTIALS, { force: true }))
        const tokenFile = variable("P_TOKEN_FILE")
        if (Option.isNone(tokenFile)) return
        if (has("removesHomeFile")) yield* Effect.orDie(files.rm(tokenFile.value))
        if (has("rewritesHomeFile")) {
          // The same length, other bytes.
          const text = yield* Effect.orDie(files.readFile(tokenFile.value))
          yield* Effect.orDie(files.writeFile(tokenFile.value, text.toUpperCase()))
        }
      }),
    }
  }

/** What the provider found set up when it was opened: its environment, and HOME's files with their modes. */
interface Seen {
  readonly environment: Readonly<Record<string, string>>
  readonly files: Readonly<Record<string, { readonly content: string; readonly mode: number }>>
}

/** A subject whose provider is `scripted(faults)`, on a filesystem of its own per case, with HOME in it. */
const subjectOf = (
  faults: ReadonlyArray<Fault>,
  scenarios: ContractScenarios,
  options: { readonly home?: boolean } = {},
) => {
  const seen: Array<Seen> = []
  const typed: Array<Readonly<Record<string, string>>> = []
  const subject: CredentialSubject = {
    scenarios,
    open: async () => {
      const fs = testFileSystem({}, [HOME])
      const calls: Array<ProviderCall> = []
      return {
        layer: Layer.merge(
          testCredentialProviders(
            {
              scripted: (config) => {
                const written = Effect.runSync(
                  Effect.orDie(fs.readdir(`${HOME}/.p`)).pipe(Effect.orElseSucceed(() => [])),
                )
                seen.push({
                  environment: Object.fromEntries(
                    [...config.environment].map(([name, value]) => [name, Redacted.value(value)]),
                  ),
                  files: Object.fromEntries(
                    written.map((name) => {
                      const at = `${HOME}/.p/${name}`
                      const content = Effect.runSync(Effect.orDie(fs.readFile(at)))
                      const mode = Option.getOrElse(
                        Effect.runSync(Effect.orDie(fs.stat(at))).mode,
                        () => -1,
                      )
                      return [at, { content, mode }]
                    }),
                  ),
                })
                return scripted(faults, typed)(config, fs)
              },
            },
            calls,
          ),
          Layer.succeed(FileSystem, fs),
        ),
        provider: "scripted",
        config: {
          stateDir: STATE,
          environment: new Map([
            ...(options.home === false ? [] : [["HOME", Redacted.make(HOME)] as const]),
            ["PATH", Redacted.make("/usr/bin")] as const,
          ]),
          caBundleFile: Option.none(),
          proxy: Option.none(),
          settings: {},
        },
        release: async () => {},
      }
    },
  }
  return { subject, seen, typed }
}

const ENV: ContractDetection = {
  name: "the variable",
  sources: [{ kind: "env" }],
  environment: { P_TOKEN: SECRET },
  expect: { source: "env", method: "env" },
}

const FILE: ContractDetection = {
  name: "the token file",
  sources: [{ kind: "env" }],
  environment: { P_TOKEN_FILE: "${HOME}/.p/token" },
  files: { ".p/token": `${SECRET}\n` },
  expect: { source: "env", method: "tokenFile" },
}

const VALUES: ContractDetection = {
  name: "a block's outputs",
  sources: [{ kind: "values", from: "keys", values: { P_TOKEN: { value: SECRET, secret: true } } }],
  expect: { source: "keys" },
}

const WITH_FILE: ContractNamedSignIn = {
  name: "a token beside a token file",
  method: "token",
  fields: { token: SECRET },
  environment: { P_TOKEN_FILE: "${HOME}/.p/token" },
  files: { ".p/token": "another-token-0002\n" },
}

/** A sign-in at a pin the scripted provider's login is not at. */
const PIN_MISMATCH: ContractSignIn = {
  method: "token",
  fields: { token: SECRET },
  pins: { account: "999" },
}

/** A sign-in with a requirement the scripted provider's login does not meet. */
const REQUIREMENT_NOT_MET: ContractSignIn = {
  method: "token",
  fields: { token: SECRET },
  requirements: [{ kind: "scopes", scopes: ["admin"] }],
}

/** The account every scenario here has, but for the pin and requirement cases. */
const BASE_ACCOUNT = {
  signIn: { method: "token", fields: { token: SECRET } },
  expired: { method: "token", fields: { token: SECRET } },
  secretNames: ["P_TOKEN"],
}

const scenariosWith = (
  account: Partial<NonNullable<ContractScenarios["account"]>>,
): ContractScenarios => ({
  invalidSignIns: [],
  waitingSignIn: { method: "token", fields: {} },
  account: {
    ...BASE_ACCOUNT,
    pinMismatch: PIN_MISMATCH,
    requirementNotMet: REQUIREMENT_NOT_MET,
    ...account,
  },
})

/** The problems of the case named `name` against a provider with `faults`. */
const problemsOf = async (
  name: string,
  faults: ReadonlyArray<Fault>,
  scenarios: ContractScenarios,
  options: { readonly home?: boolean } = {},
) => {
  const found = accountCases(subjectOf(faults, scenarios, options).subject).find(
    (each) => each.name === name,
  )
  if (found === undefined) throw new Error(`No case is named ${name}.`)
  return found.problems()
}

describe("the contract suite's account cases", () => {
  it("register a detects case for each detection path and the sign-in cases for each sign-in, each finding nothing wrong with a provider that keeps the contract", async () => {
    const { subject, seen } = subjectOf(
      [],
      scenariosWith({ detections: [ENV, FILE, VALUES], signIns: [WITH_FILE] }),
    )
    const cases = accountCases(subject)
    expect(cases.map((each) => each.name)).toEqual([
      "signs in, and env gives declared names only, its secrets sensitive and its files owner-only in the state folder",
      "shows no secret typed into a sign-in in its prompts or its identity",
      "signs out, deleting every file it wrote, and env answers notSignedIn",
      "signs in with a token beside a token file, and env gives declared names only, its secrets sensitive and its files owner-only in the state folder",
      "shows no secret typed into the sign-in with a token beside a token file in its prompts or its identity",
      "signs out after signing in with a token beside a token file, deleting every file it wrote and leaving HOME's as written, and env answers notSignedIn",
      "detects the variable",
      "detects the token file",
      "detects a block's outputs",
      "answers pinMismatch for a pin the login cannot reach",
      "answers requirementNotMet, saying what is unmet",
    ])
    const problems: Array<readonly [string, ReadonlyArray<string>]> = []
    for (const each of cases) problems.push([each.name, await each.problems()])
    expect(problems.filter(([, found]) => found.length > 0)).toEqual([])
    // The token file case's provider: ${HOME} expanded over the case's environment, its file written owner-only first.
    expect(seen[7]).toEqual({
      environment: { HOME, PATH: "/usr/bin", P_TOKEN_FILE: `${HOME}/.p/token` },
      files: { [`${HOME}/.p/token`]: { content: `${SECRET}\n`, mode: 0o600 } },
    })
  })

  it("register the pin case and the requirement case only when the scenarios give them", () => {
    const namesWith = (account: {
      readonly pinMismatch?: ContractSignIn
      readonly requirementNotMet?: ContractSignIn
    }) =>
      accountCases(
        subjectOf([], { ...scenariosWith({}), account: { ...BASE_ACCOUNT, ...account } }).subject,
      )
        .map((each) => each.name)
        .filter((name) => name.startsWith("answers "))
    expect(namesWith({})).toEqual([])
    expect(namesWith({ pinMismatch: PIN_MISMATCH })).toEqual([
      "answers pinMismatch for a pin the login cannot reach",
    ])
    expect(namesWith({ requirementNotMet: REQUIREMENT_NOT_MET })).toEqual([
      "answers requirementNotMet, saying what is unmet",
    ])
  })

  it("reports a provider that signs in at pins its login cannot reach, or names nothing unmet", async () => {
    const scenarios = scenariosWith({})
    expect(
      await problemsOf(
        "answers pinMismatch for a pin the login cannot reach",
        ["ignoresPins"],
        scenarios,
      ),
    ).toEqual(["the sign-in succeeded at pins its login cannot reach"])
    expect(
      await problemsOf(
        "answers requirementNotMet, saying what is unmet",
        ["unmetUnnamed"],
        scenarios,
      ),
    ).toEqual(["requirementNotMet named nothing unmet"])
  })

  it("runs the fake's scenarios: every detection path and sign-in it has", () => {
    const account = FAKE_SCENARIOS.account
    expect(account?.detections?.map((each) => each.expect.source)).toEqual([
      "env",
      "env",
      "env",
      "cli",
      "keys",
    ])
    expect(account?.signIns?.map((each) => each.method)).toEqual(["browser", "token"])
  })

  it.each<
    [string, ReadonlyArray<Fault>, ContractDetection, ReadonlyArray<string>, ReadonlyArray<string>]
  >([
    [
      "a name describe does not declare",
      ["undeclaredName"],
      ENV,
      ["P_TOKEN"],
      ["env gave P_UNDECLARED, which describe does not declare"],
    ],
    [
      "a secret by its name, not marked sensitive",
      ["secretNotSensitive"],
      ENV,
      ["P_TOKEN"],
      ["env gave P_TOKEN, a secret, not marked sensitive"],
    ],
    [
      "a secret a values source gave, not marked sensitive",
      ["secretNotSensitive"],
      VALUES,
      [],
      ["env gave P_TOKEN, a secret, not marked sensitive"],
    ],
    [
      "a value given to nothing",
      ["givenToNothing"],
      ENV,
      ["P_TOKEN"],
      ["env gave P_TOKEN to neither env nor outputs"],
    ],
    [
      "a file outside the state folder",
      ["fileOutside"],
      ENV,
      ["P_TOKEN"],
      ["env named P_FILE a file outside the state folder"],
    ],
    [
      "a file others can read",
      ["fileReadable"],
      ENV,
      ["P_TOKEN"],
      ["env named P_FILE a file that is not owner-only"],
    ],
    [
      "a file signOut leaves",
      ["keepsFile"],
      ENV,
      ["P_TOKEN"],
      ["signOut left credentials in the state folder"],
    ],
    [
      "a login signOut keeps",
      ["keepsLogin"],
      ENV,
      ["P_TOKEN"],
      ["env answered succeeded after signOut, not notSignedIn"],
    ],
    [
      "a HOME file signOut rewrites",
      ["rewritesHomeFile"],
      FILE,
      ["P_TOKEN"],
      [".p/token under HOME is not as the case wrote it"],
    ],
    [
      "a HOME file signOut deletes",
      ["removesHomeFile"],
      FILE,
      ["P_TOKEN"],
      [".p/token under HOME is gone"],
    ],
    [
      "a login in another source, by another method",
      [],
      { ...ENV, expect: { source: "cli", method: "tokenFile" } },
      ["P_TOKEN"],
      ["detect found the login in env, not cli", "detect found the login by env, not tokenFile"],
    ],
    [
      "no login",
      [],
      { ...ENV, environment: {} },
      ["P_TOKEN"],
      ["detect found no login in its sources"],
    ],
  ])("detects: reports %s", async (_, faults, detection, secretNames, expected) => {
    const problems = await problemsOf(
      `detects ${detection.name}`,
      faults,
      scenariosWith({ detections: [detection], secretNames }),
    )
    expect(problems).toEqual(expected)
  })

  it("types ${HOME} in a sign-in's field as the case's HOME", async () => {
    const { subject, typed } = subjectOf(
      [],
      scenariosWith({
        signIns: [{ name: "a key file", method: "token", fields: { token: "${HOME}/.p/key" } }],
      }),
    )
    const [signIn] = accountCases(subject).filter((each) => each.name.startsWith("signs in with"))
    expect(await signIn?.problems()).toEqual([])
    expect(typed).toEqual([{ token: `${HOME}/.p/key` }])
  })

  it("writes ${HOME} in a file's text, and gives it in a values source's value, as the case's HOME", async () => {
    const inFile: ContractDetection = {
      ...FILE,
      name: "a file naming another",
      files: { ...FILE.files, ".p/config": "token_file = ${HOME}/.p/token\n" },
    }
    const inValues: ContractDetection = {
      name: "a block's file",
      sources: [
        {
          kind: "values",
          from: "keys",
          values: { P_TOKEN_FILE: { value: "${HOME}/.p/token", secret: false } },
        },
      ],
      files: { ".p/token": `${SECRET}\n` },
      expect: { source: "keys", method: "tokenFile" },
    }
    const { subject, seen } = subjectOf([], scenariosWith({ detections: [inFile, inValues] }))
    const cases = accountCases(subject).filter((each) => each.name.startsWith("detects "))
    expect(cases.map((each) => each.name)).toEqual([
      `detects ${inFile.name}`,
      `detects ${inValues.name}`,
    ])
    for (const each of cases) expect(await each.problems()).toEqual([])
    expect(seen.map((each) => each.files[`${HOME}/.p/config`]?.content)).toContain(
      `token_file = ${HOME}/.p/token\n`,
    )
  })

  it("signs out of a named sign-in: reports a HOME file it rewrote or deleted", async () => {
    const name = `signs out after signing in with ${WITH_FILE.name}, deleting every file it wrote and leaving HOME's as written, and env answers notSignedIn`
    const scenarios = scenariosWith({ signIns: [WITH_FILE] })
    expect([
      await problemsOf(name, ["rewritesHomeFile"], scenarios),
      await problemsOf(name, ["removesHomeFile"], scenarios),
      await problemsOf(name, [], scenarios),
    ]).toEqual([
      [".p/token under HOME is not as the case wrote it"],
      [".p/token under HOME is gone"],
      [],
    ])
  })

  it("hides every value its scenario gave from what it reports: an error quoting one, a variable's or a file's, and a defect", async () => {
    const quoted = await Promise.all(
      [ENV, FILE, VALUES].map((detection) =>
        problemsOf(
          `detects ${detection.name}`,
          ["quotesSecret"],
          scenariosWith({ detections: [detection] }),
        ),
      ),
    )
    expect(quoted).toEqual(
      Array(3).fill(["detect answered accessDenied: The token [hidden] is not one it knows."]),
    )
    const died = await problemsOf(
      `detects ${FILE.name}`,
      ["diesQuotingSecret"],
      scenariosWith({ detections: [FILE] }),
    ).then(
      () => "",
      (error: Error) => error.message,
    )
    expect(died).toContain("It broke on [hidden].")
    expect(JSON.stringify([quoted, died])).not.toContain("scenario-secret")
  })

  it("hides, in what any case throws, every value the scenarios give, ${HOME} in one as the case's HOME", async () => {
    // A case with nothing set up, as an offline case is: the values are the main sign-in's and a detection's.
    const { subject } = subjectOf([], scenariosWith({ detections: [FILE] }))
    const thrown = await withCase(subject, "offline", () =>
      Effect.die(new Error(`It broke on ${SECRET} in ${HOME}/.p/token.`)),
    ).then(
      () => "",
      (error: Error) => error.message,
    )
    expect(thrown).toContain("It broke on [hidden] in [hidden].")
    expect(thrown).not.toContain("scenario-secret")
  })

  it("refuses a case that needs a HOME the subject does not give: files, or ${HOME} in a value", async () => {
    const byVariable = {
      ...ENV,
      name: "a variable under HOME",
      environment: { P_TOKEN_FILE: "${HOME}/.p/token" },
    }
    const byValue: ContractDetection = {
      name: "a value under HOME",
      sources: [
        {
          kind: "values",
          from: "keys",
          values: { P_TOKEN_FILE: { value: "${HOME}/.p/token", secret: false } },
        },
      ],
      expect: { source: "keys" },
    }
    const refused = await Promise.all(
      [FILE, byVariable, byValue].map((detection) =>
        problemsOf(`detects ${detection.name}`, [], scenariosWith({ detections: [detection] }), {
          home: false,
        }).then(
          () => "",
          (error: Error) => error.message,
        ),
      ),
    )
    expect(refused).toEqual(
      Array(3).fill("The subject gives the case no HOME, which its files and ${HOME} need."),
    )
    // A case that needs none still runs, beside one that does.
    expect(
      await problemsOf(`detects ${ENV.name}`, [], scenariosWith({ detections: [FILE, ENV] }), {
        home: false,
      }),
    ).toEqual([])
  })
})

describe("the contract suite's scenarios", () => {
  const decode = (input: unknown) => {
    try {
      decodeScenarios(ContractScenarios, input, "scenarios.json")
      return undefined
    } catch (error) {
      return (error as Error).message
    }
  }
  const withAccount = (account: Record<string, unknown>) => ({
    invalidSignIns: [],
    waitingSignIn: { method: "token", fields: {} },
    account: { ...scenariosWith({}).account, ...account },
  })

  it("takes the fake's, and one with every key", () => {
    expect(decode(FAKE_SCENARIOS)).toBeUndefined()
    expect(
      decode(withAccount({ detections: [ENV, FILE, VALUES], signIns: [WITH_FILE] })),
    ).toBeUndefined()
  })

  it("takes an account with no pinMismatch or requirementNotMet, which a provider may have no login for", () => {
    const { pinMismatch: _pins, ...account } = scenariosWith({}).account ?? {}
    expect(
      decode({ invalidSignIns: [], waitingSignIn: { method: "token", fields: {} }, account }),
    ).toBeUndefined()
  })

  it("refuses a missing or malformed entry at its path, quoting no value", () => {
    const message = decode(
      withAccount({
        detections: [
          { name: "a", sources: [{ kind: "env" }], expect: {} },
          {
            name: "b",
            sources: [],
            environment: { HOME: "/elsewhere", "NOT A NAME": SECRET },
            files: { "../outside": SECRET, "/etc/x": SECRET, "a//b": SECRET, "./a": SECRET },
            expect: { source: "env" },
          },
          {
            name: "c",
            sources: [{ kind: "values", from: "keys", values: { T: { value: SECRET } } }],
            expect: { source: "keys" },
            enviroment: { P_TOKEN: SECRET },
          },
          { name: " d", sources: [{ kind: "env" }], expect: { source: "env" } },
        ],
      }),
    )
    for (const line of [
      "scenarios.json holds scenarios the contract suite refuses:",
      "account.detections[0].expect.source: Missing key",
      "account.detections[1].sources: Expected a value with a length of at least 1",
      "account.detections[1].environment.HOME: a name other than HOME",
      "account.detections[1].environment.NOT A NAME: a name a shell can set",
      "account.detections[1].files.../outside: a path relative to the case's HOME",
      "account.detections[1].files./etc/x: a path relative to the case's HOME",
      "account.detections[1].files.a//b: a path relative to the case's HOME",
      "account.detections[1].files../a: a path relative to the case's HOME",
      "account.detections[2].sources[0].values.T.secret: Missing key",
      "account.detections[2].enviroment: Expected no excess property",
      "account.detections[3].name: a name on one line, with no space at either end",
    ])
      expect(message).toContain(line)
    expect(message).not.toContain("scenario-secret")
  })

  it("refuses an expected source that none of a detection's sources gives", () => {
    const message = decode(
      withAccount({
        detections: [
          { ...ENV, sources: [{ kind: "env", prefix: "CI_" }], expect: { source: "env:CI_" } },
          { ...VALUES, name: "named", sources: [{ kind: "named", name: "cli" }] },
          {
            ...VALUES,
            name: "prefixed",
            sources: [{ kind: "env", prefix: "CI_" }, VALUES.sources[0]!],
            expect: { source: "env" },
          },
          {
            ...VALUES,
            name: "cli",
            sources: [{ kind: "named", name: "cli" }],
            expect: { source: "cli" },
          },
        ],
      }),
    )
    const refused =
      "a source it gives: env for an env source, whatever its prefix, a named source's name, or a values source's from"
    expect(message?.split("\n").slice(1)).toEqual([
      `account.detections[0].expect.source: ${refused}`,
      `account.detections[1].expect.source: ${refused}`,
    ])
  })

  it("refuses a name a detection or sign-in before it has", () => {
    const message = decode(
      withAccount({
        detections: [ENV, { ...VALUES, name: ENV.name }],
        signIns: [WITH_FILE, { ...WITH_FILE, fields: {} }],
      }),
    )
    expect(message?.split("\n").slice(1)).toEqual([
      "account.detections[1].name: a name no entry before it has",
      "account.signIns[1].name: a name no entry before it has",
    ])
  })

  it("refuses, once the rest decodes, a name holding a value any entry gives or a run of token characters in one", () => {
    const message = decode(
      withAccount({
        detections: [
          { ...ENV, environment: { P_TOKEN: "env-token-0004" } },
          { ...ENV, name: "the another-token-0002 file", environment: {} },
        ],
        signIns: [
          { ...WITH_FILE, name: "the token file", fields: { token: "a-typed-token-0003" } },
          { name: `the ${SECRET} one`, method: "browser", fields: {} },
        ],
      }),
    )
    const refused =
      "a name holding none of the scenarios' values, nor a run of 8 or more token characters in one, since the test's name is printed"
    expect(message?.split("\n").slice(1)).toEqual([
      `account.detections[1].name: ${refused}`,
      `account.signIns[1].name: ${refused}`,
    ])
    expect(message).not.toContain("scenario-secret")
    expect(message).not.toContain("another-token")
  })
})
