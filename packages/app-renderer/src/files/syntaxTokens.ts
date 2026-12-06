/**
 * A text's tokens in a language a Files card colours, by Prism's grammars
 * through refractor, as today's cards colour it (CodeFileCollection.tsx,
 * RepositoryFileBrowser.tsx, through react-syntax-highlighter's PrismLight).
 * Only the languages runbooks generate are bundled. The syntax worker runs
 * it (syntaxWorker.ts), off the window's thread: on some texts Prism takes
 * seconds (syntax.tsx).
 */
import { refractor } from "refractor/core"
import bash from "refractor/bash"
import go from "refractor/go"
import hcl from "refractor/hcl"
import json from "refractor/json"
import markdown from "refractor/markdown"
import python from "refractor/python"
import typescript from "refractor/typescript"
import yaml from "refractor/yaml"

/** Each language a card colours, by Prism's name for it, which picks its grammar. */
const GRAMMARS = { bash, go, hcl, json, markdown, python, typescript, yaml } as const
export type Language = keyof typeof GRAMMARS
for (const grammar of Object.values(GRAMMARS)) refractor.register(grammar)

/** Whether `name` is the name of a language a card colours. */
export const isLanguage = (name: unknown): name is Language =>
  typeof name === "string" && Object.hasOwn(GRAMMARS, name)

/**
 * A run of a text: the classes of each token Prism found around it,
 * space-separated, once each, or "" outside every token; and the run.
 */
export type Token = readonly [classes: string, text: string]

type Node = ReturnType<typeof refractor.highlight>["children"][number]

/**
 * `text`'s tokens in `language`, in order, whose runs make `text`. A
 * token inside another is one run with the classes of both, as
 * react-syntax-highlighter gives it, so a card draws no element inside
 * another (syntax.tsx).
 */
export function tokensOf(text: string, language: Language): Token[] {
  const tokens: Token[] = []
  const add = (nodes: ReadonlyArray<Node>, classes: ReadonlyArray<string>) => {
    for (const node of nodes)
      if (node.type === "text") tokens.push([classes.join(" "), node.value])
      else if (node.type === "element") {
        const own = node.properties.className
        add(
          node.children,
          Array.isArray(own) ? Array.from(new Set([...classes, ...own.map(String)])) : classes,
        )
      }
  }
  add(refractor.highlight(text, language).children, [])
  return tokens
}
