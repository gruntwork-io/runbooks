/**
 * The form a block shows: the fields of an Inputs block, a Template's
 * variables, or a task's own parameters. It is data, so every client draws
 * the same form and the engine validates it once.
 */
import { Function, Option, Schema } from "effect"

/** A field's value type, as boilerplate.yml spells it. */
export const FieldType = Schema.Literals(["string", "int", "float", "bool", "list", "map", "enum"])
export type FieldType = typeof FieldType.Type

/**
 * The rules that take no arguments. `required` is checked as the field's
 * `required` is; `custom` is a rule Runbooks doesn't know, never checked.
 */
const PLAIN_KINDS = [
  "required",
  "url",
  "email",
  "alpha",
  "digit",
  "alphanumeric",
  "countrycode2",
  "semver",
  "custom",
] as const

/** Each kind of validation rule, as boilerplate.yml names it. */
export const ValidationKind = Schema.Literals([...PLAIN_KINDS, "length", "regex"])
export type ValidationKind = typeof ValidationKind.Type

/** What the field's error says when a value breaks the rule, in place of the rule's own words. */
const message = Schema.optionalKey(Schema.String)

/** A rule that takes no arguments. */
export const PlainRule = Schema.Struct({ kind: Schema.Literals(PLAIN_KINDS), message })
export type PlainRule = typeof PlainRule.Type

/**
 * A value at least `min` and at most `max` long, as Boilerplate counts it
 * (`length(min, max)`): a text's UTF-8 bytes, a list's items, a map's
 * entries. A bound of 0 or less sets no limit. Made only by its schema (a
 * decode, or `LengthRule.makeOption`), which refuses a `min` above `max`:
 * no value would fit.
 */
export const LengthRule = Schema.Struct({
  kind: Schema.Literal("length"),
  min: Schema.Finite,
  max: Schema.Finite,
  message,
})
  .check(
    Schema.makeFilter(({ min, max }: { readonly min: number; readonly max: number }) =>
      min <= max ? undefined : `its least length, ${min}, is above its greatest, ${max}`,
    ),
  )
  .pipe(Schema.brand("LengthRule"))
export type LengthRule = typeof LengthRule.Type

const compileRegExp = Schema.decodeUnknownOption(Schema.toCodecJson(Schema.RegExp))

/** `text` compiled as a regular expression with no flags, or undefined when it doesn't compile. */
const compiled = (text: string): RegExp | undefined =>
  Option.getOrUndefined(compileRegExp({ source: text, flags: "" }))

/** The most characters of a pattern an error quotes: a block may build one from its props. */
const QUOTED_PATTERN_CHARS = 60

/**
 * The most characters a regex rule's pattern may have, in either syntax.
 * It bounds what compiling one costs, and what an error or a client is
 * shown of it; no pattern written by hand is near it.
 */
export const MAX_PATTERN_CHARS = 4_096

/**
 * A regular expression in JavaScript's syntax as its author wrote it,
 * which compiles with no flags. A decode refuses one that doesn't,
 * quoting its first `QUOTED_PATTERN_CHARS` characters, a control
 * character escaped.
 */
export const PatternText = Schema.String.check(
  Schema.makeFilter((text: string) =>
    compiled(text) !== undefined
      ? undefined
      : `the pattern ${JSON.stringify(Array.from(text).slice(0, QUOTED_PATTERN_CHARS).join(""))} isn't a valid regular expression`,
  ),
)

/**
 * What a `go` rule matches a value with: whether its pattern matches
 * somewhere in a value, and the size of the compiled pattern, which the
 * time of a match grows with. It remembers nothing between calls. The core
 * makes one with RE2, which this package can't load, so the schema checks
 * only that it has both.
 */
interface Matcher {
  readonly test: (value: string) => boolean
  readonly programSize: () => number
}

const MatcherSchema: Schema.Codec<Matcher> = Schema.declare(
  (value: unknown): value is Matcher =>
    typeof value === "object" &&
    value !== null &&
    "test" in value &&
    typeof value.test === "function" &&
    "programSize" in value &&
    typeof value.programSize === "function",
  { expected: "a matcher with a test and a programSize function" },
)

