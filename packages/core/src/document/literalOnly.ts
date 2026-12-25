import { Predicate } from "effect"
import type { Node as EstreeNode, Program } from "estree"
import { cutText } from "../cut-text.ts"
import type { MdxNode } from "./mdx.ts"

export interface Refusal {
  readonly node: MdxNode
  readonly message: string
  readonly element?: string
  readonly prop?: string
}

const LITERALS_HINT =
  "Only literal values are allowed: strings, finite numbers, booleans, null, template strings without ${...}, and arrays or objects of those."

export function refusals(tree: MdxNode): ReadonlyArray<Refusal> {
  const found: Refusal[] = []
  const visit = (node: MdxNode) => {
    switch (node.type) {
      case "mdxjsEsm":
        found.push({
          node,
          message: `\`import\` and \`export\` statements are not allowed in runbooks. Remove "${excerpt(node.value)}".`,
        })
        break
      case "mdxFlowExpression":
      case "mdxTextExpression":
        if (!isLiteralProgram(node.data?.estree)) {
          found.push({
            node,
            message: `the expression {${excerpt(node.value)}} is not allowed in runbooks. ${LITERALS_HINT}`,
          })
        }
        break
      case "mdxJsxFlowElement":
      case "mdxJsxTextElement":
        found.push(...elementRefusals(node))
        break
      case "link":
      case "image":
      case "definition":
        if (node.url !== undefined && isJavascriptUrl(node.url)) {
          const kind = node.type === "definition" ? "link definition" : node.type
          found.push({
            node,
            message: `\`javascript:\` URLs like this ${kind}'s are not allowed in runbooks.`,
          })
        }
        break
    }
    node.children?.forEach(visit)
  }
  visit(tree)
  return found
}

const BLOCKED_ELEMENTS = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "fencedframe",
  "portal",
  "object",
  "embed",
  "webview",
  "meta",
  "base",
  "link",
  "style",
])

const BLOCKED_PROPS = new Set(["dangerouslysetinnerhtml", "srcdoc", "__proto__"])

/** Browsers drop leading C0 controls and spaces before a URL's scheme, and tabs and newlines inside it. */
const JAVASCRIPT_SCHEME =
  /^j[\r\n\t]*a[\r\n\t]*v[\r\n\t]*a[\r\n\t]*s[\r\n\t]*c[\r\n\t]*r[\r\n\t]*i[\r\n\t]*p[\r\n\t]*t[\r\n\t]*:/i

function isJavascriptUrl(text: string): boolean {
  let start = 0
  while (start < text.length && text.charCodeAt(start) <= 0x20) start++
  return JAVASCRIPT_SCHEME.test(text.slice(start))
}

function elementRefusals(element: MdxNode): Refusal[] {
  const name = element.name ?? ""
  const tag = `<${name}>`
  const found: Refusal[] = []
  const refuse = (message: string) => found.push({ node: element, message, element: name })

  if (/^[a-z]/.test(name) && BLOCKED_ELEMENTS.has(name.toLowerCase())) {
    refuse(`${tag} elements are not allowed in runbooks.`)
  }
  if (name.includes(".")) {
    refuse(
      `dotted element names like ${tag} are not allowed in runbooks. Use the block name on its own.`,
    )
  }
  if (name.includes("-")) refuse(`custom elements like ${tag} are not allowed in runbooks.`)
  if (name.includes(":")) {
    refuse(`namespaced element names like ${tag} are not allowed in runbooks.`)
  }

  for (const attribute of element.attributes ?? []) {
    const prop = attribute.name ?? ""
    const refuseProp = (message: string) =>
      found.push({ node: attribute, message, element: name, prop })

    if (attribute.type === "mdxJsxExpressionAttribute") {
      found.push({
        node: attribute,
        element: name,
        message: `spread props like {${excerpt(attribute.value)}} on ${tag} are not allowed in runbooks. Pass each prop separately. ${LITERALS_HINT}`,
      })
      continue
    }
    if (BLOCKED_PROPS.has(prop.toLowerCase())) {
      refuseProp(`the \`${prop}\` prop of ${tag} is not allowed in runbooks.`)
    }
    const value = attribute.value
    if (
      Predicate.isNotNullish(value) &&
      typeof value !== "string" &&
      !isLiteralProgram(value.data?.estree)
    ) {
      refuseProp(
        `the \`${prop}\` prop of ${tag} must be a literal value, not {${excerpt(value.value)}}. ${LITERALS_HINT}`,
      )
    }
    if (propStrings(value).some((text) => text.split(";").some(isJavascriptUrl))) {
      refuseProp(
        `\`javascript:\` URLs like the \`${prop}\` prop of ${tag} are not allowed in runbooks.`,
      )
    }
  }
  return found
}

function propStrings(value: MdxNode["value"]): string[] {
  if (typeof value === "string") return [value]
  const statement = value?.data?.estree?.body[0]
  return statement?.type === "ExpressionStatement" ? literalStrings(statement.expression) : []
}

function literalStrings(node: EstreeNode | null): string[] {
  if (node?.type === "Literal") return typeof node.value === "string" ? [node.value] : []
  if (node?.type === "TemplateLiteral") {
    return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw)
  }
  if (node?.type === "ArrayExpression") return node.elements.flatMap(literalStrings)
  return []
}

function isLiteralProgram(program: Program | null | undefined): boolean {
  if (!program) return false
  const [statement, ...rest] = program.body
  if (!statement) return true
  if (rest.length > 0) return false
  return statement.type === "ExpressionStatement" && isLiteralValue(statement.expression)
}

function isLiteralValue(node: EstreeNode | null): boolean {
  if (!node) return false
  if (node.type === "Literal") return node.value !== Infinity
  if (node.type === "TemplateLiteral") return node.expressions.length === 0
  if (node.type === "UnaryExpression") {
    return (
      (node.operator === "-" || node.operator === "+") &&
      node.argument.type === "Literal" &&
      typeof node.argument.value === "number" &&
      isLiteralValue(node.argument)
    )
  }
  if (node.type === "ArrayExpression") return node.elements.every(isLiteralValue)
  if (node.type === "ObjectExpression") {
    return node.properties.every(
      (property) =>
        property.type === "Property" &&
        property.kind === "init" &&
        !property.computed &&
        !property.method &&
        !isProtoKey(property.key) &&
        isLiteralValue(property.value),
    )
  }
  return false
}

function isProtoKey(key: EstreeNode): boolean {
  return (
    (key.type === "Identifier" && key.name === "__proto__") ||
    (key.type === "Literal" && key.value === "__proto__")
  )
}

function excerpt(source: MdxNode["value"]): string {
  const text = typeof source === "string" ? source.replace(/\s+/g, " ").trim() : ""
  return text.length > 60 ? `${cutText(text, 57)}...` : text
}
