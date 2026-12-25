import { ifClass, type Suggests } from "@runbooks/blocks-core/contract"
import { type Field, type Suggest, SUGGEST_PRINCIPAL, suggestOf } from "@runbooks/blocks-core/form"
import { blocksOf, type Registry, suggestsOf } from "@runbooks/blocks-core/registry"
import { oneValueOf } from "../../domain/boilerplate/formSpec.ts"
import { said, saidInCode } from "../../domain/boilerplate/said.ts"
import { sensitivityOf } from "./fields.ts"
import {
  idsAsWritten,
  type ReadBlock,
  repeatedIds,
  type RunbookFacts,
  suggestFromOf,
  type Walked,
} from "../facts.ts"
import { error, type Finding, warning } from "../findings.ts"
import { blockName } from "../graph.ts"
import { nearest } from "../nearest.ts"
import { noListOf } from "../suggestParents.ts"
import { fieldSensitive } from "../writtenNames.ts"

/** The first field of each name a form sees: its own, then those of its `inputsId`, the last first. `whole` says no name is missing from it. */
interface FieldsSeen {
  readonly byName: ReadonlyMap<string, Field>
  readonly whole: boolean
}

export function* suggestions(
  facts: RunbookFacts,
  errored: ReadonlySet<number>,
): Generator<Finding> {
  const { registry, byId, fieldsOf, blocks: reads } = facts
  const { formOf, outputSensitive } = sensitivityOf(facts)
  const ids = reads.flatMap(({ node }) =>
    node.idAsWritten === undefined ? [] : [node.idAsWritten],
  )
  for (const read of reads) {
    const reader = read.node
    const written = suggestFromOf(read)
    const listed = reader.shared.suggestFrom ?? []
    const named = [...new Set(listed)]
    const sound = !errored.has(reader.index)
    const fields = fieldsOf(read)
    const suggesting = (fields ?? []).flatMap((field) => {
      const suggest = suggestOf(field)
      return suggest === undefined ? [] : [{ field, suggest }]
    })
    const where = {
      tag: reader.tag,
      ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
    }
    const span = written?.span ?? reader.span
    const detail = {
      block: where,
      index: reader.index,
      ...(written === undefined ? {} : { prop: "suggestFrom" }),
    }
    const asWritten = idsAsWritten(written)
    const providers = new Map<string, Walked>()
    const suggestsOfProvider = new Map<string, Suggests>()
    const signsIn = new Set<string>()
    const repeated = named.filter((id) => listed.indexOf(id) !== listed.lastIndexOf(id))
    if (repeated.length > 0)
      yield error(
        "badProp",
        `\`suggestFrom\` on ${blockName(reader)} names ${repeatedIds(repeated, asWritten)} more than once. Name each block once.`,
        span,
        detail,
      )
    for (const id of named) {
      const target = byId.get(id)?.node
      const shown = said(asWritten.get(id) ?? id)
      if (target === undefined) {
        yield error(
          "missingReference",
          `\`suggestFrom\` on ${blockName(reader)} names "${shown}", and no block has that id.`,
          span,
          { ...detail, suggestion: () => nearest(asWritten.get(id) ?? id, ids) },
        )
        continue
      }
      const signIn = ifClass(target.block, "credential")
      if (signIn !== undefined) signsIn.add(signIn.provider)
      if (signIn?.suggests === undefined) {
        yield error(
          "badProp",
          `\`suggestFrom\` on ${blockName(reader)} names ${blockName(target)}, which ${signIn === undefined ? "is not a sign-in block" : "offers nothing for a form to suggest"}. A form can suggest from: ${suggestingKinds(registry)}.`,
          span,
          detail,
        )
        continue
      }
      const { provider } = signIn
      const earlier = providers.get(provider)
      if (earlier !== undefined) {
        yield error(
          "badProp",
          `\`suggestFrom\` on ${blockName(reader)} names ${blockName(earlier)} and ${blockName(target)}, which both sign in to ${said(provider)}. Name one block for each provider.`,
          span,
          detail,
        )
        continue
      }
      providers.set(provider, target)
      const suggests = target.props === undefined ? undefined : suggestsOf(signIn, target.props)
      if (suggests !== undefined) suggestsOfProvider.set(provider, suggests)
    }
    // A block with an error may have fields that weren't read.
    if (sound && fields !== undefined && named.length > 0 && suggesting.length === 0)
      yield warning(
        "ignoredSetting",
        `\`suggestFrom\` on ${blockName(reader)} does nothing: none of the block's fields has an \`x-suggest\`. Remove it, or add an \`x-suggest\` to a field.`,
        span,
        where,
        "suggestFrom",
      )
    let seen: FieldsSeen | undefined
    for (const { field, suggest } of suggesting) {
      const list = `${said(suggest.provider)}/${said(suggest.list)}`
      const subject = `the field "${said(field.name)}" suggests from "${list}" in its \`x-suggest\``
      const parent = suggest.parent === undefined ? undefined : oneValueOf(suggest.parent)
      const name = parent?._tag === "Input" ? parent.path[0] : undefined
      let above: Field | undefined
      if (name !== undefined) {
        const { byName, whole } = (seen ??= fieldsSeen(read, facts, errored))
        above = byName.get(name)
        if (above === undefined && whole) {
          yield error(
            "badProp",
            `${subject}, with a \`parent\` that reads "${said(name)}", but no field of this form, or of the forms it reads, has that name.`,
            span,
            { ...detail, suggestion: () => nearest(name, [...byName.keys()]) },
          )
          continue
        }
      }
      if (!signsIn.has(suggest.provider)) {
        if (!sound) continue
        yield warning(
          "ignoredSetting",
          `${subject}, but ${written === undefined ? "the block has no `suggestFrom`" : `\`suggestFrom\` names no ${said(suggest.provider)} sign-in block`}, so the field has no suggestions.`,
          span,
          where,
          written === undefined ? undefined : "suggestFrom",
        )
        continue
      }
      const suggests = suggestsOfProvider.get(suggest.provider)
      if (suggests === undefined) continue
      const problem = suggestProblem(subject, suggest, suggests, () => {
        if (parent === undefined) return undefined
        const sensitive =
          parent._tag === "Input"
            ? fieldSensitive(formOf(read), parent.path[0] ?? "", outputSensitive)
            : outputSensitive(parent.block, parent.key)
        return sensitive ? suggest.parent : undefined
      })
      if (problem !== undefined)
        yield error("badProp", problem.message, span, {
          ...detail,
          ...(problem.suggestion === undefined ? {} : { suggestion: problem.suggestion }),
        })
      const noList = problem === undefined ? noListOf(suggest, suggests, above) : undefined
      if (noList !== undefined)
        yield warning("ignoredSetting", `${subject}, ${noList}.`, span, where, "suggestFrom")
    }
  }
}

function fieldsSeen(
  reader: ReadBlock,
  { byId, fieldsOf }: RunbookFacts,
  errored: ReadonlySet<number>,
): FieldsSeen {
  const byName = new Map<string, Field>()
  const later = [...new Set(reader.node.shared.inputsId)].reverse().map((id) => byId.get(id))
  for (const form of [reader, ...later]) {
    const fields = form === undefined ? undefined : fieldsOf(form)
    for (const field of fields ?? []) if (!byName.has(field.name)) byName.set(field.name, field)
    // A field that wasn't read may hide one of a form further on, so the search ends here.
    if (form === undefined || fields === undefined || errored.has(form.node.index))
      return { byName, whole: false }
  }
  return { byName, whole: true }
}

function suggestProblem(
  subject: string,
  suggest: Suggest,
  suggests: Suggests,
  sensitiveParent: () => string | undefined,
): { readonly message: string; readonly suggestion?: string } | undefined {
  const { provider, list: named } = suggest
  const list = said(`${provider}/${named}`)
  const principal = named === SUGGEST_PRINCIPAL
  const declared = Object.hasOwn(suggests.lists, named) ? suggests.lists[named] : undefined
  if (principal ? suggests.principal === undefined : declared === undefined) {
    const offered = [
      ...Object.keys(suggests.lists),
      ...(suggests.principal === undefined ? [] : [SUGGEST_PRINCIPAL]),
    ]
    const near = nearest(named, offered)
    return {
      message: `${subject}, but the ${said(provider)} sign-in block offers no such list. It offers: ${offered.map((offer) => `"${said(provider)}/${offer}"`).join(", ")}.`,
      ...(near === undefined ? {} : { suggestion: `${provider}/${near}` }),
    }
  }
  if (suggest.parent !== undefined && declared !== undefined) {
    const above = declared.under === undefined ? undefined : suggests.lists[declared.under]
    if (declared.under === undefined)
      return {
        message: `${subject}, with a \`parent\`, but "${list}" is a top-level list, which takes none. Remove \`parent\`.`,
      }
    if (declared.from === "choices" && above?.from === "targets")
      return {
        message: `${subject}, with a \`parent\`, but "${list}" is read under the sign-in's current ${said(declared.under)}, so it takes none. Remove \`parent\`.`,
      }
  }
  const sensitive = sensitiveParent()
  if (sensitive !== undefined)
    return {
      message: `${subject}, with a \`parent\` that reads \`${saidInCode(sensitive)}\`, which is sensitive: a sensitive value can't pick what a list suggests.`,
    }
  if (suggest.prefill === "current" && declared !== undefined) {
    if (declared.current === undefined)
      return {
        message: `${subject}, with \`prefill: current\`, but the sign-in has no current item of "${list}" to start the field with. Remove \`prefill\`.`,
      }
    if (suggest.value === "name" && declared.current.name === undefined)
      return {
        message: `${subject}, with \`prefill: current\` and \`value: name\`, but the sign-in has the current id of "${list}" and no name. Write \`value: id\`.`,
      }
  }
  return undefined
}

function suggestingKinds(registry: Registry): string {
  return [
    ...new Set(
      Object.keys(registry)
        .flatMap((tag) => blocksOf(registry, tag))
        .flatMap((candidate) =>
          ifClass(candidate, "credential")?.suggests !== undefined ? [`<${candidate.name}>`] : [],
        ),
    ),
  ].join(", ")
}
