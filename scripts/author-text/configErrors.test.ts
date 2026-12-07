import { describe, it } from "bun:test"
import * as registry from "@runbooks/blocks"
import type { Entry, Registry } from "@runbooks/blocks-core/registry"
import type { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import type { ParseResult } from "@runbooks/core/document/document"
import { INVISIBLE_CHARACTER, markedOneLine } from "@runbooks/core/document/invisible"
import { parseRunbook, type WrittenProp, writtenProps } from "@runbooks/core/document/parse"

// A configuration error or warning quotes the author's words: a block's id,
// a prop's name, a value, a reference. A runbook may hold a 200,000-character
// value or a right-to-left override in any of them, so a message that quotes
// one as it is fills a terminal, or shows a reader something other than what
// the runbook says. Each registered tag is parsed with each prop it takes
// written hostile, with a long id, a dependency cycle, an output no block
// declares, a prop it doesn't take and the deprecated ids a block still
// reads. The message, location, suggestion and expected of every error and
// warning the parse gives must be one line, hold no character a reader
// doesn't see as it is, and be at most MAX_CHARACTERS long.
//
// It imports the registry, the parser and the invisible-character rule only:
// it reads what a parse lists, not how a message is built. A message only a
// run, the window or an agent gives is not checked here.

/** The most characters one text of an error or warning may hold: a name quoted is cut at 60 (`said`) and a path at 1,024, so a message holds several and no 10,000-character value. */
const MAX_CHARACTERS = 2_000

/** A case that fails today: the full name of its test, and why it is safe until it is fixed. */
interface Exemption {
  readonly name: string
  readonly reason: string
}

/**
 * The cases that fail on the tree today, each by its test's name in full
 * (the tag, then the case). This list only shrinks: an entry is removed when
 * its case is fixed, and none is added without the reason it is safe. A case
 * that passes with an entry fails the test, so the list can't go stale.
 */
const CONFIG_ERROR_EXEMPTIONS: ReadonlyArray<Exemption> = []

/** What an author writes that the parser quotes, ten thousand characters of it. */
const LONG = 10_000

const long = (character: string): string => character.repeat(LONG)

/** A right-to-left override and a zero-width space. */
const MARK = String.fromCodePoint(0x202e, 0x200b)

/** `character`, the marks, then a long run of it: a text that is both marked and long. */
const marked = (character: string): string => `${character}${MARK}${long(character)}`

/** A template that reads an output of a block, both names long. */
const OUTPUT_TEMPLATE = `{{ .outputs.${long("m")}.${long("o")} }}`

/** The value of a prop, as an attribute, in each shape a prop's schema reads. */
const VALUES: Readonly<Record<string, string>> = {
  text: `"${marked("v")}"`,
  long: `"${long("v")}"`,
  http: `"http://${marked("h")}"`,
  httpTemplateMarked: `"http://{{ .outputs.mint.host${MARK} }}"`,
  httpTemplateLong: `"http://{{ .outputs.mint.host ${long("t")} }}"`,
  HTTPS: `"HTTPS://${long("s")}{{ .outputs.mint.host }}"`,
  template: `"${OUTPUT_TEMPLATE}"`,
  list: `{["${long("l")}", "ok"]}`,
  markedList: `{["${marked("l")}", "ok"]}`,
}

/** A block that gives the output `host`, which the values above read. */
const MINT = `<Command id="mint" command="make" outputs={["host"]} />`

/** A runbook's text, one block per paragraph. */
const runbook = (...blocks: ReadonlyArray<string>): string => `${blocks.join("\n\n")}\n`

/**
 * One hostile runbook: a test's name, and the text it parses. The name is the
 * case's own: with its tag, it is the test's name in full, which an
 * exemption names.
 */
interface Case {
  readonly name: string
  readonly runbook: string
}

/** A prop of a tag, once: a chooser's variants and an alias's block may share one. */
const distinctProps = (props: ReadonlyArray<WrittenProp>): ReadonlyArray<WrittenProp> => [
  ...new Map(
    props.map((prop) => [prop.kind === "id" ? "id" : `${prop.kind} ${prop.name}`, prop]),
  ).values(),
]

/**
 * Each prop `tag` takes as written: its block's, an alias's block's, or the
 * union of a chooser's variants'.
 */
const propsOf = (entries: Registry, entry: Entry): ReadonlyArray<WrittenProp> => {
  if ("variants" in entry) return distinctProps(entry.variants.flatMap(writtenProps))
  if ("of" in entry) {
    const named = Object.hasOwn(entries, entry.of) ? entries[entry.of] : undefined
    return named === undefined ? [] : propsOf(entries, named)
  }
  return writtenProps(entry)
}

/** The cases of one registered tag. */
const casesOf = (tag: string, props: ReadonlyArray<WrittenProp>): ReadonlyArray<Case> => {
  const cases: Case[] = []
  for (const prop of props) {
    if (prop.kind === "id") continue
    for (const [shape, value] of Object.entries(VALUES)) {
      const name = `${prop.kind} ${prop.name} ${shape}`
      cases.push({
        name,
        runbook: runbook(MINT, `<${tag} id="${long("b")}" ${prop.name}=${value} />`),
      })
      if (prop.name !== "title")
        cases.push({
          name: `${name} titled`,
          runbook: runbook(MINT, `<${tag} id="b" title="t" ${prop.name}=${value} />`),
        })
    }
  }
  cases.push(
    { name: "long id", runbook: runbook(`<${tag} id="${long("b")}" />`) },
    {
      name: "dependsOn cycle",
      runbook: runbook(
        `<${tag} id="${long("a")}" dependsOn={["${long("c")}"]} />`,
        `<Command id="${long("c")}" command="ls" dependsOn={["${long("a")}"]} />`,
      ),
    },
    {
      name: "outputs named",
      runbook: runbook(
        `<Command id="${long("q")}" command="ls" outputs={["${long("o")}", "ok"]} />`,
        `<${tag} id="b" title="{{ .outputs.${long("q")}.other }}" />`,
      ),
    },
    {
      name: "unknown prop name",
      runbook: runbook(`<${tag} id="b1" ${`p${String.fromCodePoint(0x200c)}${long("a")}`}="v" />`),
    },
  )
  return cases
}

/**
 * The deprecated ids a block still reads: each names a block whose id is
 * long, so the message that says what replaces it quotes the id.
 */
const DEPRECATED_IDS: ReadonlyArray<Case> = [
  {
    name: "githubAuthId names a long id",
    runbook: runbook(
      `<GitClone id="g" title="t" githubAuthId="${long("x")}" />`,
      `<GitHubAuth id="${long("x")}" title="t" />`,
    ),
  },
  {
    name: "awsAuthId names a long id",
    runbook: runbook(
      `<Command id="a" title="t" command="ls" awsAuthId="${long("x")}" githubAuthId="gh" />`,
      `<AwsAuth id="${long("x")}" title="t" />`,
      `<GitHubAuth id="gh" title="t" />`,
    ),
  },
]

/** A configuration error or warning, which a parse lists. */
type Problem = ConfigError | ConfigWarning

/** Every error and warning a parse lists, as the document or the refusal holds them. */
const problemsOf = (result: ParseResult): ReadonlyArray<Problem> =>
  result._tag === "Invalid"
    ? [...result.errors, ...result.warnings]
    : [
        ...result.document.blocks.flatMap((node) =>
          node._tag === "Misconfigured" ? node.errors : [],
        ),
        ...result.document.warnings,
      ]

/** Each string `value` holds, with the path to it: a location's file, its block's tag, its prop. */
const stringsIn = (value: unknown, at: string): ReadonlyArray<readonly [string, string]> =>
  typeof value === "string"
    ? [[at, value]]
    : typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([key, inner]) => stringsIn(inner, `${at}.${key}`))
      : []

