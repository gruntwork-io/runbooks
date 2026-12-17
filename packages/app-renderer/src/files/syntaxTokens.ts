import { refractor } from "refractor/core"
import bash from "refractor/bash"
import go from "refractor/go"
import hcl from "refractor/hcl"
import json from "refractor/json"
import markdown from "refractor/markdown"
import python from "refractor/python"
import typescript from "refractor/typescript"
import yaml from "refractor/yaml"

const GRAMMARS = { bash, go, hcl, json, markdown, python, typescript, yaml } as const
export type Language = keyof typeof GRAMMARS
for (const grammar of Object.values(GRAMMARS)) refractor.register(grammar)

export const isLanguage = (name: unknown): name is Language =>
  typeof name === "string" && Object.hasOwn(GRAMMARS, name)

export type Token = readonly [classes: string, text: string]

type Node = ReturnType<typeof refractor.highlight>["children"][number]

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
