import { Deferred, Effect } from "effect"
import { makeTestBoilerplate } from "./TestLayer.ts"

const at = (variables: Readonly<Record<string, unknown>>, path: string): string => {
  const read = path
    .split(".")
    .reduce<unknown>(
      (value, key) => (value as Record<string, unknown> | undefined)?.[key],
      variables,
    )
  return typeof read === "string" ? read : JSON.stringify(read ?? "")
}

/** Renders `{{ .a.b }}`, also with `| upper` or `| lower`. A render that reads a held text waits for its release. */
export const heldRenders = () => {
  const held = new Map<string, Deferred.Deferred<void>>()
  const layer = makeTestBoilerplate({
    renderPreview: (template, variables) =>
      Effect.gen(function* () {
        const reads = Array.from(
          template.matchAll(/\{\{\s*\.([\w.]+)(?:\s*\|\s*(upper|lower))?\s*\}\}/g),
        )
        for (const [, path] of reads) {
          const gate = held.get(at(variables, path!))
          if (gate !== undefined) yield* Deferred.await(gate)
        }
        const text = reads.reduce(
          (rendered, [read, path, filter]) =>
            rendered.replace(read, () => {
              const value = at(variables, path!)
              return filter === "upper" ? value.toUpperCase() : value
            }),
          template,
        )
        return { text, length: text.length }
      }),
  })
  return {
    layer,
    hold: (text: string) =>
      Effect.sync(() => void held.set(text, held.get(text) ?? Deferred.makeUnsafe())),
    release: (text: string) =>
      Effect.suspend(() => {
        const gate = held.get(text)
        held.delete(text)
        return gate === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(gate, undefined))
      }),
  }
}