/** A regex rule's pattern as its author wrote it, shown in the field's error and to a client. */
const PatternChars = Schema.String.check(Schema.isMaxLength(MAX_PATTERN_CHARS))

/**
 * A value `regexp` matches, somewhere in it. `pattern` is the text its
 * author wrote, which the field's error and a client's view show. Made only
 * by its schema (a decode, `regexRule`, or `goRegexRule`), whichever syntax
 * the pattern is written in:
 *
 * - `javascript`: a block's own rule for one of its fields. `regexp` is
 *   `pattern` compiled with no flags, as today's app compiled it: a RegExp's
 *   `source` would write a `/` as `\/` and no pattern as `(?:)`.
 * - `go`: Go's syntax (RE2), as a `boilerplate.yml` writes it, which
 *   Boilerplate itself compiles when it renders a template. `regexp` is
 *   the core's RE2 matcher for `pattern` (`goRegexRule`), whose time is in
 *   proportion to the value matched.
 *
 * The validator matches with `regexp.test`.
 */
export const RegexRule = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("regex"),
    syntax: Schema.Literal("javascript"),
    pattern: PatternChars,
    regexp: Schema.RegExp,
    message,
  }).check(
    Schema.makeFilter(
      ({ pattern, regexp }: { readonly pattern: string; readonly regexp: RegExp }) =>
        regexp.flags === "" && compiled(pattern)?.source === regexp.source
          ? undefined
          : "its `regexp` is not its `pattern` compiled with no flags",
    ),
  ),
  Schema.Struct({
    kind: Schema.Literal("regex"),
    syntax: Schema.Literal("go"),
    pattern: PatternChars,
    regexp: MatcherSchema,
    message,
  }),
]).pipe(Schema.brand("RegexRule"))
export type RegexRule = typeof RegexRule.Type

/**
 * The rule that a value match `pattern`, in JavaScript's syntax, compiled
 * with no flags, its error `says` when one doesn't; none when the pattern
 * doesn't compile. For the rules of a block's own fields: a
 * `boilerplate.yml`'s are in Go's syntax (`goRegexRule`).
 */
export const regexRule = (pattern: string, says?: string): Option.Option<RegexRule> =>
  Option.flatMap(Option.fromUndefinedOr(compiled(pattern)), (regexp) =>
    RegexRule.makeOption({
      kind: "regex",
      syntax: "javascript",
      pattern,
      regexp,
      ...(says === undefined ? {} : { message: says }),
    }),
  )

/** A field's validation rule: its kind, and the arguments that kind takes. */
export const Validation = Schema.Union([PlainRule, LengthRule, RegexRule])
export type Validation = typeof Validation.Type

/** A form value. Lists and maps nest, at most `MAX_VALUE_DEPTH` levels deep. */
export type FieldValue =
  | string
  | number
  | boolean
  | ReadonlyArray<FieldValue>
  | { readonly [key: string]: FieldValue }

/**
 * The most lists and maps a form value may nest, one inside another: `"x"`
 * nests none, `["x"]` one. A form's own values nest three at most (a map
 * of entries, each a map of values), so this leaves room for any value an
 * author or agent means, and refuses one built to exhaust a reader: the
 * value's decode recurses, and overflows the stack at about 10,000 levels.
 */
export const MAX_VALUE_DEPTH = 32

/**
 * Whether `value` nests more lists or maps than `MAX_VALUE_DEPTH`. It keeps
 * its own stack and stops past the bound, so no value is too deep for it,
 * one that holds itself included.
 */
function nestsTooDeep(value: unknown): boolean {
  const pending: Array<readonly [unknown, number]> = [[value, 0]]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [part, outside] = next
    if (typeof part !== "object" || part === null) continue
    if (outside === MAX_VALUE_DEPTH) return true
    for (const inside of Object.values(part)) pending.push([inside, outside + 1])
  }
  return false
}

