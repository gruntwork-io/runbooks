/**
 * The props table of a block's docs page, generated from the registry: one
 * row for each prop the parser takes on the block's tag (`writtenProps`),
 * with what an author writes (its type, as the schema's encoded side says),
 * whether it is required, its default, its description, and whether the
 * block only shows it.
 *
 * A prop's description and default are its schema's `description` and
 * `default` annotations, on the prop's value schema:
 *
 *   timeoutMs: Schema.optionalKey(TimeLimit.annotate({ description: "...", default: 3600000 }))
 *
 * The shared props' are on `SharedProps`. The `id` and the deprecated names
 * are the parser's, so their rows are written here.
 */
import { Result, SchemaAST } from "effect"
import { inlineCode } from "@runbooks/blocks-core/contract"
import { type AnyBlock, blocksOf, isAlias, type Registry } from "@runbooks/blocks-core/registry"
import { SharedProps } from "@runbooks/core/document/document"
import { onlyShows, type WrittenProp, writtenProps } from "@runbooks/core/document/parse"

/** One prop of a block's tag, as its docs table lists it. */
export interface PropRow {
  readonly name: string
  /** What an author writes, as a TypeScript type: `string | string[]`. */
  readonly type: string
  readonly required: boolean
  /** The value it has when it is not written, as code: `3600000`, `"us-east-1"`. */
  readonly default: string | undefined
  /** Markdown, one line. */
  readonly description: string
  /** The block only shows it: what it reads is filled in, and nothing waits for it (`onlyShows`). */
  readonly shown: boolean
}

/** Why a tag's table can't be generated, for the prop at fault. */
export type PropsProblem =
  | { readonly kind: "unknownTag"; readonly tag: string }
  | { readonly kind: "notAStruct"; readonly tag: string }
  | { readonly kind: "noDescription"; readonly tag: string; readonly prop: string }
  | { readonly kind: "multilineDescription"; readonly tag: string; readonly prop: string }
  | { readonly kind: "mdxInDescription"; readonly tag: string; readonly prop: string }
  | { readonly kind: "anyValue"; readonly tag: string; readonly prop: string }
  | {
      readonly kind: "variantsDisagree"
      readonly tag: string
      readonly prop: string
      readonly on: "description" | "default"
    }

/** What a problem says to the author, and what to change. */
export function problemMessage(problem: PropsProblem): string {
  switch (problem.kind) {
    case "unknownTag":
      return `${problem.tag}: no block or chooser in the registry has this tag.`
    case "notAStruct":
      return `${problem.tag}: its props schema is not a Schema.Struct, so its props can't be listed.`
    case "noDescription":
      return `${problem.tag}: \`${problem.prop}\` has no description. Annotate its value schema: .annotate({ description: "..." }).`
    case "multilineDescription":
      return `${problem.tag}: \`${problem.prop}\`'s description has a line break, which ends a table row. Write it on one line.`
    case "mdxInDescription":
      return `${problem.tag}: \`${problem.prop}\`'s description has \`{\`, \`}\` or \`<\` outside backticks, which MDX reads as an expression or a tag. Put that part in backticks, as \`{{ .inputs.name }}\`.`
    case "anyValue":
      return `${problem.tag}: \`${problem.prop}\`'s schema takes any value, so its type can't say what to write. Give it a schema of the values it takes.`
    case "variantsDisagree":
      return `${problem.tag}: its variants give \`${problem.prop}\` different ${problem.on}s. Give it the same one in each.`
  }
}

const ID_DESCRIPTION =
  "The block's id: letters, digits, `-` and `_`. Other blocks and the runbook's tests name the block by it."

/** A deprecated name's description: what the parser reads it as. */
const deprecatedDescription = (readAs: string): string =>
  readAs === "envFrom"
    ? "Deprecated: write its block in `envFrom` instead. Read as one more `envFrom` source, with a warning."
    : `Deprecated: the old name of \`${readAs}\`, read as it, with a warning.`

/**
 * Whether `text` has, outside its code spans, a character MDX reads as
 * the start of an expression or a tag: a description is written into the
 * page as it is, so `{{ .inputs.x }}` there would break it.
 */
