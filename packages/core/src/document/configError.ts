/**
 * What the parser reports about a runbook, each with the place to fix it.
 * Every client shows these at load, before anything runs. An error that
 * leaves nothing safe to show refuses the runbook; an error in one block
 * stops only that block.
 */
import { Schema } from "effect"
import { markedOneLine } from "./invisible.ts"

/** A 1-based place in a file. */
export const Position = Schema.Struct({
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  column: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type Position = typeof Position.Type

export const Span = Schema.Struct({ start: Position, end: Position })
export type Span = typeof Span.Type

/** Where a problem is: the file, the span, and the block and prop when there is one. */
export const Location = Schema.Struct({
  /** The runbook file, or the script or YAML file the problem is in. */
  file: Schema.String,
  span: Span,
  /** The block's tag and id, each cut at 60 characters with `…` after (`saidBlock`), as a message quotes a name. */
  block: Schema.optionalKey(
    Schema.Struct({ tag: Schema.String, id: Schema.optionalKey(Schema.String) }),
  ),
  /** The prop's name, as the block's tag and id are: cut at 60 characters with `…` after, each invisible character named (`said`). */
  prop: Schema.optionalKey(Schema.String),
})
export type Location = typeof Location.Type

/**
 * The configuration errors that refuse the whole runbook, because there is
 * no document to show or showing it would be unsafe. Nothing opens.
 */
export const RunbookErrorCode = Schema.Literals([
  /** The MDX, or the front matter's YAML, does not parse. */
  "syntax",
  /**
   * MDX that would run code, load a document or restyle the app when the
   * runbook opens: an import or export, an expression that is not a literal, a
   * script, frame, meta, base, link or style element, a prop that injects
   * HTML, a `javascript:` URL.
   */
  "notAllowed",
  /** A tag no block or alias in the registry has. */
  "unknownBlock",
  /** The front matter's `runbooks:` range excludes this app's version. */
  "versionRequired",
  /**
   * Blocks, elements, quotes or lists nested inside one another past the
   * depth the parser allows, or an expression's `[`, `{` and `(`. Nested
   * deeper, the engine and the window run out of stack showing the runbook,
   * and so does the parser reading an expression, so the parser refuses it
   * before any of them walks it.
   */
  "tooDeep",
  /** The runbook file holds more than `MAX_RUNBOOK_BYTES` (load.ts), so it is not parsed. At its first line. */
  "tooLarge",
  /**
   * The runbook takes more to read than a runbook may: its `{...}`
   * expressions cost more than `MAX_EXPRESSION_WORK` (expressionWork.ts)
   * allows, at the expression where it ran out, or it holds more list items
   * or link, emphasis and table characters than `MAX_LIST_ITEMS` and
   * `MAX_INLINE_MARKS` (markdownWork.ts) allow, at the one past the limit.
   * MDX reads an expression over again at each closing brace, and
   * micromark resolves list items and marks in time that grows with the
   * square of their number, so a runbook of either takes minutes.
   */
  "tooSlow",
])
export type RunbookErrorCode = typeof RunbookErrorCode.Type

/**
 * The configuration errors in one block. The runbook opens: the block's node
 * carries them, its status is `Misconfigured`, and it never runs. The other
 * blocks run.
 */
export const BlockErrorCode = Schema.Literals([
  /**
   * A prop's value does not decode with the block's schema. Also what the
   * engine finds in a block when a session opens: a form it cannot read, a
   * form output naming a field the form does not have, a read of a key of a
   * field that is no map (`{{ .inputs.region.name }}` of a string field),
   * props it cannot send.
   */
  "badProp",
  /** An alias locks the prop, so the author may not set it. */
  "lockedProp",
  /**
   * Children the block cannot read: fenced YAML that does not parse or does
   * not decode, or a block inside a block that shows no markdown, which
   * would never appear.
   */
  "badChildren",
  /**
   * A page block (`DisplayBlock.page`) written inside another block, an
   * element, a quote or a list: a page is written at the top of the runbook.
   */
  "nestedPage",
  /** A block that needs an id has none. */
  "missingId",
  /** Two blocks normalize to the same id. */
  "duplicateId",
  /** A reference prop or template reference names no block in the runbook. */
  "missingReference",
  /** The referenced block does not provide the capability the prop needs. */
  "missingCapability",
  /** A template reads an output key the target block does not declare. */
  "undeclaredOutput",
  /** The references form a cycle. */
  "cycle",
  /** A file the block names is missing, or resolves outside the runbook's folder. */
  "badFile",
  /**
   * A task names roles (`TaskBlock.reaches`) and its `envFrom` names no
   * credential block that lists them, or two.
   */
  "noRoleSource",
  /** A task names a role (`TaskBlock.reaches`) that the credential block in its `envFrom` does not list. */
  "unknownRole",
])
export type BlockErrorCode = typeof BlockErrorCode.Type

/** Every kind of configuration error. A closed set: a client may branch on it. */
export const ConfigErrorCode = Schema.Union([RunbookErrorCode, BlockErrorCode])
export type ConfigErrorCode = typeof ConfigErrorCode.Type

const RUNBOOK_ERROR_CODES: ReadonlySet<ConfigErrorCode> = new Set(RunbookErrorCode.literals)

/** Whether an error refuses the whole runbook, rather than stopping one block. */
export const refusesRunbook = (code: ConfigErrorCode): code is RunbookErrorCode =>
  RUNBOOK_ERROR_CODES.has(code)

/**
 * File order for errors and warnings: the runbook's own first, then those in
 * each file its blocks name, by path.
 */
export const byPlace =
  (runbook: string) =>
  (a: { readonly location: Location }, b: { readonly location: Location }): number => {
    const [fa, fb] = [a.location.file, b.location.file]
    if (fa !== fb) return fa === runbook ? -1 : fb === runbook ? 1 : fa < fb ? -1 : 1
    return (
      a.location.span.start.line - b.location.span.start.line ||
      a.location.span.start.column - b.location.span.start.column
    )
  }

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  code: ConfigErrorCode,
  message: Schema.String,
  location: Location,
  /** What was expected, in the author's terms: "a block id", "one of: aws, gcp". */
  expected: Schema.optionalKey(Schema.String),
  /**
   * What kind of value was received: text, a number, a list, an object,
   * true, false or null. Never the value itself: a prop may hold a secret.
   */
  received: Schema.optionalKey(Schema.String),
  /** The likely fix: the nearest block id or prop name. */
  suggestion: Schema.optionalKey(Schema.String),
  /**
   * How many errors this one counts: set only on the error that stands for
   * the errors a document leaves out past `MAX_ERRORS`, and on no other.
   * Its message says so for a person.
   */
  rest: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
}) {}