/** A value's shape, checked part by part. Only `FieldValue` uses it, once it has checked the depth. */
const Shape: Schema.Codec<FieldValue> = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Array(Schema.suspend((): Schema.Codec<FieldValue> => Shape)),
  Schema.Record(
    Schema.String,
    Schema.suspend((): Schema.Codec<FieldValue> => Shape),
  ),
])

/**
 * A form value from anywhere: a default in YAML or a prop, `SetValues`, a
 * saved session, a test's inputs. Its depth is checked first, by a walk,
 * since the shape's decode recurses: a value nested too deep is a schema
 * error at its path, never a stack overflow. Only then is its shape
 * checked. Neither error quotes the value, which may be a secret.
 */
export const FieldValue: Schema.Codec<FieldValue> = Schema.declare(
  // The walk checks only the depth; `Shape` checks the rest.
  (value: unknown): value is FieldValue => !nestsTooDeep(value),
  { expected: `a value nested at most ${MAX_VALUE_DEPTH} levels deep` },
).pipe(Schema.decodeTo(Shape))

/**
 * Options written out, in order: each value, and the text each is shown
 * as, by value, where any differs from its value.
 */
export const ListedOptions = Schema.TaggedStruct("Listed", {
  values: Schema.NonEmptyArray(Schema.String),
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type ListedOptions = typeof ListedOptions.Type

/**
 * Options from another block's output, a JSON array, each entry a string
 * or a `{ value, label }`. The field waits for the block to run, and its
 * value must then be among them.
 */
export const OptionsSource = Schema.TaggedStruct("FromOutput", {
  block: Schema.String,
  output: Schema.String,
})
export type OptionsSource = typeof OptionsSource.Type

/** An enum's choices, or a list's: written out, or another block's output. */
export const Options = Schema.Union([ListedOptions, OptionsSource])
export type Options = typeof Options.Type

/**
 * The type of one element of an `x-schema`: a field's type, or `number`,
 * which today's app draws as a number box that takes any number, as a
 * `float`'s does, and labels "number".
 */
export const ElementType = Schema.Literals([...FieldType.literals, "number"])
export type ElementType = typeof ElementType.Type

/**
 * A boilerplate `x-schema`: each name to its type. A map's entry has a
 * field per name; a tuple has an element per position, named "0", "1"
 * and on.
 */
export const ElementTypes = Schema.Record(Schema.String, ElementType)
export type ElementTypes = typeof ElementTypes.Type

/**
 * What a list's items are, when they are not any text typed one by one:
 * chosen from options, or a tuple's elements, one per position of its
 * schema, each of its type.
 */
export const ListItems = Schema.Union([
  Schema.TaggedStruct("Choices", { options: Options }),
  Schema.TaggedStruct("Tuple", { schema: ElementTypes }),
])
export type ListItems = typeof ListItems.Type

/**
 * An icon a window draws, by its name in lucide's set, so one name draws
 * one icon wherever it is named: a task's picture (`TaskBlock.icon`), a
 * sign-in method's tab (`MethodLook.icon`) and an option's tab (`Tabs`).
 * A window draws each one, so the set is closed.
 */
export const IconName = Schema.Literals([
  "circle-question-mark",
  "cloud",
  "external-link",
  "file-key",
  "flag",
  "folder-git-2",
  "git-branch",
  "git-pull-request",
  "key-round",
  "package-check",
  "smartphone",
  "square-terminal",
  "terminal",
  "user",
])
export type IconName = typeof IconName.Type

/**
 * An enum drawn as tabs, one per option, the chosen one underlined, as
 * GitClone's Source is: each option's icon, by value, where it has one,
 * and the name a screen reader gives the tabs, the field's label where it
 * has none. Absent: a drop-down.
 */
export const Tabs = Schema.optionalKey(
  Schema.Struct({
    icons: Schema.Record(Schema.String, IconName),
    label: Schema.optionalKey(Schema.NonEmptyString),
  }),
)

/** What a person picks in the OS's dialog: a folder, or a file, on this machine. */
export const PathKind = Schema.Literals(["folder", "file"])
export type PathKind = typeof PathKind.Type

/**
 * A text field that takes a path on this machine, which the window offers
 * to pick in the OS's dialog, as today's GitClone's Browse… does: a
 * `folder` or a `file` (`kind`). With `relativeTo: "working"`, the path is
 * relative to the session's working folder: the dialog starts there, and a
 * path picked inside it is entered relative to it. Otherwise, and for a
 * path picked anywhere else, the path is entered whole. Either way the
 * window enters it as if the person had typed it, so the field's rules and
 * the block's run check it as they check a typed one. Absent: no Browse….
 */
export const Browse = Schema.optionalKey(
  Schema.Struct({
    kind: PathKind,
    relativeTo: Schema.optionalKey(Schema.Literal("working")),
  }),
)

/** What every field has, whatever its type. */
const fieldFields = {
  name: Schema.NonEmptyString,
  description: Schema.String,
  /**
   * The window shows the description behind an (i) beside the label, as
   * a block's own small form does, not under the control. Absent: under
   * it. Every client still gets the description itself.
   */
  descriptionAsTip: Schema.optionalKey(Schema.Literal(true)),
  /**
   * What the field starts with, and what its Reset puts back. One that
   * holds `{{ }}` is linked: it reads the form's other fields by name
   * (`{{ .Name }}`, or `{{ .inputs.Name }}`), those of the forms the block
   * reads (`inputsId`), and other blocks' outputs
   * (`{{ .outputs.<block>.<key> }}`), as a value typed with `{{ }}` does:
   * boilerplate's functions and pipes (`{{ .Name | upper }}`), loops and
   * conditionals all render, with `shell` off, before the runbook is
   * trusted, each field's renders within a preview's 2 seconds between
   * them until a value moves, or the field has an error. A list's items, and
   * a map's keys and values, may each be linked. While the field holds its
   * default as written, it gives what the default comes to now; a string
   * the renderer can't render stays as written, as a typed one does.
   */
  default: Schema.optionalKey(FieldValue),
  required: Schema.Boolean,
  validations: Schema.Array(Validation),
  /** The value is a secret: never logged, never sent to the window in clear. */
  sensitive: Schema.Boolean,
  section: Schema.optionalKey(Schema.String),
  /** Shown, but nobody can change it. */
  locked: Schema.Boolean,
  /** Not shown. A hidden field is also locked. */
  hidden: Schema.Boolean,
  /**
   * Who sets it, when not whoever fills in the form. `view`: the block's
   * own view, in the window, as an Iframe's page sets its outputs. The
   * window's form draws it read-only. `person`: the person, in the
   * window's form, as for a path on their machine an agent must not
   * choose, such as the checkout GitClone adopts. Either way an agent may
   * not set it, and it needs no agent's review, as a locked field needs
   * none. Absent: whoever `locked` and `hidden` allow.
   */
  setBy: Schema.optionalKey(Schema.Literals(["view", "person"])),
  /** Shown only while each named field holds one of the listed values. */
  showWhen: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
}

/**
 * What a text field has, whether it is markdown or not. `markdown` is a
 * member of its own (`Field`): it needs `multiline` and a value that is no
 * secret, so a field with `markdown` and neither is no field.
 */
const textFields = {
  /**
   * An example of what to type, which the window shows in the empty
   * box, such as `https://github.com/org/repo.git`. Never a value: the
   * field stays empty. Absent: none.
   */
  placeholder: Schema.optionalKey(Schema.String),
  browse: Browse,
}

/**
 * A form's field, by its type: each type carries only what it uses. A
 * decode that refuses a key the struct lacks (`onExcessProperty: "error"`)
 * refuses one on the wrong type, such as `multiline` on an enum.
 */
export const Field = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("string"),
    ...fieldFields,
    /**
     * Its value may hold line breaks, such as a pull request's
     * description: the window draws a box of several lines, and the value
     * keeps the breaks typed in it. Absent: one line, as a string's box
     * has. A sensitive one is still a password box.
     */
    multiline: Schema.optionalKey(Schema.Literal(true)),
    /** Not markdown: the next member is. */
    markdown: Schema.optionalKey(Schema.Never),
    ...textFields,
  }),
  Schema.Struct({
    type: Schema.Literal("string"),
    ...fieldFields,
    /** Never a secret: the preview would draw its value in clear. */
    sensitive: Schema.Literal(false),
    /** A one-line box has no preview. */
    multiline: Schema.Literal(true),
    /**
     * Its value is markdown, such as a pull request's description: the
     * window offers Write and Preview of it, the preview drawn as the
     * window draws any author's markdown (`PreviewMarkdown`). The value
     * is still the text typed, as written. Absent: plain text.
     */
    markdown: Schema.Literal(true),
    ...textFields,
  }),
  Schema.Struct({ type: Schema.Literals(["int", "float", "bool"]), ...fieldFields }),
  Schema.Struct({ type: Schema.Literal("enum"), ...fieldFields, options: Options, tabs: Tabs }),
  Schema.Struct({
    type: Schema.Literal("list"),
    ...fieldFields,
    /** Absent: any text, typed one item at a time. */
    items: Schema.optionalKey(ListItems),
  }),
  Schema.Struct({
    type: Schema.Literal("map"),
    ...fieldFields,
    /** Each entry's fields, by name. Absent: each entry is one text. */
    schema: Schema.optionalKey(ElementTypes),
    /** What the window calls one entry of `schema`'s, such as "Account". Absent: "Entry name". */
    schemaInstanceLabel: Schema.optionalKey(Schema.String),
  }),
])
export type Field = typeof Field.Type

