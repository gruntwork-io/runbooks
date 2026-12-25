import { Option } from "effect"
import { withFullStop } from "../../cut-text.ts"
import { said } from "../../domain/boilerplate/said.ts"
import { credentialPropOf, refusalsOfAdding, writtenSchema } from "../blockProps.ts"
import {
  andList,
  blockIdOf,
  cutNames,
  entryText,
  idsAsWritten,
  namedFileLocation,
  type OlderProp,
  placeOf,
  pointSpan,
  propNaming,
  type ReadBlock,
  type RunbookFacts,
  strings,
  whereOf,
  type Written,
} from "../facts.ts"
import { type Finding, warning } from "../findings.ts"
import { nodeAt } from "../yamlData.ts"

export function* unknownProps({ blocks }: RunbookFacts): Generator<Finding> {
  for (const { node, written, uses, input } of blocks) {
    const { block, tag, index } = node
    for (const [key, prop] of written) {
      const use = uses.get(key)
      if (use?._tag === "OfChildren") {
        const from =
          block.children.kind === "yaml"
            ? "its YAML only in a ```yaml code fence"
            : `its \`${key}\` only from a code fence`
        yield warning(
          "unknownProp",
          `<${tag}> takes ${from} inside it, so the \`${key}\` prop is ignored.`,
          prop.span,
          whereOf(node),
          key,
        )
      } else if (use?._tag === "Unknown") {
        const { near } = use
        yield warning(
          "unknownProp",
          `<${tag}> has no \`${said(key)}\` prop, so it is ignored.`,
          prop.span,
          whereOf(node),
          key,
          (read) => {
            const naming = propNaming(read, block, written, prop.value, index)
            if (naming === undefined) return near
            const [name, suggestion] = naming
            const objections = refusalsOfAdding(writtenSchema(block), input, name, prop.value)
            if (objections === undefined) return near
            return objections.length === 0
              ? suggestion
              : {
                  instead: withFullStop(
                    `With \`${suggestion}\` in its place, <${tag}> has this error: ${objections.join("; ")}`,
                  ),
                }
          },
        )
      }
    }
  }
}

export function* olderProps({ blocks, refusedOlder }: RunbookFacts): Generator<Finding> {
  const still = (message: string, { node }: ReadBlock, key: string, { span }: Written) =>
    refusedOlder.has(placeOf(key, span))
      ? []
      : [warning("deprecatedProp", message, span, whereOf(node), key)]
  for (const block of blocks) {
    const older = [...block.written].flatMap(([key, at]) => {
      const use = block.uses.get(key)
      return use?._tag === "OlderCredential" || use?._tag === "OlderSource"
        ? [{ use, key, at }]
        : []
    })
    const alias = older.filter(({ use }) => use._tag === "OlderCredential").at(-1)
    const prop = credentialPropOf(block.node.block)
    const id = alias?.at.value
    if (alias !== undefined && typeof id === "string" && Option.isSome(blockIdOf(id)))
      yield* still(
        `\`${alias.key}\` still works as \`${prop}\`, its generic name: ${prop}="${said(id)}" names the same block.`,
        block,
        alias.key,
        alias.at,
      )
    yield* olderSources(
      block,
      older.flatMap(({ use, at }) => (use._tag === "OlderSource" ? [{ prop: use.prop, at }] : [])),
      still,
    )
  }
}

function* olderSources(
  block: ReadBlock,
  sources: ReadonlyArray<OlderProp>,
  still: (message: string, block: ReadBlock, key: string, at: Written) => ReadonlyArray<Finding>,
): Generator<Finding> {
  const { node, written, uses, wrongShared } = block
  const moved = [...written].filter(([key]) => uses.get(key)?._tag === "MovedList").at(-1)
  if (wrongShared.has("envFrom") || (moved !== undefined && strings(moved[1].value).length > 0))
    return
  const asWritten = new Map(idsAsWritten(written.get("envFrom")))
  const read = sources.flatMap(({ prop, at }) => {
    const named = at.value
    if (typeof named !== "string") return []
    const id = blockIdOf(named)
    if (Option.isNone(id)) return []
    if (!asWritten.has(id.value)) asWritten.set(id.value, named)
    return [{ prop, at }]
  })
  const replacement = `envFrom={[${(node.shared.envFrom ?? []).map(({ id, needs }) => entryText(`"${said(asWritten.get(id) ?? id)}"`, cutNames(needs))).join(", ")}]}`
  const replaced = [
    ...(uses.get("envFrom")?._tag === "Shared" ? ["envFrom"] : []),
    ...read.map(({ prop }) => prop.name),
  ].map((key) => `\`${key}\``)
  const inPlaceOf = replaced.length > 1 ? `, in place of ${andList(replaced)},` : ""
  for (const {
    prop: { name: key, newer },
    at,
  } of read) {
    const works =
      newer !== undefined
        ? `\`${key}\` still works as \`${newer}\`, its generic name, and \`envFrom\` replaces both`
        : `\`${key}\` still works, and \`envFrom\` replaces it`
    yield* still(`${works}: ${replacement}${inPlaceOf} passes the same variables.`, block, key, at)
  }
}

export function* ignoredSettings({ file, blocks, ignored }: RunbookFacts): Generator<Finding> {
  for (const { node, yaml } of blocks) {
    const where = whereOf(node)
    const { children } = node.block
    const childrenProp = children.kind === "yaml" ? children.prop : undefined
    for (const setting of ignored.get(node.index) ?? []) {
      if (setting._tag === "InFile") {
        yield warning(
          setting.code ?? "ignoredSetting",
          setting.message,
          pointSpan(setting.at.line, setting.at.column),
          where,
          setting.prop,
          undefined,
          namedFileLocation(file, setting.at.file),
        )
        continue
      }
      const offset =
        yaml === undefined ? undefined : nodeAt(yaml.doc.contents, setting.path)?.range?.[0]
      const at = yaml === undefined || offset === undefined ? undefined : yaml.lines.linePos(offset)
      const has = setting.code === undefined ? "a setting that does nothing" : "a number to check"
      yield warning(
        setting.code ?? "ignoredSetting",
        `The YAML in <${node.tag}> has ${has}: ${setting.message}.`,
        yaml === undefined || at === undefined
          ? node.span
          : pointSpan(yaml.start.line + at.line, yaml.start.column - 1 + at.col),
        where,
        childrenProp ?? "",
      )
    }
  }
}
