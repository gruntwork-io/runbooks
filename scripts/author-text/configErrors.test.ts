import { describe, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as registry from "@runbooks/blocks"
import type { Entry, Registry } from "@runbooks/blocks-core/registry"
import type { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import type { ParseResult } from "@runbooks/core/document/document"
import { INVISIBLE_CHARACTER, markedOneLine } from "@runbooks/core/document/invisible"
import { parseRunbook, type WrittenProp, writtenProps } from "@runbooks/core/document/parse"

// A configuration error or warning quotes the author's words: a block's id,
// a prop's name, a value, a reference. A runbook may hold a 200,000-character
// value, a right-to-left override, a line break or a tab in any of them, so a
// message that quotes one as it is fills a terminal, runs onto a second
// line, or shows a reader something other than what the runbook says. Each
// registered tag is parsed with each prop it takes written hostile, with a
// long id, a dependency cycle, an output no block declares, a prop it
// doesn't take and the deprecated ids a block still reads. The message,
// location, suggestion and expected of every error and warning the parse
// gives must be one line, hold no tab and no character a reader doesn't see
// as it is, and be at most MAX_CHARACTERS long.
//
// A case that writes a prop and lists no error or warning has no message to
// check, so it is not a test: a prop that takes any text lists nothing when
// it is written with a title beside it. Such a case is dropped only if
// configErrors.dropped.txt lists it, for a tag that list names; a tag it
// doesn't name (a block added after it, or a toy block the baseline gate
// adds) is not held to it, and its cases that list nothing are dropped. A
// case that is not written for one prop (a long id, a cycle, an output, an
// unknown prop, a deprecated id) must list one, and fails if it doesn't.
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

/** A right-to-left override, a zero-width space, a line break and a tab. */
const MARK = String.fromCodePoint(0x202e, 0x200b, 0x0a, 0x09)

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
  markedList: `{[${JSON.stringify(marked("l"))}, "ok"]}`,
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

/** The cases that write one prop of `tag` hostile, once with a long id and once with a title. */
const propCases = (tag: string, props: ReadonlyArray<WrittenProp>): ReadonlyArray<Case> =>
  props.flatMap((prop) =>
    prop.kind === "id"
      ? []
      : Object.entries(VALUES).flatMap(([shape, value]) => {
          const name = `${prop.kind} ${prop.name} ${shape}`
          const untitled = {
            name,
            runbook: runbook(MINT, `<${tag} id="${long("b")}" ${prop.name}=${value} />`),
          }
          return prop.name === "title"
            ? [untitled]
            : [
                untitled,
                {
                  name: `${name} titled`,
                  runbook: runbook(MINT, `<${tag} id="b" title="t" ${prop.name}=${value} />`),
                },
              ]
        }),
  )

/** The cases of `tag` that no prop makes: each lists a message for any block. */
const otherCases = (tag: string): ReadonlyArray<Case> => [
  // Twice, so the parser lists the id as taken: a block with no required prop lists nothing for one alone.
  {
    name: "long id",
    runbook: runbook(`<${tag} id="${long("b")}" />`, `<${tag} id="${long("b")}" />`),
  },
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
]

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

/** A case, parsed: what it lists, or the error the parser threw, which the test of the case then fails with. */
interface Listed {
  readonly name: string
  readonly problems: ReadonlyArray<Problem> | Error
}

const listed = ({ name, runbook: source }: Case): Listed => {
  try {
    const result = parseRunbook(source, registry, { file: "/rb/runbook.mdx", appVersion: "9.9.9" })
    return { name, problems: problemsOf(result) }
  } catch (cause) {
    return { name, problems: new Error(`parsing the case threw: ${String(cause)}`, { cause }) }
  }
}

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
  ...(/[\n\r\t]/.test(text) ? ["a line break or a tab"] : []),
]

/** Each way a problem of case `name` of `tag` quotes the author's words as it should not, once each. */
const badTexts = (
  tag: string,
  name: string,
  problems: ReadonlyArray<Problem>,
): ReadonlyArray<string> => [
  ...new Set(
    problems.flatMap((problem) =>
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
 * Fails with each text the case's problems quote too much of, unless the
 * case is exempt, when it fails if every text is as it should be.
 */
const check = (tag: string, test: Listed): void => {
  const name = `${tag} ${test.name}`
  if (test.problems instanceof Error) throw test.problems
  if (test.problems.length === 0)
    throw new Error(
      `${name} reaches no message: change the case so the parser lists an error or a warning for it, or drop it`,
    )
  const bad = badTexts(tag, test.name, test.problems)
  const exemption = CONFIG_ERROR_EXEMPTIONS.find((entry) => entry.name === name)
  if (exemption === undefined && bad.length > 0) throw new Error(`${bad.join("\n")}\n${FIX}`)
  if (exemption !== undefined && bad.length === 0)
    throw new Error(`remove this entry from CONFIG_ERROR_EXEMPTIONS: ${name} now passes`)
}

/** Whether a case lists something: one that writes a prop which takes any text, a list of any strings or a template the parser can't resolve doesn't. */
const reachesMessage = ({ problems }: Listed): boolean =>
  problems instanceof Error || problems.length > 0

/**
 * The file that lists the tags it holds, a `tag <Tag>` line each, and each
 * case of those tags that writes a prop and lists no message, one full name
 * a line, each part sorted. Lines that start with `#` are comments.
 */
const DROPPED_LIST = "configErrors.dropped.txt"

const TAG_LINE = "tag "

const DROPPED_LINES: ReadonlyArray<string> = readFileSync(
  resolve(import.meta.dirname, DROPPED_LIST),
  "utf8",
)
  .split("\n")
  .filter((line) => line !== "" && !line.startsWith("#"))

/**
 * The tags the list holds: each tag registered when it was written, those
 * with no case dropped too. A tag it doesn't name, a block added later or a
 * toy block the baseline gate adds, is not held to it: its cases that list
 * nothing are dropped. A check that every tag is named would fail the toy
 * gate, whose toy changes nothing outside its folder but its registry lines.
 */
const HELD_TAGS: ReadonlyArray<string> = DROPPED_LINES.filter((line) =>
  line.startsWith(TAG_LINE),
).map((line) => line.slice(TAG_LINE.length))

/**
 * Each case of a held tag that writes a prop and lists no error or warning
 * on the tree today: it has nothing to check, and is dropped. This list
 * only shrinks. A case of a held tag dropped that isn't on it fails, as a
 * check that gave it a message is gone (a parser that stops refusing a
 * value); a case on it that lists a message now fails until its entry is
 * removed.
 */
const LISTED_DROPPED: ReadonlyArray<string> = DROPPED_LINES.filter(
  (line) => !line.startsWith(TAG_LINE),
)

/** The full name of each prop case dropped for listing no message, with its tag. */
const DROPPED = new Map<string, string>()

/** The full name of each case that writes a prop, dropped or not. */
const PROP_CASES = new Set<string>()

/** The full name of each test below, which an exemption must be one of. */
const NAMES = new Set<string>()

for (const [tag, entry] of Object.entries(registry satisfies Registry)) {
  describe(tag, () => {
    const props = propCases(tag, propsOf(registry, entry)).map(listed)
    for (const test of props) {
      PROP_CASES.add(`${tag} ${test.name}`)
      if (!reachesMessage(test)) DROPPED.set(`${tag} ${test.name}`, tag)
    }
    const tests = [...props.filter(reachesMessage), ...otherCases(tag).map(listed)]
    for (const test of tests) {
      NAMES.add(`${tag} ${test.name}`)
      it(test.name, () => check(tag, test))
    }
  })
}

describe("deprecated ids", () => {
  for (const test of DEPRECATED_IDS.map(listed)) {
    NAMES.add(`deprecated ids ${test.name}`)
    it(test.name, () => check("deprecated ids", test))
  }
})

describe("cases that list no message", () => {
  it(`are each listed in ${DROPPED_LIST}, for each tag it names`, () => {
    const held = new Set(HELD_TAGS)
    const onTheList = new Set(LISTED_DROPPED)
    const fresh = [...DROPPED]
      .filter(([name, tag]) => held.has(tag) && !onTheList.has(name))
      .map(([name]) => `${name} now lists no message: restore the check that gave it`)
    if (fresh.length > 0) throw new Error(fresh.join("\n"))
  })

  it(`are each still dropped, for each case ${DROPPED_LIST} lists`, () => {
    const held = new Set(HELD_TAGS)
    const registered = new Set(Object.keys(registry))
    const stale = [
      ...HELD_TAGS.filter((tag) => !registered.has(tag)).map(
        (tag) =>
          `remove this entry from ${DROPPED_LIST}: ${TAG_LINE}${tag} is no longer registered`,
      ),
      ...LISTED_DROPPED.filter((name) => !DROPPED.has(name)).map((name) =>
        PROP_CASES.has(name)
          ? `remove this entry from ${DROPPED_LIST}: ${name} lists a message now`
          : `remove this entry from ${DROPPED_LIST}: ${name} is no longer a case`,
      ),
      ...LISTED_DROPPED.flatMap((name) => {
        const tag = DROPPED.get(name)
        return tag !== undefined && !held.has(tag)
          ? [`add ${TAG_LINE}${tag} to ${DROPPED_LIST}, which lists ${name}`]
          : []
      }),
    ]
    const ordered = (lines: ReadonlyArray<string>) =>
      [...new Set(lines)].sort().join("\n") === lines.join("\n")
    if (!ordered(HELD_TAGS) || !ordered(LISTED_DROPPED))
      stale.push(`sort the tags and the cases of ${DROPPED_LIST}, and list each once`)
    if (stale.length > 0) throw new Error(stale.join("\n"))
  })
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
