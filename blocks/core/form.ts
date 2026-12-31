import { Function, Option, Predicate, Schema } from "effect"

export const FieldType = Schema.Literals(["string", "int", "float", "bool", "list", "map", "enum"])
export type FieldType = typeof FieldType.Type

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

export const ValidationKind = Schema.Literals([...PLAIN_KINDS, "length", "regex"])
export type ValidationKind = typeof ValidationKind.Type

const message = Schema.optionalKey(Schema.String)

export const PlainRule = Schema.Struct({ kind: Schema.Literals(PLAIN_KINDS), message })
export type PlainRule = typeof PlainRule.Type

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

const compiled = (text: string): RegExp | undefined =>
  Option.getOrUndefined(compileRegExp({ source: text, flags: "" }))

const QUOTED_PATTERN_CHARS = 60

export const MAX_PATTERN_CHARS = 4_096

export const PatternText = Schema.String.check(
  Schema.makeFilter((text: string) =>
    compiled(text) !== undefined
      ? undefined
      : `the pattern ${JSON.stringify(Array.from(text).slice(0, QUOTED_PATTERN_CHARS).join(""))} isn't a valid regular expression`,
  ),
)

interface Matcher {
  readonly test: (value: string) => boolean
  readonly programSize: () => number
}

const MatcherSchema: Schema.Codec<Matcher> = Schema.declare(
  (value: unknown): value is Matcher =>
    Predicate.isObjectOrArray(value) &&
    "test" in value &&
    typeof value.test === "function" &&
    "programSize" in value &&
    typeof value.programSize === "function",
  { expected: "a matcher with a test and a programSize function" },
)

const PatternChars = Schema.String.check(Schema.isMaxLength(MAX_PATTERN_CHARS))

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

export const Validation = Schema.Union([PlainRule, LengthRule, RegexRule])
export type Validation = typeof Validation.Type

export type FieldValue =
  | string
  | number
  | boolean
  | ReadonlyArray<FieldValue>
  | { readonly [key: string]: FieldValue }

export const MAX_VALUE_DEPTH = 32

function nestsTooDeep(value: unknown): boolean {
  const pending: Array<readonly [unknown, number]> = [[value, 0]]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [part, outside] = next
    if (!Predicate.isObjectOrArray(part)) continue
    if (outside === MAX_VALUE_DEPTH) return true
    for (const inside of Object.values(part)) pending.push([inside, outside + 1])
  }
  return false
}

const Shape: Schema.Codec<FieldValue> = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Array(Schema.suspend((): Schema.Codec<FieldValue> => Shape)),
  Schema.Record(
    Schema.String,
    Schema.suspend((): Schema.Codec<FieldValue> => Shape),
  ),
])

export const FieldValue: Schema.Codec<FieldValue> = Schema.declare(
  (value: unknown): value is FieldValue => !nestsTooDeep(value),
  { expected: `a value nested at most ${MAX_VALUE_DEPTH} levels deep` },
).pipe(Schema.decodeTo(Shape))