/** A text field: a `Field` whose type is `string`. */
export type TextField = Extract<Field, { readonly type: "string" }>

/** A list's options: its items' when they are chosen from them. */
const listOptions = (items: ListItems | undefined): Options | undefined => {
  switch (items?._tag) {
    case "Choices":
      return items.options
    case "Tuple":
    case undefined:
      return undefined
    default:
      return Function.absurd(items)
  }
}

/**
 * A field's options: an enum's, or a list's when its items are chosen from
 * them. A new type, or a new shape of a list's items, must say here
 * whether it has any.
 */
export const optionsOf = (field: Field): Options | undefined => {
  switch (field.type) {
    case "enum":
      return field.options
    case "list":
      return listOptions(field.items)
    case "string":
    case "int":
    case "float":
    case "bool":
    case "map":
      return undefined
    default:
      return Function.absurd(field)
  }
}

/** A section a form's fields name (`Field.section`), which lists none of them itself. */
export const Section = Schema.Struct({
  name: Schema.String,
  /** The section starts folded. A section holding a field with an error opens. */
  collapsed: Schema.Boolean,
  /**
   * The section folds though it starts open (`collapsed: false`): the
   * window draws its heading as the toggle a folded one has, as today's
   * GitClone draws Additional Settings opened for a prefilled value in it.
   * Absent: a section that starts open is a heading that doesn't fold.
   */
  foldable: Schema.optionalKey(Schema.Literal(true)),
})
export type Section = typeof Section.Type

export const FormSpec = Schema.Struct({
  fields: Schema.Array(Field),
  /**
   * The sections, in the order the window draws them. Fields in no section
   * come first, in field order; then each section's, in field order. A
   * section a field names that this does not list follows those it lists,
   * in the order of its first field, unfolded; a name listed twice counts
   * once, where it is first.
   */
  sections: Schema.Array(Section),
})
export type FormSpec = typeof FormSpec.Type

/** A value as a template prints it: a list or map as JSON. */
export function templateText(value: FieldValue): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

/**
 * Whether a template's `if` takes its branch on `value`, as Go's
 * text/template decides, which renders a `<Template>`: false, 0, and an
 * empty text, list or map are false; every other value is true.
 */
export function isTemplateTrue(value: FieldValue): boolean {
  if (typeof value === "boolean") return value
  if (typeof value === "number") return value !== 0
  if (typeof value === "string") return value !== ""
  return Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0
}