/**
 * What a window says after a problem's message when the parser found its
 * likely fix: ` Did you mean "config"?`, or nothing. The suggestion is a
 * name the runbook wrote, so its invisible characters, tabs and line
 * breaks are marked, as a message marks the names it quotes.
 */
export const didYouMean = ({ suggestion }: { readonly suggestion?: string }): string =>
  suggestion === undefined ? "" : ` Did you mean "${markedOneLine(suggestion)}"?`

/**
 * The most errors a runbook's document lists, in file order, as
 * `MAX_WARNINGS` does for its warnings. One more counts the rest, so a
 * runbook of thousands of blocks, or a file of tens of thousands of
 * references, can't make what lists its errors too big to show, send or
 * read, nor cost more to parse for each one.
 */
export const MAX_ERRORS = 100

/** Every kind of configuration warning. The runbook still loads and runs. */
export const ConfigWarningCode = Schema.Literals([
  /** A prop kept as an alias for one release or more: `awsAuthId` and its siblings, for `envFrom`. */
  "deprecatedProp",
  /** Two `envFrom` sources set the same variable. The later one wins. */
  "envConflict",
  /** A prop the block does not take. It is ignored, as today. */
  "unknownProp",
  /**
   * A setting in a block's YAML, or in a file it names, that does nothing
   * where it is written, such as a boilerplate.yml's `x-schema` on a
   * string (`BlockBase.ignoredSettings`). It is ignored, as today. Also a
   * front matter `title` that isn't text, which the title bar can't show.
   */
  "ignoredSetting",
  /**
   * A `{{ .inputs.X }}` or `{{ .outputs.B.K }}` in a task's script, or a
   * `.inputs` or `.outputs` it reads whole, as `{{ index .inputs "x" }}`
   * does. The script runs as written (`ScriptSource`): earlier versions
   * filled these in, and now the script gets the text. Another tool's
   * `{{ }}`, such as docker's `{{.Names}}` or GitHub's
   * `${{ github.event.inputs.env }}`, is not one.
   */
  "referenceInScript",
  /**
   * A field an `env` value reads (`{{ .inputs.X }}`) that none of the
   * forms its block reads has: those its `inputsId` names, a form nested
   * in it among them, and its own. Its run fails before it starts, naming
   * the variable.
   */
  "unknownField",
  /**
   * A block that takes a `git-credential` prop and doesn't write it, in a
   * runbook with exactly one block that gives a git credential. Only that
   * prop gives the block's lookup or its run a git credential
   * (`LookupInput.gitCredential`, `TaskInput.gitCredential`): without it,
   * what its form lists from the host uses no sign-in, and its run uses a
   * token only from its variables.
   */
  "unnamedGitCredential",
])
export type ConfigWarningCode = typeof ConfigWarningCode.Type