export const ListedOptions = Schema.TaggedStruct("Listed", {
  values: Schema.NonEmptyArray(Schema.String),
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type ListedOptions = typeof ListedOptions.Type

export const OptionsSource = Schema.TaggedStruct("FromOutput", {
  block: Schema.String,
  output: Schema.String,
})
export type OptionsSource = typeof OptionsSource.Type

export const Options = Schema.Union([ListedOptions, OptionsSource])
export type Options = typeof Options.Type

/** The types an author may give an element. */
export const AuthorElementType = Schema.Literals([...FieldType.literals, "number"])

/** "unknown" is an element whose author gave it no such type: nothing reads or checks its value. */
export const ElementType = Schema.Literals([...AuthorElementType.literals, "unknown"])
export type ElementType = typeof ElementType.Type

export const ElementTypes = Schema.Record(Schema.String, ElementType)
export type ElementTypes = typeof ElementTypes.Type

export const ListItems = Schema.Union([
  Schema.TaggedStruct("Choices", { options: Options }),
  Schema.TaggedStruct("Tuple", { schema: ElementTypes }),
])
export type ListItems = typeof ListItems.Type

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

export const Tabs = Schema.optionalKey(
  Schema.Struct({
    icons: Schema.Record(Schema.String, IconName),
    label: Schema.optionalKey(Schema.NonEmptyString),
  }),
)

export const PathKind = Schema.Literals(["folder", "file"])
export type PathKind = typeof PathKind.Type

export const Browse = Schema.optionalKey(
  Schema.Struct({
    kind: PathKind,
    relativeTo: Schema.optionalKey(Schema.Literal("working")),
  }),
)

/** The list name a field gives to suggest who signed in. No credential block may name a list so. */
export const SUGGEST_PRINCIPAL = "principal"

/** A field's suggestions from a sign-in block, as `x-suggest` declares them. */
export const Suggest = Schema.Struct({
  /** The provider whose sign-in block the form's suggestFrom names, such as "aws". */
  provider: Schema.NonEmptyString,
  /** A list that block offers (CredentialBlock.suggests), or SUGGEST_PRINCIPAL. */
  list: Schema.NonEmptyString,
  /** Template text, rendered under the strict one-value policy: the item of the list above to list under. */
  parent: Schema.optionalKey(Schema.String),
  /** Which of an item's two values the field takes: "id" (x-suggest's default) or "name". */
  value: Schema.Literals(["id", "name"]),
  /** The field starts with the sign-in's current item. */
  prefill: Schema.optionalKey(Schema.Literal("current")),
})
export type Suggest = typeof Suggest.Type

const fieldFields = {
  name: Schema.NonEmptyString,
  description: Schema.String,
  descriptionAsTip: Schema.optionalKey(Schema.Literal(true)),
  /** Its linked renders share one preview time limit (LIMITS.previewTimeLimitMillis) until a value moves. */
  default: Schema.optionalKey(FieldValue),
  required: Schema.Boolean,
  validations: Schema.Array(Validation),
  sensitive: Schema.Boolean,
  section: Schema.optionalKey(Schema.String),
  locked: Schema.Boolean,
  hidden: Schema.Boolean,
  setBy: Schema.optionalKey(Schema.Literals(["view", "person"])),
  showWhen: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
}

const textFields = {
  placeholder: Schema.optionalKey(Schema.String),
  browse: Browse,
}

export const Field = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("string"),
    ...fieldFields,
    multiline: Schema.optionalKey(Schema.Literal(true)),
    markdown: Schema.optionalKey(Schema.Never),
    suggest: Schema.optionalKey(Suggest),
    ...textFields,
  }),
  Schema.Struct({
    type: Schema.Literal("string"),
    ...fieldFields,
    sensitive: Schema.Literal(false),
    multiline: Schema.Literal(true),
    markdown: Schema.Literal(true),
    suggest: Schema.optionalKey(Schema.Never),
    ...textFields,
  }),
  Schema.Struct({ type: Schema.Literals(["int", "float", "bool"]), ...fieldFields }),
  Schema.Struct({ type: Schema.Literal("enum"), ...fieldFields, options: Options, tabs: Tabs }),
  Schema.Struct({
    type: Schema.Literal("list"),
    ...fieldFields,
    items: Schema.optionalKey(ListItems),
    suggest: Schema.optionalKey(Suggest),
  }),
  Schema.Struct({
    type: Schema.Literal("map"),
    ...fieldFields,
    schema: Schema.optionalKey(ElementTypes),
    schemaInstanceLabel: Schema.optionalKey(Schema.String),
  }),
])
export type Field = typeof Field.Type

export type TextField = Extract<Field, { readonly type: "string" }>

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

export function emptyValueOf(type: FieldType): FieldValue {
  switch (type) {
    case "list":
      return []
    case "map":
      return {}
    case "bool":
      return false
    case "string":
    case "int":
    case "float":
    case "enum":
      return ""
  }
}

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