/** The texts of a problem a reader gets: what it says, where, and what to write instead. */
const textsOf = (problem: Problem): ReadonlyArray<readonly [string, string]> => [
  ...stringsIn(problem.message, "message"),
  ...stringsIn(problem.location, "location"),
  ...stringsIn(problem.suggestion, "suggestion"),
  ...stringsIn("expected" in problem ? problem.expected : undefined, "expected"),
]

/** The first 120 characters of `text` from near its first character a reader doesn't see, marked, so a failure reads. */
const excerptOf = (text: string): string => {
  const at = Math.max(0, (INVISIBLE_CHARACTER.exec(text)?.index ?? 0) - 40)
  return markedOneLine(Array.from(text.slice(at)).slice(0, 120).join(""))
}

/** What is wrong with `text`, in a reader's words: each way it is too much for a message. */
const wrongWith = (text: string): ReadonlyArray<string> => [
  ...(text.length > MAX_CHARACTERS ? [`${text.length} characters`] : []),
  ...(INVISIBLE_CHARACTER.test(text) ? ["an invisible character as it is"] : []),
  ...(/[\n\r]/.test(text) ? ["a line break"] : []),
]

/** Each way a problem of `runbook` quotes the author's words as it should not, once each. */
const badTexts = (tag: string, name: string, source: string): ReadonlyArray<string> => [
  ...new Set(
    problemsOf(
      parseRunbook(source, registry, { file: "/rb/runbook.mdx", appVersion: "9.9.9" }),
    ).flatMap((problem) =>
      textsOf(problem).flatMap(([field, text]) =>
        wrongWith(text).map(
          (wrong) =>
            `${problem.code} at ${field} of ${tag} ${name}: ${wrong}, from "${excerptOf(text)}"`,
        ),
      ),
    ),
  ),
]

