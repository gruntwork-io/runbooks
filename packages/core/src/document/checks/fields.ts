import { BlockId, ifClass } from "@runbooks/blocks-core/contract"
import { outputDeclsOf } from "@runbooks/blocks-core/registry"
import { said } from "../../domain/boilerplate/said.ts"
import { valueSources } from "../document.ts"
import { type ReadBlock, type RunbookFacts } from "../facts.ts"
import { error, type Finding, warning } from "../findings.ts"
import { blockName, provides } from "../graph.ts"
import { nearest } from "../nearest.ts"
import { references as mentionsIn, SHOWN_POLICY, templateOf } from "../valueTemplate.ts"
import { anyFieldSensitive, fieldSensitive, type FormAt, refusedName } from "../writtenNames.ts"

interface Sensitivity {
  readonly formOf: (block: ReadBlock) => FormAt
  readonly outputSensitive: (block: BlockId, key: string) => boolean
  readonly anyOutputSensitive: () => boolean
  readonly namesUnsure: (block: ReadBlock) => boolean
}

export function* unknownFields(
  { blocks, byId, fieldsOf }: RunbookFacts,
  errored: ReadonlySet<number>,
): Generator<Finding> {
  const known = new Map<number, ReadonlySet<string> | undefined>()
  const namesOf = (block: ReadBlock | undefined): ReadonlySet<string> | undefined => {
    if (block === undefined) return undefined
    const { index } = block.node
    if (!known.has(index)) {
      const fields = errored.has(index) ? undefined : fieldsOf(block)
      known.set(index, fields === undefined ? undefined : new Set(fields.map(({ name }) => name)))
    }
    return known.get(index)
  }
  for (const { node: reader, written } of blocks) {
    const at = written.get("env")?.span
    const mentions = Object.entries(reader.shared.env ?? {}).flatMap(([variable, value]) =>
      mentionsIn(templateOf(value, SHOWN_POLICY)).flatMap(({ reference }) =>
        reference._tag === "Input" ? [{ variable, path: reference.path.join(".") }] : [],
      ),
    )
    if (at === undefined || mentions.length === 0) continue
    const fields = valueSources(reader, reader, (id) => byId.get(id)?.node).map((source) =>
      namesOf(source === undefined ? undefined : blocks[source.index]),
    )
    if (fields.includes(undefined)) continue
    const forms = [...new Set(fields)].filter((names) => names !== undefined)
    const where = {
      tag: reader.tag,
      ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
    }
    const warned = new Set<string>()
    for (const { variable, path } of mentions) {
      const [field = path] = path.split(".")
      if (forms.some((names) => names.has(field)) || warned.has(`${variable}.${field}`)) continue
      warned.add(`${variable}.${field}`)
      yield warning(
        "unknownField",
        `\`${said(variable)}\` in \`env\` reads \`{{ .inputs.${said(path)} }}\`, but no form ${blockName(reader)} reads has a field \`${said(field)}\`, so its run fails before it starts. Name the form that has it in \`inputsId\`, or write the field's name as that form does.`,
        at,
        where,
        "env",
        () =>
          nearest(
            field,
            forms.flatMap((names) => [...names]),
          ),
      )
    }
  }
}

export function sensitivityOf({ byId, unread, fieldsOf }: RunbookFacts): Sensitivity {
  const forms = new Map<number, FormAt>()
  const formOf = (block: ReadBlock): FormAt => {
    const walked = block.node
    const known = forms.get(walked.index)
    if (known !== undefined) return known
    const form: FormAt = {
      index: walked.index,
      fields: fieldsOf(block) ?? [],
      inherits: ifClass(walked.block, "task")?.inheritsFields === true,
      reads: () =>
        (walked.shared.inputsId ?? []).flatMap((id) => {
          const named = byId.get(id)
          return named === undefined ? [] : [formOf(named)]
        }),
    }
    forms.set(walked.index, form)
    return form
  }
  const outputSensitive = (block: BlockId, key: string): boolean => {
    const named = byId.get(block)
    const target = named?.node
    if (named === undefined || target?.props === undefined) return false
    const decl = Object.entries(outputDeclsOf(target.block, target.props)).find(
      ([name]) => name === key,
    )?.[1]
    if (decl === undefined) return false
    return "sensitive" in decl
      ? decl.sensitive
      : fieldSensitive(formOf(named), decl.field, outputSensitive)
  }
  const anyOutputSensitive = (): boolean =>
    [...byId].some(
      ([id, { node }]) =>
        node.props !== undefined &&
        Object.keys(outputDeclsOf(node.block, node.props)).some((key) => outputSensitive(id, key)),
    )
  // Whether a file left unread, or a form `inputsId` names that can't be read, leaves open what a
  // name reads.
  const namesUnsure = ({ node: { index, shared }, wrongShared }: ReadBlock): boolean =>
    unread.has(index) ||
    wrongShared.has("inputsId") ||
    (shared.inputsId ?? []).some((id) => {
      const named = byId.get(id)
      return (
        named === undefined ||
        !provides(named.node.block, "values") ||
        fieldsOf(named) === undefined
      )
    })
  return { formOf, outputSensitive, anyOutputSensitive, namesUnsure }
}

export function* sensitiveNames(
  facts: RunbookFacts,
  errored: ReadonlySet<number>,
): Generator<Finding> {
  const { blocks, texts } = facts
  const { formOf, outputSensitive, anyOutputSensitive, namesUnsure } = sensitivityOf(facts)
  const found = blocks.flatMap((read) => {
    const { node: reader, written } = read
    const { props } = reader
    const task = ifClass(reader.block, "task")
    if (
      task?.writtenNames === undefined ||
      props === undefined ||
      (errored.has(reader.index) && namesUnsure(read))
    )
      return []
    const form = formOf(read)
    const defaults = new Map(
      form.fields.flatMap((field) =>
        typeof field.default === "string" && !field.sensitive
          ? [[field.name, field.default] as const]
          : [],
      ),
    )
    const refused = refusedName(
      task.writtenNames(props, texts.get(reader.index) ?? new Map(), defaults),
      (source) =>
        source._tag === "Input"
          ? fieldSensitive(form, source.name, outputSensitive)
          : outputSensitive(source.block, source.key),
      () => anyFieldSensitive(form, outputSensitive) || anyOutputSensitive(),
    )
    return refused === undefined ? [] : [{ reader, written, ...refused }]
  })
  for (const { reader, written, prop, message } of found) {
    const from = prop === undefined ? undefined : written.get(prop)
    yield error("badProp", message, from?.span ?? reader.span, {
      index: reader.index,
      block: {
        tag: reader.tag,
        ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
      },
      ...(prop === undefined ? {} : { prop }),
    })
  }
}