export const suggestOf = (field: Field): Suggest | undefined => {
  switch (field.type) {
    case "string":
    case "list":
      return field.suggest
    case "int":
    case "float":
    case "bool":
    case "enum":
    case "map":
      return undefined
    default:
      return Function.absurd(field)
  }
}

export const Section = Schema.Struct({
  name: Schema.String,
  collapsed: Schema.Boolean,
  foldable: Schema.optionalKey(Schema.Literal(true)),
})
export type Section = typeof Section.Type

export const FormSpec = Schema.Struct({
  fields: Schema.Array(Field),
  sections: Schema.Array(Section),
})
export type FormSpec = typeof FormSpec.Type

export function templateText(value: FieldValue): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

export function isTemplateTrue(value: FieldValue): boolean {
  if (typeof value === "boolean") return value
  if (typeof value === "number") return value !== 0
  if (typeof value === "string") return value !== ""
  return Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(FieldValue))

const readJson = (text: string, fits: (value: FieldValue) => boolean): FieldValue =>
  Option.getOrElse(Option.filter(decodeJson(text), fits), () => text)

/** Whether a number can't keep these digits of a whole number. */
export const tooLargeToKeep = (text: string): boolean =>
  /^-?\d+$/.test(text) && !Number.isSafeInteger(Number(text)) && String(Number(text)) !== text

/** What a text says as a value of the type, or the text itself where it doesn't read as one. */
export function readText(type: ElementType, text: string): FieldValue {
  switch (type) {
    case "string":
    case "enum":
    case "unknown":
      return text
    case "int":
      return /^-?\d+$/.test(text) && !tooLargeToKeep(text) ? Number(text) : text
    case "float":
    case "number": {
      const number = text.trim() === "" ? Number.NaN : Number(text)
      return Number.isFinite(number) ? number : text
    }
    case "bool":
      return text === "true" ? true : text === "false" ? false : text
    case "list":
      return readJson(text, Array.isArray)
    case "map":
      return readJson(text, Predicate.isObject)
  }
}

/** A number as its text, or as it is where JavaScript writes it with an exponent. */
export const numberAsText = <A>(value: A): A | string =>
  typeof value === "number" && Number.isFinite(value) && !String(value).includes("e")
    ? String(value)
    : value

const readElement = (type: ElementType, element: FieldValue): FieldValue => {
  if (typeof element === "string") return readText(type, element)
  return type === "string" || type === "enum" ? numberAsText(element) : element
}

/** The value with each element read as the type its field's schema names, or as it is where it doesn't read as one. */
export const readElements = (field: Field, value: FieldValue): FieldValue =>
  mapElements(field, value, readElement)

/** Where an element is: its position in a tuple, or its entry in a map and its key in that entry. */
type ElementPath = readonly [position: number] | readonly [entry: string, key: string]

/** The value with each element whose type its field's schema names as `read` gives it. */
export function mapElements(
  field: Field,
  value: FieldValue,
  read: (type: ElementType, element: FieldValue, path: ElementPath) => FieldValue,
): FieldValue {
  const unlessTooDeep = (mapped: FieldValue) => (nestsTooDeep(mapped) ? value : mapped)
  if (field.type === "list" && field.items?._tag === "Tuple" && Array.isArray(value)) {
    const types = Object.values(field.items.schema)
    return unlessTooDeep(
      value.map((element: FieldValue, at) => {
        const type = types[at]
        return type === undefined ? element : read(type, element, [at])
      }),
    )
  }
  if (field.type === "map" && field.schema !== undefined && Predicate.isObject(value)) {
    const types = new Map(Object.entries(field.schema))
    const readEntry = (entry: string, inside: FieldValue): FieldValue =>
      !Predicate.isObject(inside)
        ? inside
        : Object.fromEntries(
            Object.entries(inside).map(([key, element]) => {
              const type = types.get(key)
              return [key, type === undefined ? element : read(type, element, [entry, key])]
            }),
          )
    return unlessTooDeep(
      Object.fromEntries(
        Object.entries(value).map(([entry, inside]) => [entry, readEntry(entry, inside)]),
      ),
    )
  }
  return value
}