/** The fix a message that quotes too much needs, which every failure ends with. */
const FIX =
  "Quote the author's words where this message is built with said() (packages/core/src/domain/boilerplate/said.ts) or markedOneLine/markedOneLineWithin (packages/core/src/document/invisible.ts)."

/**
 * Parses the case's runbook and fails with each text it quotes too much of,
 * unless the case is exempt, when it fails if every text is as it should be.
 */
const check = (tag: string, test: Case): void => {
  const name = `${tag} ${test.name}`
  const bad = badTexts(tag, test.name, test.runbook)
  const exemption = CONFIG_ERROR_EXEMPTIONS.find((entry) => entry.name === name)
  if (exemption === undefined && bad.length > 0) throw new Error(`${bad.join("\n")}\n${FIX}`)
  if (exemption !== undefined && bad.length === 0)
    throw new Error(`remove this entry from CONFIG_ERROR_EXEMPTIONS: ${name} now passes`)
}

/** The full name of each test below, which an exemption must be one of. */
const NAMES = new Set<string>()

for (const [tag, entry] of Object.entries(registry satisfies Registry)) {
  describe(tag, () => {
    for (const test of casesOf(tag, propsOf(registry, entry))) {
      NAMES.add(`${tag} ${test.name}`)
      it(test.name, () => check(tag, test))
    }
  })
}

describe("deprecated ids", () => {
  for (const test of DEPRECATED_IDS) {
    NAMES.add(`deprecated ids ${test.name}`)
    it(test.name, () => check("deprecated ids", test))
  }
})

describe("exemptions", () => {
  it("each names a case this test makes", () => {
    const gone = CONFIG_ERROR_EXEMPTIONS.filter((entry) => !NAMES.has(entry.name))
    if (gone.length > 0)
      throw new Error(
        `remove from CONFIG_ERROR_EXEMPTIONS, which makes no such case: ${gone.map((entry) => entry.name).join(", ")}`,
      )
  })
})
