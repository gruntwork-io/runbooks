import { ifClass, roleKey } from "@runbooks/blocks-core/contract"
import { lookupOf, scriptSourcesOf } from "@runbooks/blocks-core/registry"
import { said, saidInCode } from "../../domain/boilerplate/said.ts"
import { namedWord } from "../../domain/exec/blockEnv.ts"
import { credentialPropOf, isSignIn, reachOf } from "../blockProps.ts"
import {
  envFromIdsOf,
  envFromSuggestedBy,
  idsAsWritten,
  type RunbookFacts,
  suggestFromOf,
  type Walked,
  whereOf,
} from "../facts.ts"
import { error, type Finding, warning } from "../findings.ts"
import { blockName, provides } from "../graph.ts"
import { nearest } from "../nearest.ts"

const saidList = (names: ReadonlyArray<string>): string => namedWord(names.join(", "), 400)

export function* envNameConflicts({ blocks, edges }: RunbookFacts): Generator<Finding> {
  const byIndex = new Map(blocks.map(({ node }) => [node.index, node]))
  const envNamesOf = ({ block }: Walked) => ifClass(block, "credential")?.envNames ?? []
  for (const { node: reader } of blocks) {
    const sources = edges.flatMap((edge) => {
      const target = byIndex.get(edge.to)
      return edge.from === reader.index &&
        edge.source._tag === "Prop" &&
        edge.source.capability === "env" &&
        target !== undefined
        ? [{ target, names: envNamesOf(target), span: edge.span }]
        : []
    })
    for (const [position, later] of sources.entries()) {
      for (const earlier of sources.slice(0, position)) {
        const shared = later.names.filter((name) => earlier.names.includes(name))
        if (shared.length === 0) continue
        yield warning(
          "envConflict",
          `\`envFrom\` on ${blockName(reader)} names ${blockName(earlier.target)} and ${blockName(later.target)}, which both declare ${shared.join(", ")}. A run gets ${shared.length === 1 ? "it" : "them"} from ${blockName(later.target)}, the later one.`,
          later.span,
          {
            tag: reader.tag,
            ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
          },
          "envFrom",
        )
      }
    }
  }
}

export function* unnamedGitCredentials(
  { blocks, edges }: RunbookFacts,
  errored: ReadonlySet<number>,
): Generator<Finding> {
  const nodes = blocks.map((read) => read.node)
  const [signIn, ...others] = nodes.filter(({ block }) => provides(block, "git-credential"))
  if (signIn?.idAsWritten === undefined || others.length > 0) return
  const id = said(signIn.idAsWritten)
  const named = new Set(
    edges.flatMap(({ from, source }) =>
      source._tag === "Prop" && source.capability === "git-credential" ? [from] : [],
    ),
  )
  for (const reader of nodes) {
    const prop = credentialPropOf(reader.block)
    if (prop === undefined || named.has(reader.index) || errored.has(reader.index)) continue
    const loses = `${lookupOf(reader.block) === undefined ? "" : "the block's form lists nothing from the git host, and "}its run uses a token only from its variables`
    yield warning(
      "unnamedGitCredential",
      `${blockName(reader)} names no git credential, and the runbook has one, ${blockName(signIn)}. Without \`${prop}\`, ${loses}. Add ${prop}="${id}" to name it; the block then waits for it to sign in.`,
      reader.span,
      {
        tag: reader.tag,
        ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
      },
      prop,
    )
  }
}

export function* unlistedTargets({ blocks, edges, targetLists }: RunbookFacts): Generator<Finding> {
  // Unlike `byId`, this keeps the last block of an id.
  const lastById = new Map(blocks.map(({ node }) => [node.id, node]))
  for (const { node: reader, written } of blocks) {
    const where = { index: reader.index, block: whereOf(reader), prop: "envFrom" }
    const span = written.get("envFrom")?.span ?? reader.span
    for (const { id, needs } of reader.shared.envFrom ?? []) {
      const source = lastById.get(id)
      if (needs === undefined || source === undefined) continue
      const read = edges.some(
        (edge) =>
          edge.from === reader.index &&
          edge.to === source.index &&
          edge.source._tag === "Prop" &&
          edge.source.capability === "env",
      )
      if (!read) continue
      const names = `\`envFrom\` on ${blockName(reader)} names`
      const reach = reachOf(source.block)
      if (reach === undefined) {
        const kinds = targetLists.map(({ tag, list }) => `<${tag}>'s \`${list}\``)
        yield error(
          "badProp",
          `${names} \`${saidInCode(needs.list)}\` for ${blockName(source)}, which has no list of its own to name from. Only a sign-in block with one has: ${kinds.join(", ")}. Name ${blockName(source)} by its id alone.`,
          span,
          where,
        )
        continue
      }
      if (reach.prop !== needs.list) {
        yield error(
          "badProp",
          `${names} \`${saidInCode(needs.list)}\` for ${blockName(source)}, whose list is \`${reach.prop}\`.`,
          span,
          { ...where, suggestion: reach.prop },
        )
        continue
      }
      if (source.readable === undefined || source.readable.without.has(reach.prop)) continue
      const listed = reach.roles(source.readable.props).map(({ role }) => role)
      for (const name of needs.names) {
        if (listed.some((role) => roleKey(role) === roleKey(name))) continue
        const suggestion = nearest(name, listed)
        yield error(
          "unknownRole",
          `${names} "${said(name)}" in \`${reach.prop}\`, ${
            listed.length === 0
              ? `but ${blockName(source)} has no \`${reach.prop}\`. List it there first.`
              : `which ${blockName(source)} doesn't list. It lists: ${saidList(listed)}.`
          }`,
          span,
          { ...where, ...(suggestion === undefined ? {} : { suggestion }) },
        )
      }
    }
  }
}

export function* unusedSignIns(
  { blocks: reads, taskProps }: RunbookFacts,
  errored: ReadonlySet<number>,
): Generator<Finding> {
  const nodes = reads.map((read) => read.node)
  const suggesting = reads.flatMap((read) => [...idsAsWritten(suggestFromOf(read)).keys()])
  const named = new Set([...reads.flatMap((read) => envFromIdsOf(read, taskProps)), ...suggesting])
  const others = new Set(
    nodes.flatMap(({ block, id }) => (!isSignIn(block) && id !== undefined ? [id] : [])),
  )
  const scripts = reads.filter((read) => {
    const { block, props, index } = read.node
    return (
      !errored.has(index) &&
      props !== undefined &&
      scriptSourcesOf(block, props).length > 0 &&
      envFromIdsOf(read, taskProps).every((id) => others.has(id))
    )
  })
  for (const signIn of nodes) {
    if (
      !isSignIn(signIn.block) ||
      (signIn.id !== undefined && named.has(signIn.id)) ||
      errored.has(signIn.index)
    )
      continue
    const [first, ...more] = scripts
      .filter(
        (script) =>
          script.node.index > signIn.index &&
          (signIn.id === undefined || !envFromSuggestedBy(script).has(signIn.id)),
      )
      .map((script) => script.node)
    if (first === undefined) continue
    const after =
      more.length === 0
        ? `${blockName(first)} runs`
        : `${blockName(first)} and ${more.length} more after it run`
    yield warning(
      "unusedSignIn",
      `No block names ${blockName(signIn)}, so its credentials reach no script: ${after} with your machine's logins, without this sign-in's variables. To run a script with these credentials, add envFrom={["${said(signIn.idAsWritten ?? "")}"]} to its block.`,
      signIn.span,
      whereOf(signIn),
      undefined,
    )
  }
}
