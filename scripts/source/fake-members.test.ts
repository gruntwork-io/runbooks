import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Predicate } from "effect"
import { parseSync, type TSSignature, Visitor } from "oxc-parser"
import * as fakes from "@runbooks/blocks/fakes"
import { FAKE_SCRIPT, type FakeScript } from "@runbooks/core/credential/fake"
import { shrinkOnly } from "@runbooks/core/test-utils/shrinkOnly"

const SHARED = path.resolve(import.meta.dirname, "../../packages/core/src/credential/fake.ts")

/** The members one provider alone sets: the shared fake acts on each in the middle of a step. */
const ONE_PROVIDER: ReadonlyArray<string> = [
  "FakeLogin.roles",
  "FakeLogin.fixedTargets",
  "FakeLogin.foundTargets",
  "FakeLogin.signOutMillis",
  "FakeMethod.unavailable",
  "FakeTarget.domain",
  "FakeTarget.unlisted",
  "FakeTarget.read",
  "FakeChoice.parent",
  "FakeScript.detectFailure",
  "FakeScript.pinnedByName",
  "FakeScript.refusedRead",
  "FakeScript.typedRefusal",
  "FakeScript.reach",
  "FakeScript.reach.level",
  "FakeScript.reach.refused",
  "FakeScript.reach.ownNeedsMfaWords",
  "FakeScript.reach.idPattern",
  "FakeScript.reach.badId",
]

const CEILING = 19

const PROVIDERS: ReadonlyArray<FakeScript> = Object.values(fakes)

/** A method as a script configures it with nothing set on the computer, beside the one it declares. */
const configuredMethods = (script: FakeScript): FakeScript["methods"] => {
  const configured = script.configure?.({}, {}, script.methods)
  return configured === undefined || Predicate.isString(configured) ? [] : configured.methods
}

const partsOf = (script: FakeScript): { readonly [type: string]: ReadonlyArray<object> } => ({
  FakeScript: [script],
  FakeMethod: [...script.methods, ...configuredMethods(script)],
  FakeLogin: script.logins,
  FakeTarget: Object.values(script.targets).flat(),
  FakeChoice: Object.values(script.choices ?? {}).flat(),
  "FakeScript.reach": script.reach === undefined ? [] : [script.reach],
})

/** What a hook answers: every provider with the hook gives all of it. */
const ANSWERS = ["FakeConfigured", "FakeDescription", "FakeRead", "FakeSigningIn"]

interface Declared {
  readonly type: string
  readonly name: string
  readonly optional: boolean
}

const declaredIn = (source: string): ReadonlyArray<Declared> => {
  const found: Declared[] = []
  const members = (type: string, signatures: ReadonlyArray<TSSignature>) => {
    for (const member of signatures) {
      if (member.type !== "TSPropertySignature" || member.key.type !== "Identifier") continue
      const { name } = member.key
      found.push({ type, name, optional: member.optional })
      const inner = member.typeAnnotation?.typeAnnotation
      if (inner?.type === "TSTypeLiteral") members(`${type}.${name}`, inner.members)
    }
  }
  new Visitor({
    TSInterfaceDeclaration: ({ id, body }) => members(id.name, body.body),
  }).visit(parseSync(SHARED, source).program)
  return found
}

const declared = declaredIn(readFileSync(SHARED, "utf8"))

const sets = (script: FakeScript, { type, name }: Declared): boolean =>
  partsOf(script)[type]?.some(
    (part) => Predicate.hasProperty(part, name) && part[name] !== undefined,
  ) === true

/** The generic script is a user too: the service's contract is run against it. */
const isOneProviders = (member: Declared): boolean =>
  !sets(FAKE_SCRIPT, member) && PROVIDERS.filter((script) => sets(script, member)).length === 1

it("keeps no member of the shared sign-in fake that one provider alone sets, but those listed", () => {
  const data = declared.filter(({ type }) => Object.hasOwn(partsOf(FAKE_SCRIPT), type))
  expect(data.length).toBeGreaterThan(30)
  expect(data.filter(isOneProviders).map(({ type, name }) => `${type}.${name}`)).toEqual([
    ...shrinkOnly(ONE_PROVIDER, CEILING),
  ])
})

it("asks a hook for no part of an answer that only one provider would give", () => {
  expect(ANSWERS.filter((type) => !declared.some((member) => member.type === type))).toEqual([])
  expect(declared.filter(({ type, optional }) => ANSWERS.includes(type) && optional)).toEqual([])
})
