/**
 * A credential block's `defaultTab`: the id of one of its sign-in methods.
 * Every auth block takes it, and each refuses the same way: an id it has no
 * method for is a configuration error at the prop, naming the ids it has.
 * One that reads a value, `{{ .inputs.Tab }}`, is checked once filled, so
 * a filled value that names no method fails the block.
 */
import { Schema } from "effect"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"

/** `methods` maps each method's id to the name its tab shows. */
export const methodTab = (methods: Readonly<Record<string, string>>) => {
  const named = Object.entries(methods).map(([id, label]) => `"${id}" (${label})`)
  const choices =
    named.length > 1 ? `${named.slice(0, -1).join(", ")} or ${named.at(-1)}` : named.join("")
  return Schema.String.check(
    Schema.makeFilter((tab: string) =>
      isTemplateString(tab) || Object.hasOwn(methods, tab)
        ? undefined
        : `it is ${choices}: the method the block opens on`,
    ),
  ).annotate({ description: `The tab the block opens on: ${choices}.` })
}