const readsAsMdx = (text: string): boolean => /[{}<]/u.test(text.replaceAll(/(`+)[\s\S]*?\1/gu, ""))

/** One variant's row, its type as the union's members. */
interface VariantRow {
  readonly name: string
  readonly members: ReadonlyArray<string>
  readonly required: boolean
  readonly default: string | undefined
  readonly description: string | undefined
  readonly shown: boolean
}

/** A struct's fields by name: each field's full AST (the type side, with its encoding) and whether it is optional as written. */
function fieldsOf(
  ast: SchemaAST.AST,
): ReadonlyMap<string, { readonly ast: SchemaAST.AST; readonly optional: boolean }> | undefined {
  const encoded = SchemaAST.toEncoded(ast)
  if (ast._tag !== "Objects" || encoded._tag !== "Objects") return undefined
  return new Map(
    ast.propertySignatures.map((field) => {
      const written = encoded.propertySignatures.find((e) => e.name === field.name)
      return [
        String(field.name),
        { ast: field.type, optional: SchemaAST.isOptional(written?.type ?? field.type) },
      ]
    }),
  )
}

const SHARED_FIELDS = fieldsOf(SharedProps.ast)!

/** A field's annotations that the table reads. */
function documented(ast: SchemaAST.AST): {
  readonly description: string | undefined
  readonly default: string | undefined
} {
  const annotations = SchemaAST.resolve(ast)
  const description = annotations?.description
  const value = annotations?.default
  return {
    description: typeof description === "string" ? description : undefined,
    default: value === undefined ? undefined : JSON.stringify(value),
  }
}

/** The rows one block gives its tag, each problem with them added to `problems`. */
function variantRows(
  tag: string,
  block: AnyBlock,
  problems: PropsProblem[],
): ReadonlyArray<VariantRow> {
  const own = fieldsOf(block.props.ast)
  if (own === undefined) {
    problems.push({ kind: "notAStruct", tag })
    return []
  }
  const rowOf = (prop: WrittenProp): VariantRow => {
    switch (prop.kind) {
      case "id":
        return {
          name: "id",
          members: ["string"],
          required: prop.required,
          default: undefined,
          description: ID_DESCRIPTION,
          shown: false,
        }
      case "deprecated":
        return {
          name: prop.name,
          members: ["string"],
          required: false,
          default: undefined,
          description: deprecatedDescription(prop.readAs),
          shown: false,
        }
      case "own":
      case "shared": {
        const field = (prop.kind === "own" ? own : SHARED_FIELDS).get(prop.name)!
        const { description, default: value } = documented(field.ast)
        if (description?.includes("\n") === true)
          problems.push({ kind: "multilineDescription", tag, prop: prop.name })
        if (description !== undefined && readsAsMdx(description))
          problems.push({ kind: "mdxInDescription", tag, prop: prop.name })
        return {
          name: prop.name,
          members: writtenType(field.ast),
          required: !field.optional,
          default: value,
          description,
          shown: onlyShows(block, prop.name),
        }
      }
    }
  }
  return writtenProps(block).map(rowOf)
}

/**
 * The rows of `tag`'s props table: one block's, or a chooser's variants'
 * merged, each prop once. A prop's type is each variant's that takes a
 * value of it; it is required only where every variant requires it, and
 * shown only where every variant that takes it shows it. Required props
 * come first, then the rest, each in the parser's order (`writtenProps`).
 * Fails with every problem found, in one pass. An alias has no table: its
 * page is its block's (`unknownTag`).
 */
export function propRows(
  registry: Registry,
  tag: string,
): Result.Result<ReadonlyArray<PropRow>, ReadonlyArray<PropsProblem>> {
  const blocks = blocksOf(registry, tag)
  if (blocks.length === 0 || isAlias(registry[tag]!))
    return Result.fail([{ kind: "unknownTag", tag }])
  const problems: PropsProblem[] = []
  const variants = blocks.map((block) => variantRows(tag, block, problems))
  const names = [...new Set(variants.flatMap((variant) => variant.map((row) => row.name)))]
  const rows = names.map((name): PropRow => {
    const each = variants.map((variant) => variant.find((row) => row.name === name))
    const taking = each.filter((row) => row !== undefined)
    const agreed = (on: "description" | "default"): string | undefined => {
      const given = [...new Set(taking.map((row) => row[on]).filter((v) => v !== undefined))]
      if (given.length > 1) problems.push({ kind: "variantsDisagree", tag, prop: name, on })
      return given[0]
    }
    const members = [...new Set(taking.flatMap((row) => row.members))]
    const known = members.filter((member) => member !== "unknown" && member !== "never")
    if (known.length === 0) problems.push({ kind: "anyValue", tag, prop: name })
    const description = agreed("description")
    if (description === undefined) problems.push({ kind: "noDescription", tag, prop: name })
    return {
      name,
      type: known.join(" | "),
      required: each.every((row) => row?.required === true),
      default: agreed("default"),
      description: description ?? "",
      shown: taking.every((row) => row.shown),
    }
  })
  if (problems.length > 0) return Result.fail(problems)
  return Result.succeed([
    ...rows.filter((row) => row.required),
    ...rows.filter((row) => !row.required),
  ])
}

/** Whether `ast` says nothing of what is written: any value, a declared type, or a record of any value. */
const opaque = (ast: SchemaAST.AST): boolean =>
  ast._tag === "Unknown" ||
  ast._tag === "Any" ||
  ast._tag === "Declaration" ||
  ast._tag === "ObjectKeyword" ||
  (ast._tag === "Objects" &&
    ast.propertySignatures.length === 0 &&
    ast.indexSignatures.every(
      (index) => index.type._tag === "Unknown" || index.type._tag === "Any",
    ))

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u

/**
 * What an author writes for `ast`, as the members of a TypeScript union.
 * Each node is read by its encoded side, but where that is opaque and the
 * node's type side is not: a record that decodes to a struct only to refuse
 * unknown keys (showWhenBlock), a declared type that decodes to a union (a
 * form's value). Then its type side is read, each part of it by the same
 * rule. `unknown` for any value, and for a recursive schema's mention of
 * itself, which its description says.
 */
export function writtenType(ast: SchemaAST.AST): ReadonlyArray<string> {
  const encoded = SchemaAST.toEncoded(ast)
  const node = ast.encoding === undefined || (opaque(encoded) && !opaque(ast)) ? ast : encoded
  const inner = (child: SchemaAST.AST): string => {
    const members = writtenType(child)
    return members.length === 1 ? members[0]! : members.join(" | ")
  }
  switch (node._tag) {
    case "String":
    case "TemplateLiteral":
      return ["string"]
    case "Number":
      return ["number"]
    case "Boolean":
      return ["boolean"]
    case "BigInt":
      return ["bigint"]
    case "Null":
      return ["null"]
    case "Undefined":
    case "Void":
      return ["undefined"]
    case "Never":
      return ["never"]
    case "Unknown":
    case "Any":
    case "Declaration":
    case "Symbol":
    case "UniqueSymbol":
      return ["unknown"]
    case "ObjectKeyword":
      return ["object"]
    case "Literal":
      return [typeof node.literal === "bigint" ? `${node.literal}n` : JSON.stringify(node.literal)]
    case "Enum":
      return node.enums.map(([, value]) => JSON.stringify(value))
    case "Union":
      return [...new Set(node.types.flatMap((member) => writtenType(member)))]
    case "Arrays": {
      const element = (child: SchemaAST.AST): string => {
        const members = writtenType(child)
        return members.length === 1 ? members[0]! : `(${members.join(" | ")})`
      }
      if (node.elements.length === 0 && node.rest.length === 1)
        return [`${element(node.rest[0]!)}[]`]
      const items = node.elements.map((child) => inner(child))
      const [rest] = node.rest
      if (rest !== undefined) items.push(`...${element(rest)}[]`)
      return [`[${items.join(", ")}]`]
    }
    case "Objects": {
      const fields = node.propertySignatures.map((field) => {
        const name = String(field.name)
        const key = IDENTIFIER.test(name) ? name : JSON.stringify(name)
        return `${key}${SchemaAST.isOptional(field.type) ? "?" : ""}: ${inner(field.type)}`
      })
      const indexes = node.indexSignatures.map(
        (index) => `[key: ${inner(index.parameter)}]: ${inner(index.type)}`,
      )
      const all = [...fields, ...indexes]
      return [all.length === 0 ? "object" : `{ ${all.join(", ")} }`]
    }
    case "Suspend":
      return ["unknown"]
  }
}

/** The line before a page's generated table. */
export const TABLE_START =
  "{/* The props table: generated from the block's schema by `just props-tables`. Edit the schema, not the table. */}"
/** The line after it. */
export const TABLE_END = "{/* End of the props table. */}"

/** A table cell's text, its pipes escaped. */
const cell = (text: string): string => text.replaceAll("|", "\\|")

/** `rows` as the table a docs page shows, between `TABLE_START` and `TABLE_END`. */
export function propsTable(rows: ReadonlyArray<PropRow>): string {
  const yes = (on: boolean) => (on ? "Yes" : "No")
  return [
    TABLE_START,
    "",
    "| Prop | Type | Required | Default | Shown | Description |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${cell(inlineCode(row.name))} | ${cell(inlineCode(row.type))} | ${yes(row.required)} | ${
          row.default === undefined ? "" : cell(inlineCode(row.default))
        } | ${yes(row.shown)} | ${cell(row.description)} |`,
    ),
    "",
    "**Shown**: the block only shows the prop. What it reads, such as `{{ .inputs.name }}`, fills in once it has a value, and the block doesn't wait for it.",
    "",
    TABLE_END,
  ].join("\n")
}

/** Where a page's generated table is: the text before its first marker and after its last, or why there is none. */
export function tableRegion(page: string):
  | {
      readonly kind: "found"
      readonly before: string
      readonly table: string
      readonly after: string
    }
  | { readonly kind: "none" }
  | { readonly kind: "malformed" } {
  const start = page.indexOf(TABLE_START)
  const end = page.indexOf(TABLE_END)
  if (start === -1 && end === -1) return { kind: "none" }
  if (
    start === -1 ||
    end < start ||
    page.indexOf(TABLE_START, start + 1) !== -1 ||
    page.indexOf(TABLE_END, end + 1) !== -1
  )
    return { kind: "malformed" }
  return {
    kind: "found",
    before: page.slice(0, start),
    table: page.slice(start, end + TABLE_END.length),
    after: page.slice(end + TABLE_END.length),
  }
}

/** The folder under blocks/ a block's code and docs page are in: `AwsAuth` is in aws-auth. */
export const folderOf = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase()