/**
 * The most warnings a runbook's document lists, in file order. One more
 * counts the rest, so a file full of ignored settings can't make what
 * lists them too big to show, send or read.
 */
export const MAX_WARNINGS = 100

export class ConfigWarning extends Schema.TaggedClass<ConfigWarning>()("ConfigWarning", {
  code: ConfigWarningCode,
  message: Schema.String,
  location: Location,
  suggestion: Schema.optionalKey(Schema.String),
}) {}

/** What the warning that counts the rest calls them, when they are all of one kind. */
const MORE_OF: Readonly<Record<ConfigWarningCode, string>> = {
  deprecatedProp: "props `envFrom` replaces",
  envConflict: "variables two `envFrom` sources set",
  unknownProp: "props a block doesn't take",
  ignoredSetting: "ignored settings",
  referenceInScript: "references in scripts",
  unknownField: "`env` values that read a field no form has",
  unnamedGitCredential: "blocks that name no git credential",
}

/**
 * The most warnings one source builds: all the script files of a runbook
 * together, or one prop's script. The document lists `MAX_WARNINGS` in file
 * order and places the count of the rest at the first one past them, so the
 * first `MAX_WARNINGS` of a source, and one more, are all a source can list
 * or place. Its later warnings are counted, not built (`firstWarnings`), so
 * a file of a MiB of references, or a thousand files of a hundred, cost what
 * a hundred do.
 */
export const MAX_BUILT_PER_SOURCE = MAX_WARNINGS + 1

/**
 * The first `MAX_WARNINGS` of `warnings`, which are in file order, and, when
 * there are more, one at the first of the rest that counts them, of its
 * code: "And 50 more ignored settings from here on", or "warnings" when
 * they are of more than one kind.
 *
 * `unbuilt` counts, by code, warnings that a source with more than
 * `MAX_BUILT_PER_SOURCE` of them did not build. Each follows `warnings`'
 * first `MAX_BUILT_PER_SOURCE` of its source, so each is after the first
 * of the rest, and its code is one of theirs: the kind of the count rests on
 * those alone.
 */
export function firstWarnings(
  warnings: ReadonlyArray<ConfigWarning>,
  unbuilt: ReadonlyMap<ConfigWarningCode, number> = new Map(),
): ReadonlyArray<ConfigWarning> {
  const [next, ...after] = warnings.slice(MAX_WARNINGS)
  if (next === undefined) return warnings
  const unbuiltCount = [...unbuilt.values()].reduce((sum, count) => sum + count, 0)
  const kind = after.every(({ code }) => code === next.code) ? MORE_OF[next.code] : "warnings"
  return [
    ...warnings.slice(0, MAX_WARNINGS),
    new ConfigWarning({
      code: next.code,
      message: `And ${after.length + unbuiltCount + 1} more ${kind} from here on, not listed one by one.`,
      location: next.location,
    }),
  ]
}
