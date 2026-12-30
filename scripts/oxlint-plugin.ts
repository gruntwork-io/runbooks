import { existsSync, readdirSync, readFileSync } from "node:fs"
import { builtinModules } from "node:module"
import path from "node:path"
import { CHECKED_TEST_SUPPORT } from "./checked-test-support.ts"
import { isPackage, PACKAGES, packageOf, type PackageName } from "./packages.ts"

const REPO = path.resolve(import.meta.dirname, "..")

const REGISTRY = "blocks/index.ts"
const VIEWS = "blocks/views.ts"
const REGISTRY_FILES: ReadonlySet<string> = new Set([REGISTRY, VIEWS])

const REGISTRY_LINE = /^export \{ (\w+) as (\w+) \} from "\.\/([\w-]+)\/block\.ts"$/

interface LineForm {
  readonly line: RegExp
  readonly holds: string
}

const LINES: ReadonlyMap<string, LineForm> = new Map([
  [
    REGISTRY,
    {
      line: REGISTRY_LINE,
      holds:
        'one line per block or alias, naming the block\'s block.ts, `export { command as Command } from "./command/block.ts"`',
    },
  ],
  [
    VIEWS,
    {
      line: /^export \{ (\w+) as (\w+) \} from "\.\/([\w-]+)\/View\.tsx"$/,
      holds:
        'one line per block with a view of its own, naming the view in the block\'s View.tsx, `export { AdmonitionView as Admonition } from "./admonition/View.tsx"`',
    },
  ],
  [
    "blocks/fakes.ts",
    {
      line: /^export \{ (\w+) as (\w+) \} from "\.\/([\w-]+)\/fake\.ts"$/,
      holds:
        'one line per credential provider with a fake, naming the fake in its block\'s fake.ts, `export { AWS_FAKE as aws } from "./aws-auth/fake.ts"`',
    },
  ],
  [
    "blocks/inProcess.ts",
    {
      line: /^export \{ (\w+) as (\w+) \} from "\.\/([\w-]+)\/inProcess\.ts"$/,
      holds:
        'one line per credential provider served in process, naming its forms in its block\'s inProcess.ts, `export { GIT_IN_PROCESS as git } from "./git-auth/inProcess.ts"`',
    },
  ],
])

interface Position {
  readonly line: number
}

interface Node {
  readonly type: string
  readonly loc: { readonly start: Position }
  readonly source?: { readonly type: string; readonly value: unknown } | null
  readonly value?: unknown
  readonly name?: string
  readonly computed?: boolean
  readonly key?: Node
  readonly exported?: Node
  readonly specifiers?: ReadonlyArray<Node>
  readonly declaration?: Node | null
  readonly body?: ReadonlyArray<Node>
  readonly property?: Node
  readonly object?: Node
  readonly callee?: Node
  readonly imported?: Node
  readonly local?: Node
  readonly properties?: ReadonlyArray<Node>
  readonly meta?: Node
  readonly id?: Node
  readonly init?: Node | null
  readonly left?: Node
  readonly right?: Node
  readonly operator?: string
  readonly expression?: Node
  readonly argument?: Node
  readonly test?: Node
  readonly consequent?: Node
  readonly alternate?: Node | null
  readonly arguments?: ReadonlyArray<Node>
  readonly elements?: ReadonlyArray<Node | null>
  readonly cases?: ReadonlyArray<Node>
  readonly expressions?: ReadonlyArray<Node>
  readonly quasis?: ReadonlyArray<Node>
  readonly tag?: Node
  readonly quasi?: Node
  readonly parent?: Node
}

interface Context {
  readonly filename: string
  readonly options: ReadonlyArray<{ readonly root?: string } | undefined>
  readonly sourceCode: {
    readonly lines: ReadonlyArray<string>
    getText(node: Node): string
  }
  report(problem: { node: unknown; messageId: string; data?: Record<string, string> }): void
}

const ROOT_OPTION = [
  {
    type: "object",
    properties: { root: { type: "string" } },
    additionalProperties: false,
  },
]

function fileOf(context: Context): { readonly root: string; readonly file: string } {
  const root = context.options[0]?.root ?? REPO
  return { root, file: path.relative(root, context.filename).split(path.sep).join("/") }
}

function target(root: string, filename: string, spec: string): string {
  return path
    .relative(root, path.resolve(path.dirname(filename), spec))
    .split(path.sep)
    .join("/")
}

function imports(check: (node: Node) => void) {
  return {
    ImportDeclaration: check,
    ExportAllDeclaration: check,
    ExportNamedDeclaration: check,
    ImportExpression: check,
  }
}

function specOf(node: Node): string | undefined {
  const source = node.source
  return source?.type === "Literal" && typeof source.value === "string" ? source.value : undefined
}

const where = (name: string | undefined) => name ?? "outside the packages"

const noRelativeImportAcrossPackages = {
  meta: {
    type: "problem",
    docs: { description: "A relative import may not cross a package boundary" },
    messages: {
      crosses:
        "{{spec}} crosses from {{from}} into {{to}}. Import a package by name, as @runbooks/<package>/<export>, from a package that references it.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { root, file } = fileOf(context)
    const from = packageOf(file)
    return imports((node) => {
      const spec = specOf(node)
      if (spec === undefined || (!spec.startsWith("./") && !spec.startsWith("../"))) return
      const to = packageOf(target(root, context.filename, spec))
      if (to === from) return
      context.report({
        node: node.source,
        messageId: "crosses",
        data: { spec, from: where(from), to: where(to) },
      })
    })
  },
}

function blockFolderOf(file: string): string | undefined {
  if (packageOf(file) !== "blocks") return undefined
  const [, folder, ...rest] = file.split("/")
  return rest.length > 0 ? folder : undefined
}

const noImportBetweenBlocks = {
  meta: {
    type: "problem",
    docs: { description: "A block's folder may not import another block's folder or the registry" },
    messages: {
      between:
        "{{spec}} reaches from blocks/{{from}}/ into {{to}}. A block imports no other block: code two blocks need moves to blocks/core or a service.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { root, file } = fileOf(context)
    const from = blockFolderOf(file)
    if (from === undefined) return {}
    return imports((node) => {
      const spec = specOf(node)
      if (spec === undefined) return
      let to: string | undefined
      if (spec === "@runbooks/blocks" || spec.startsWith("@runbooks/blocks/")) {
        to = "the registry"
      } else if (spec.startsWith("./") || spec.startsWith("../")) {
        const resolved = target(root, context.filename, spec)
        if (packageOf(resolved) !== "blocks" || blockFolderOf(resolved) === from) return
        const folder = blockFolderOf(resolved)
        to = folder === undefined ? resolved : `blocks/${folder}/`
      }
      if (to === undefined) return
      context.report({ node: node.source, messageId: "between", data: { spec, from, to } })
    })
  },
}

const REACT = /^react(-dom)?(\/|$)/

const declaresABlock = (file: string): boolean =>
  packageOf(file) === "blocks" && /^blocks\/[^/]+\/(?:block|shape)\.ts$/.test(file)

const noReactInBlockTs = {
  meta: {
    type: "problem",
    docs: { description: "A block's block.ts or shape.ts may not import React or a view" },
    messages: {
      react:
        "{{file}} imports {{spec}}. The engine and the CLI load {{file}}, so it imports no React: the view goes in View.tsx and a line in blocks/views.ts.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    if (!declaresABlock(file)) return {}
    return imports((node) => {
      const spec = specOf(node)
      if (spec === undefined || !(REACT.test(spec) || spec.endsWith(".tsx"))) return
      context.report({
        node: node.source,
        messageId: "react",
        data: { spec, file: path.basename(file) },
      })
    })
  },
}

const NODE_BUILTINS: ReadonlySet<string> = new Set(builtinModules)
const isNodeBuiltin = (spec: string) =>
  spec.startsWith("node:") || NODE_BUILTINS.has(spec.split("/")[0] ?? spec)

const noNodeInBlockTs = {
  meta: {
    type: "problem",
    docs: { description: "A block's block.ts or shape.ts may not import a Node built-in" },
    messages: {
      node: "{{file}} imports {{spec}}. A block does no I/O of its own, and the window loads its shape.ts, so neither imports a Node built-in: the block reaches the OS through the services its run gets, and pure helpers go in packages/core.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    if (!declaresABlock(file)) return {}
    return imports((node) => {
      const spec = specOf(node)
      if (spec === undefined || !isNodeBuiltin(spec)) return
      context.report({
        node: node.source,
        messageId: "node",
        data: { spec, file: path.basename(file) },
      })
    })
  },
}

interface Blocks {
  readonly folders: ReadonlyMap<string, string>
  readonly tagInText: RegExp | undefined
}

const blocksByRoot = new Map<string, Blocks>()

function blocksOf(root: string): Blocks {
  const known = blocksByRoot.get(root)
  if (known !== undefined) return known
  const folders = new Map<string, string>()
  const registry = path.join(root, REGISTRY)
  if (existsSync(registry)) {
    for (const line of readFileSync(registry, "utf8").split("\n")) {
      const [, , tag, folder] = REGISTRY_LINE.exec(line) ?? []
      if (tag !== undefined && folder !== undefined) folders.set(tag, folder)
    }
  }
  const tags = [...folders.keys()]
  const blocks: Blocks = {
    folders,
    tagInText: tags.length > 0 ? new RegExp(`<(${tags.join("|")})(?!\\w)`, "g") : undefined,
  }
  blocksByRoot.set(root, blocks)
  return blocks
}

const blockNameOutsideItsFolder = {
  meta: {
    type: "problem",
    docs: {
      description: "Only a block's folder and its registry lines may name the block",
    },
    messages: {
      named:
        "{{tag}} is the block in blocks/{{folder}}/. Only that folder and its lines in blocks/index.ts and blocks/views.ts may name it: elsewhere, ask the registry, or key on a class or capability.",
      notALine: "{{file}} holds {{holds}}, and nothing else.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { root, file } = fileOf(context)
    if (packageOf(file) === undefined) return {}
    const { folders, tagInText } = blocksOf(root)
    const inFolder = blockFolderOf(file)
    const lines = LINES.get(file)

    const allowed = (tag: string, node: Node): boolean => {
      const folder = folders.get(tag)
      if (folder === undefined) return false
      if (inFolder === folder) return true
      const line = context.sourceCode.lines[node.loc.start.line - 1] ?? ""
      return REGISTRY_FILES.has(file) && line.includes(`"./${folder}/`)
    }
    const report = (tag: string, node: Node) => {
      const folder = folders.get(tag)
      if (folder !== undefined && !allowed(tag, node))
        context.report({ node, messageId: "named", data: { tag, folder } })
    }
    const name = (node: Node | undefined) => {
      if (node?.type === "Identifier" || node?.type === "JSXIdentifier") {
        if (node.name !== undefined && folders.has(node.name)) report(node.name, node)
      }
    }
    const text = (value: unknown, node: Node) => {
      if (typeof value !== "string") return
      if (folders.has(value)) return report(value, node)
      if (tagInText === undefined) return
      for (const [, tag] of value.matchAll(tagInText)) if (tag !== undefined) report(tag, node)
    }

    return {
      Literal: (node: Node) => text(node.value, node),
      TemplateElement: (node: Node) => {
        const value = node.value as { readonly cooked?: string | null; readonly raw: string }
        text(value.cooked ?? value.raw, node)
      },
      Property: (node: Node) => node.computed === true || name(node.key),
      TSPropertySignature: (node: Node) => node.computed === true || name(node.key),
      JSXIdentifier: (node: Node) => name(node),
      ExportSpecifier: (node: Node) => name(node.exported),
      ...(lines === undefined
        ? {}
        : { Program: (node: Node) => registryLines(node, context, file, lines) }),
    }
  },
}

const PLUGIN_OWNER = "packages/platform-node/src/layers/NodePluginProcess.ts"
const TRANSPORT = "packages/core/src/plugin/transport.ts"
const PLUGIN_KIND = /^export const PluginKind = Schema\.Literals\(\[([^\]]*)\]\)$/m

const pluginBinaryByRoot = new Map<string, RegExp>()

function pluginBinaryOf(root: string): RegExp {
  const known = pluginBinaryByRoot.get(root)
  if (known !== undefined) return known
  const transport = path.join(root, TRANSPORT)
  let kinds: string[] = []
  if (existsSync(transport)) {
    const [, literals] = PLUGIN_KIND.exec(readFileSync(transport, "utf8")) ?? []
    if (literals === undefined) {
      throw new Error(
        `${TRANSPORT} declares no \`export const PluginKind = Schema.Literals([...])\`: plugin-binary-outside-owner reads the kinds from it`,
      )
    }
    kinds = [...literals.matchAll(/"([\w-]+)"/g)].flatMap(([, kind]) =>
      kind === undefined ? [] : [kind],
    )
  }
  const binary = new RegExp(
    kinds.length > 0 ? `runbooks-(?:${kinds.join("|")})-|runbooks-$` : "runbooks-$",
  )
  pluginBinaryByRoot.set(root, binary)
  return binary
}

const pluginBinaryOutsideOwner = {
  meta: {
    type: "problem",
    docs: { description: "Only the transport owner may name a plugin binary" },
    messages: {
      named:
        "{{name}} names a plugin binary, `runbooks-<kind>-<name>`. Only {{owner}} starts a plugin: open one through PluginProcess, by its registry name.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { root, file } = fileOf(context)
    if (packageOf(file) === undefined || file === PLUGIN_OWNER) return {}
    const binary = pluginBinaryOf(root)
    const text = (value: unknown, node: Node) => {
      if (typeof value !== "string") return
      const [name] = binary.exec(value) ?? []
      if (name !== undefined) {
        context.report({ node, messageId: "named", data: { name, owner: PLUGIN_OWNER } })
      }
    }
    return {
      Literal: (node: Node) => text(node.value, node),
      TemplateElement: (node: Node) => {
        const value = node.value as { readonly cooked?: string | null; readonly raw: string }
        text(value.cooked ?? value.raw, node)
      },
    }
  },
}

const GIT_OWNER = "packages/core/src/domain/git/gitCliClient.ts"
const GIT_COMMAND = /(?:^|[\\/])git(?:\.exe)?$/i

const ENV_COMMAND = /(?:^|[\\/])env$/
const ENV_WORD = /^(?:-|[A-Za-z_]\w*=)/

const quasiText = (quasi: Node | undefined): string | undefined => {
  const value = quasi?.value as
    | { readonly cooked?: string | null; readonly raw: string }
    | undefined
  return value === undefined ? undefined : (value.cooked ?? value.raw)
}

function plainText(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : undefined
  if (node.type === "TemplateLiteral" && node.expressions?.length === 0)
    return quasiText(node.quasis?.[0])
  return undefined
}

function commandOf(words: ReadonlyArray<string | undefined>): string | undefined {
  const [first, ...rest] = words
  if (first === undefined || !ENV_COMMAND.test(first)) return first
  return rest.find((word) => word === undefined || !ENV_WORD.test(word))
}

function commandOfCall(args: ReadonlyArray<Node>): string | undefined {
  const [first, second] = args
  const words = (array: Node | undefined) =>
    array?.type === "ArrayExpression"
      ? (array.elements ?? []).map((element) => plainText(element ?? undefined))
      : []
  return commandOf(
    first?.type === "ArrayExpression" ? words(first) : [plainText(first), ...words(second)],
  )
}

function commandOfLine(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined
  const template = node.type === "TemplateLiteral"
  const text = template ? quasiText(node.quasis?.[0]) : plainText(node)
  if (text === undefined) return undefined
  const words = text.trim() === "" ? [] : text.trim().split(/\s+/)
  const open = template && (node.expressions?.length ?? 0) > 0 && !/\s$/.test(text)
  return commandOf(open ? [...words.slice(0, -1), undefined] : words)
}

const calleeName = (node: Node | undefined): string | undefined =>
  node?.type === "Identifier"
    ? node.name
    : node?.type === "MemberExpression" && node.computed !== true
      ? node.property?.name
      : undefined

const SHELL_LINE_CALLS: ReadonlySet<string> = new Set(["exec", "execSync"])

const isBunShell = (tag: Node | undefined): boolean =>
  (tag?.type === "Identifier" && tag.name === "$") ||
  (tag?.type === "MemberExpression" &&
    tag.object?.type === "Identifier" &&
    tag.object.name === "Bun" &&
    calleeName(tag) === "$")

const COLLECTION_METHODS: ReadonlySet<string> = new Set(["get", "has", "set", "add", "delete"])

const startedCommands = (report: (node: Node, command: string | undefined) => void) => ({
  CallExpression: (node: Node) => {
    const name = calleeName(node.callee) ?? ""
    if (node.callee?.type === "MemberExpression" && COLLECTION_METHODS.has(name)) return
    const args = node.arguments ?? []
    const line = SHELL_LINE_CALLS.has(name) ? commandOfLine(args[0]) : undefined
    report(node, line ?? commandOfCall(args))
  },
  TaggedTemplateExpression: (node: Node) => {
    if (isBunShell(node.tag)) report(node, commandOfLine(node.quasi))
  },
})

const gitOutsideOwner = {
  meta: {
    type: "problem",
    docs: { description: "Only GitClient's implementation may start git" },
    messages: {
      started:
        "This call starts git, `{{command}}`. Only {{owner}} starts git: ask GitClient, by one of its methods, or by `start` with an environment it built, after `checkOwnRepository` for one in a repository.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    if (packageOf(file) === undefined || isTest(file) || file === GIT_OWNER) return {}
    const report = (node: Node, command: string | undefined) => {
      if (command !== undefined && GIT_COMMAND.test(command))
        context.report({ node, messageId: "started", data: { command, owner: GIT_OWNER } })
    }
    return startedCommands(report)
  },
}

const FORGE_CLI_OWNER = "packages/core/src/domain/vcs/forgeCli.ts"

const FORGE_COMMAND = /(?:^|[\\/])(?:gh|glab)(?:\.exe)?$/i

const forgeCliOutsideOwner = {
  meta: {
    type: "problem",
    docs: { description: "Only forgeCli.ts starts gh and glab" },
    messages: {
      started:
        "This call starts `{{command}}`. Only {{owner}} starts gh and glab, each without the token variables that would stand in for its own sign-in: call runGh or runGlab.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    if (production(context) === undefined || fileOf(context).file === FORGE_CLI_OWNER) return {}
    const report = (node: Node, command: string | undefined) => {
      if (command !== undefined && FORGE_COMMAND.test(command))
        context.report({ node, messageId: "started", data: { command, owner: FORGE_CLI_OWNER } })
    }
    return startedCommands(report)
  },
}

const NO_IO: ReadonlySet<PackageName> = new Set(["blocks-core", "core", "blocks"])

const isTest = (file: string): boolean => /\.test\.tsx?$/.test(file)
const TEST_SUPPORT = /^packages\/[\w-]+\/src\/(?:test-utils|integration)\//
const isTestSupport = (file: string): boolean =>
  TEST_SUPPORT.test(file) && !CHECKED_TEST_SUPPORT.has(file)

const MORE_TEST_SUPPORT = /\/testdata\/|^packages\/app-renderer\/src\/(?:fakeMain|testDom)\.ts$/

/** The file's package, and undefined for a test and for test support that no rule checks. */
export const productionOf = (file: string): PackageName | undefined =>
  isTest(file) || isTestSupport(file) || MORE_TEST_SUPPORT.test(file) ? undefined : packageOf(file)

const production = (context: Context): PackageName | undefined => productionOf(fileOf(context).file)

const TEST_MODULE = /(^|\/)[^/]+\.(test|spec)(\.[cm]?[jt]sx?)?$/

const CELEBRATE = "@runbooks/ui/celebrate"
const CELEBRATE_OWNER = "packages/app-renderer/src/live.ts"
const CONFETTI = /^canvas-confetti($|\/)/

const celebrateOutsideOwner = {
  meta: {
    type: "problem",
    docs: { description: "Only the window's event reader starts the confetti" },
    messages: {
      confetti:
        "Only packages/ui imports {{spec}}. Start the confetti with `celebrate` from @runbooks/ui/celebrate, which only {{owner}} imports.",
      celebrate:
        "Only {{owner}} imports {{spec}}. It reads the session's events, so the confetti bursts once for the engine's SessionFinished. A view, or another file of the window, draws from what live.ts publishes.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    const pkg = packageOf(file)
    if (pkg === "ui") return {}
    const celebrates = pkg === undefined || file === CELEBRATE_OWNER || isTest(file)
    return imports((node) => {
      const spec = specOf(node)
      if (spec === undefined) return
      const messageId = CONFETTI.test(spec)
        ? "confetti"
        : spec === CELEBRATE && !celebrates
          ? "celebrate"
          : undefined
      if (messageId === undefined) return
      context.report({ node: node.source, messageId, data: { owner: CELEBRATE_OWNER, spec } })
    })
  },
}

const noComputedImport = {
  meta: {
    type: "problem",
    docs: { description: "An import() names its module with a plain string" },
    messages: {
      template:
        'import() names its module with a template literal, which no import rule reads. Write it as a plain string: import("./x.ts").',
      computed:
        '{{dir}} does no I/O, so it loads no module chosen at run time: name the module with a plain string, import("./x.ts"), which the import rules read.',
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const pkg = packageOf(fileOf(context).file)
    if (pkg === undefined) return {}
    return {
      ImportExpression: (node: Node) => {
        const source = node.source
        if (source?.type === "Literal" && typeof source.value === "string") return
        if (source?.type === "TemplateLiteral") {
          context.report({ node: source, messageId: "template" })
        } else if (NO_IO.has(pkg)) {
          context.report({ node: source, messageId: "computed", data: { dir: PACKAGES[pkg].dir } })
        }
      },
    }
  },
}

const noImportMetaInCoreOrBlocks = {
  meta: {
    type: "problem",
    docs: { description: "The core's and the blocks' code reads nothing from import.meta" },
    messages: {
      meta: "{{dir}} does no I/O, so it reads nothing from import.meta: under Bun, import.meta.require loads a module no import names, and import.meta.env is process.env. Import the module by name, and reach the OS and the environment through a service.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    const pkg = packageOf(file)
    if (pkg === undefined || !NO_IO.has(pkg) || isTest(file)) return {}
    return {
      MetaProperty: (node: Node) => {
        if (node.meta?.name !== "import") return
        context.report({ node, messageId: "meta", data: { dir: PACKAGES[pkg].dir } })
      },
    }
  },
}

const TEST_CODE =
  /(?:^|\/)(?:test-utils|integration|fixtures|testdata)\/|^bun:test$|^@playwright\/|^playwright(?:\/|$)|^@testing-library\//

const noTestImportOutsideTests = {
  meta: {
    type: "problem",
    docs: {
      description: "Only a test and its support import test code, and only a test a test file",
    },
    messages: {
      test: "{{spec}} is test code, which a program never loads. Move what both need into a file that is not a test's.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    if (packageOf(file) === undefined || isTest(file)) return {}
    const isProgram = production(context) !== undefined
    return imports((node: Node) => {
      const spec = specOf(node)
      if (spec !== undefined && (TEST_MODULE.test(spec) || (isProgram && TEST_CODE.test(spec))))
        context.report({ node, messageId: "test", data: { spec } })
    })
  },
}

const EFFECT = /^effect(\/|$)/

const blocksCoreImportsOnlyEffect = {
  meta: {
    type: "problem",
    docs: { description: "blocks/core imports only effect and its own files" },
    messages: {
      other:
        "blocks/core imports {{spec}}. The block contract imports only effect, so every block and every client can load it: write what it needs with effect, or keep it out of the contract.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    if (packageOf(file) !== "blocks-core") return {}
    const test = file.endsWith(".test.ts")
    return imports((node) => {
      const spec = specOf(node)
      if (spec === undefined || EFFECT.test(spec) || spec.startsWith("./")) return
      if (spec.startsWith("../") || (test && spec === "bun:test")) return
      context.report({ node: node.source, messageId: "other", data: { spec } })
    })
  },
}

const nameOf = (node: Node | undefined): string | undefined =>
  node?.type === "Identifier"
    ? node.name
    : node?.type === "Literal" && typeof node.value === "string"
      ? node.value
      : undefined

const THROWS = /Sync$|^getOrThrow(With)?$|^asserts$/

const DIES = /^(die|orDie)$/

export const THROWING_CALLS: ReadonlySet<string> = new Set([
  "BigInt",
  "RegExp",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
])
export const THROWING_NEWS: ReadonlySet<string> = new Set(["RegExp", "URL"])

const noThrowInBlocks = {
  meta: {
    type: "problem",
    docs: { description: "Block code throws nothing: the parser and the engine call it" },
    messages: {
      throw:
        "Block code throws nothing, because the parser and the engine call it and a throw would end them: fail an Effect, or return a Result.",
      call: "{{name}} throws on a bad value. Block code throws nothing, because the parser and the engine call it and a throw would end them: decode in the block's props schema, or use the Effect or Result form.",
      die: "{{name}} ends the Effect with a defect, which no caller takes as the block's failure: fail the Effect with the block's error.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    const pkg = packageOf(file)
    if ((pkg !== "blocks" && pkg !== "blocks-core") || !file.endsWith(".ts")) return {}
    if (file.endsWith(".test.ts")) return {}
    const report = (node: Node | undefined, name: string | undefined) => {
      if (node === undefined || name === undefined) return
      if (THROWS.test(name)) context.report({ node, messageId: "call", data: { name } })
      else if (DIES.test(name)) context.report({ node, messageId: "die", data: { name } })
    }
    const global = (node: Node, names: ReadonlySet<string>) => {
      const name = node.callee?.type === "Identifier" ? node.callee.name : undefined
      if (name !== undefined && names.has(name))
        context.report({ node, messageId: "call", data: { name } })
    }
    const jsonParse = (pattern: Node | undefined, from: Node | null | undefined) => {
      if (pattern?.type !== "ObjectPattern" || from?.type !== "Identifier" || from.name !== "JSON")
        return
      for (const property of pattern.properties ?? [])
        if (nameOf(property.key) === "parse")
          context.report({ node: property, messageId: "call", data: { name: "JSON.parse" } })
    }
    return {
      ThrowStatement: (node: Node) => context.report({ node, messageId: "throw" }),
      CallExpression: (node: Node) => global(node, THROWING_CALLS),
      NewExpression: (node: Node) => global(node, THROWING_NEWS),
      MemberExpression: (node: Node) => {
        if (
          node.object?.type === "Identifier" &&
          node.object.name === "JSON" &&
          nameOf(node.property) === "parse"
        )
          context.report({ node, messageId: "call", data: { name: "JSON.parse" } })
        report(node.property, node.computed === true ? undefined : node.property?.name)
      },
      ImportSpecifier: (node: Node) => report(node.imported, nameOf(node.imported)),
      VariableDeclarator: (node: Node) => jsonParse(node.id, node.init),
      AssignmentExpression: (node: Node) => jsonParse(node.left, node.right),
      ObjectPattern: (node: Node) => {
        for (const property of node.properties ?? [])
          if (property.computed !== true) report(property.key, nameOf(property.key))
      },
    }
  },
}

const BUG_OWNER = "packages/core/src/errors/bug.ts"
const DEFECTS: ReadonlySet<string> = new Set([
  "die",
  "dieMessage",
  "dieSync",
  "makeDieReason",
  "orDie",
  "orDieWith",
])
const PROMISE = "promise"
const keyName = (key: Node | undefined, computed: boolean | undefined): string | undefined =>
  computed === true ? plainText(key) : nameOf(key)
const SAYS_BUG: ReadonlySet<PackageName> = new Set(["core", "platform-node"])

interface ModuleNames {
  readonly modules: Set<string>
  readonly packages: Set<string>
}

/** The names a file gives these modules of effect, and those it gives effect itself. */
function moduleNames(program: Node, wanted: ReadonlyArray<string>): ModuleNames {
  const modules = new Set(wanted)
  const packages = new Set<string>()
  for (const statement of program.body ?? []) {
    if (statement.type !== "ImportDeclaration") continue
    const from = statement.source?.value
    for (const specifier of statement.specifiers ?? []) {
      const local = specifier.local?.name
      if (local === undefined) continue
      if (wanted.some((name) => from === `effect/${name}`) && specifier.type !== "ImportSpecifier")
        modules.add(local)
      if (from !== "effect") continue
      if (specifier.type === "ImportNamespaceSpecifier") packages.add(local)
      else if (wanted.includes(nameOf(specifier.imported) ?? "")) modules.add(local)
    }
  }
  return { modules, packages }
}

const isModule = (
  names: ModuleNames,
  wanted: ReadonlyArray<string>,
  node: Node | null | undefined,
): boolean =>
  node?.type === "Identifier"
    ? names.modules.has(node.name ?? "")
    : node?.type === "MemberExpression" &&
      node.object?.type === "Identifier" &&
      names.packages.has(node.object.name ?? "") &&
      wanted.includes(keyName(node.property, node.computed) ?? "")

const EFFECT_ALONE = ["Effect"]

const dieOutsideBugInRunbooks = {
  meta: {
    type: "problem",
    docs: { description: "The core and the layers die only through bugInRunbooks" },
    messages: {
      die: "{{name}} ends the Effect with a defect, which a person reads as an unexpected error. In the core and the layers a defect is a bug in Runbooks: die through bugInRunbooks ({{owner}}), whose message says so. A failure a runbook, a person or the OS can cause goes in the Effect's error channel instead.",
      promise:
        "Effect.promise ends the Effect with a defect when its promise rejects, carrying the rejection alone, which a person reads as an unexpected error. A promise that can reject for a reason the OS, a person or a runbook causes goes through Effect.tryPromise, with an error of its own in the error channel. One that Runbooks settles without rejecting goes through neverRejects ({{owner}}), whose message says a rejection is a bug in Runbooks.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    const pkg = packageOf(file)
    if (pkg === undefined || !SAYS_BUG.has(pkg) || !/\.tsx?$/.test(file)) return {}
    if (isTest(file) || isTestSupport(file) || file === BUG_OWNER) return {}
    const report = (node: Node | undefined, name: string | undefined) => {
      if (node !== undefined && name !== undefined && DEFECTS.has(name))
        context.report({ node, messageId: "die", data: { name, owner: BUG_OWNER } })
    }
    const promise = (node: Node | undefined) => {
      if (node !== undefined)
        context.report({ node, messageId: "promise", data: { owner: BUG_OWNER } })
    }
    let names: ModuleNames = { modules: new Set(EFFECT_ALONE), packages: new Set() }
    const isEffect = (node: Node | null | undefined): boolean => isModule(names, EFFECT_ALONE, node)
    return {
      Program: (node: Node) => {
        names = moduleNames(node, EFFECT_ALONE)
      },
      MemberExpression: (node: Node) => {
        report(node.property, keyName(node.property, node.computed))
        if (isEffect(node.object) && keyName(node.property, node.computed) === PROMISE)
          promise(node.property)
      },
      ImportSpecifier: (node: Node) => report(node.imported, nameOf(node.imported)),
      ImportDeclaration: (node: Node) => {
        if (node.source?.value !== "effect" && node.source?.value !== "effect/Effect") return
        for (const specifier of node.specifiers ?? [])
          if (specifier.type === "ImportSpecifier" && nameOf(specifier.imported) === PROMISE)
            promise(specifier.imported)
      },
      ObjectPattern: (node: Node) => {
        for (const property of node.properties ?? [])
          report(property.key, keyName(property.key, property.computed))
      },
      VariableDeclarator: (node: Node) => {
        if (node.id?.type === "Identifier" && node.id.name !== undefined && isEffect(node.init))
          names.modules.add(node.id.name)
        if (node.id?.type !== "ObjectPattern" || !isEffect(node.init)) return
        for (const property of node.id.properties ?? [])
          if (keyName(property.key, property.computed) === PROMISE) promise(property.key)
      },
    }
  },
}

const TEST_DECLARERS: ReadonlySet<string> = new Set(["test", "it", "describe"])
const FOCUSED_DECLARERS: ReadonlySet<string> = new Set(["fit", "fdescribe"])

const focusedDeclarer = (callee: Node | undefined): string | undefined => {
  const root =
    callee?.type === "MemberExpression" && keyName(callee.property, callee.computed) === "each"
      ? callee.object
      : callee
  return root?.type === "Identifier" && FOCUSED_DECLARERS.has(root.name ?? "")
    ? root.name
    : undefined
}

const declaresTests = (node: Node | undefined): boolean =>
  node?.type === "Identifier"
    ? TEST_DECLARERS.has(node.name ?? "")
    : node?.type === "MemberExpression"
      ? declaresTests(node.object)
      : node?.type === "CallExpression" && declaresTests(node.callee)

/** Oxlint's own rule reads only the names a test framework's module exports, so it doesn't take bun:test's `it` for a test. */
const noFocusedTests = {
  meta: {
    type: "problem",
    docs: { description: "No test or describe is focused, with only, fit or fdescribe" },
    messages: {
      only: "A test focused with `only` runs alone, and the rest of the run is reported as not run, in a green run. Remove `only`: to run one test while working, name it with `--grep`, `-t` or the test file.",
      focused:
        "{{name}} focuses a test, which runs alone, and the rest of the run is reported as not run, in a green run. Write it as {{plain}}: to run one test while working, name it with `--grep`, `-t` or the test file.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    return {
      MemberExpression: (node: Node) => {
        if (keyName(node.property, node.computed) === "only" && declaresTests(node.object))
          context.report({ node, messageId: "only" })
      },
      CallExpression: (node: Node) => {
        const name = focusedDeclarer(node.callee)
        if (name !== undefined)
          context.report({ node, messageId: "focused", data: { name, plain: name.slice(1) } })
      },
    }
  },
}

const CLIPBOARD_OWNER = "packages/ui/src/clipboard.ts"
const clipboardScope = (file: string): boolean =>
  file !== CLIPBOARD_OWNER &&
  (file.startsWith("blocks/") ||
    file.startsWith("packages/ui/") ||
    (file.startsWith("packages/app-renderer/") && !isTest(file)))
const READS_BY_NAME: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["Reflect", new Set(["get", "getOwnPropertyDescriptor"])],
  ["Object", new Set(["getOwnPropertyDescriptor"])],
])
const CLIPBOARD_COMMANDS: ReadonlySet<string> = new Set(["copy", "cut", "paste"])

const clipboardOutsideOwner = {
  meta: {
    type: "problem",
    docs: { description: "The clipboard is reached only through @runbooks/ui/clipboard" },
    messages: {
      read: "{{call}} reads the clipboard by its name. Copy through @runbooks/ui/clipboard: useCopyToClipboard for a button, copyToClipboard where none shows. It owns the clipboard write and the timer that ends a copy's feedback, and gives the reason a copy failed.",
      command:
        'execCommand("{{command}}") reaches the clipboard. Copy through @runbooks/ui/clipboard: useCopyToClipboard for a button, copyToClipboard where none shows. It owns the clipboard write and the timer that ends a copy\'s feedback, and gives the reason a copy failed.',
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    if (!clipboardScope(file) || !/\.tsx?$/.test(file)) return {}
    return {
      CallExpression: (node: Node) => {
        const callee = node.callee
        if (callee?.type !== "MemberExpression") return
        const command = plainText(node.arguments?.[0])?.toLowerCase() ?? ""
        if (
          keyName(callee.property, callee.computed) === "execCommand" &&
          CLIPBOARD_COMMANDS.has(command)
        )
          return context.report({ node, messageId: "command", data: { command } })
        if (callee.object?.type !== "Identifier") return
        const receiver = callee.object.name ?? ""
        const method = keyName(callee.property, callee.computed)
        if (method === undefined || !READS_BY_NAME.get(receiver)?.has(method)) return
        if (plainText(node.arguments?.[1]) === "clipboard")
          context.report({ node, messageId: "read", data: { call: `${receiver}.${method}` } })
      },
    }
  },
}

const INVISIBLE_OWNERS: ReadonlySet<string> = new Set([
  "packages/core/src/document/invisible.ts",
  "packages/core/src/credential/rustDebug.ts",
  "packages/core/src/domain/git/git-folder.ts",
])
const INVISIBLE_PROPERTY =
  /\\[pP]\{(?:(?:General_Category|gc)=)?(?:Cf|Format|Default_Ignorable_Code_Point|DI|Bidi_Control|Bidi_C|Join_Control|Join_C|Variation_Selector|VS)\}/
const FORMAT_OR_IGNORABLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u
const formatOrIgnorable = (point: number): boolean =>
  point <= 0x10ffff && FORMAT_OR_IGNORABLE.test(String.fromCodePoint(point))
const BIDI_OR_ZERO_WIDTH: ReadonlyArray<readonly [number, number]> = [
  [0x061c, 0x061c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0xfeff, 0xfeff],
]
const REGEX_ATOM =
  /\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})|\\[pPk]\{[^}]*\}|\\[^]|[^]/gu

interface RegexAtom {
  readonly text: string
  readonly point: number | undefined
  readonly inClass: boolean
}

function pointsInvisible(pattern: string): boolean {
  const atoms: RegexAtom[] = []
  let inClass = false
  for (const [text, braced, four, two] of pattern.matchAll(REGEX_ATOM)) {
    const hex = braced ?? four ?? two
    const point =
      hex !== undefined
        ? Number.parseInt(hex, 16)
        : text.startsWith("\\")
          ? undefined
          : text.codePointAt(0)
    atoms.push({ text, point, inClass })
    if (text === "[") inClass = true
    else if (text === "]") inClass = false
  }
  return atoms.some(({ point, inClass: ranged }, i) => {
    if (point === undefined) return false
    const end = ranged && atoms[i + 1]?.text === "-" ? atoms[i + 2]?.point : undefined
    const last = end ?? point
    return (
      formatOrIgnorable(point) ||
      formatOrIgnorable(last) ||
      BIDI_OR_ZERO_WIDTH.some(([from, to]) => point <= to && last >= from)
    )
  })
}

const isRegExp = (callee: Node | undefined): boolean =>
  callee?.type === "Identifier" && callee.name === "RegExp"

const isStringRaw = (tag: Node | undefined): boolean =>
  tag?.type === "MemberExpression" &&
  tag.object?.type === "Identifier" &&
  tag.object.name === "String" &&
  keyName(tag.property, tag.computed) === "raw"

function regexTexts(node: Node | undefined): ReadonlyArray<string> {
  if (node?.type === "TemplateLiteral")
    return (node.quasis ?? []).flatMap((q) => quasiText(q) ?? [])
  if (node?.type === "TaggedTemplateExpression" && isStringRaw(node.tag))
    return (node.quasi?.quasis ?? []).map((q) => (q.value as { readonly raw: string }).raw)
  const text = plainText(node)
  return text === undefined ? [] : [text]
}

const invisibleClassOutsideOwner = {
  meta: {
    type: "problem",
    docs: {
      description: "Only invisible.ts writes a regex of format, bidi or zero-width characters",
    },
    messages: {
      named:
        "This regex names format, default-ignorable, bidi or zero-width characters. invisible.ts holds the class of characters a reader doesn't see, INVISIBLE_CLASS and INVISIBLE_CHARACTER: mark, strip or test text with them, so every reader of a runbook agrees on what is invisible. Only rustDebug.ts, which follows Rust's escape_debug, and git-folder.ts, which follows HFS+'s ignored characters, keep a set of their own.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    if (packageOf(file) === undefined || isTest(file) || isTestSupport(file)) return {}
    if (INVISIBLE_OWNERS.has(file)) return {}
    const report = (node: Node) => context.report({ node, messageId: "named" })
    const constructed = (node: Node) => {
      if (isRegExp(node.callee) && regexTexts(node.arguments?.[0]).some(pointsInvisible))
        report(node)
    }
    return {
      Literal: (node: Node) => {
        const { regex } = node as { readonly regex?: { readonly pattern: string } }
        const text = regex?.pattern ?? (typeof node.value === "string" ? node.value : "")
        if (INVISIBLE_PROPERTY.test(text) || (regex !== undefined && pointsInvisible(text)))
          report(node)
      },
      TemplateElement: (node: Node) => {
        const value = node.value as { readonly cooked?: string | null; readonly raw: string }
        if (INVISIBLE_PROPERTY.test(value.raw) || INVISIBLE_PROPERTY.test(value.cooked ?? ""))
          report(node)
      },
      TaggedTemplateExpression: (node: Node) => {
        if (isStringRaw(node.tag) && regexTexts(node).some(pointsInvisible)) report(node)
      },
      NewExpression: constructed,
      CallExpression: constructed,
    }
  },
}

const EFFECT_CALLBACKS: ReadonlySet<string> = new Set(["sync", "suspend"])
const RUNS_CALLBACKS = ["Effect", "Stream", "Layer"]

const noThrowInEffect = {
  meta: {
    type: "problem",
    docs: {
      description: "Code an Effect runs in the core or the layers throws only bugInRunbooksError",
    },
    messages: {
      thrown:
        "A throw here ends the Effect with a defect, which a person reads as an unexpected error. Fail the Effect with a typed error, or, for a state the code rules out, throw bugInRunbooksError ({{owner}}).",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    const pkg = production(context)
    if (pkg === undefined || !SAYS_BUG.has(pkg) || file === BUG_OWNER) return {}
    let names: ModuleNames = { modules: new Set(RUNS_CALLBACKS), packages: new Set() }
    const runsInAnEffect = (fn: Node & { parent?: Node; generator?: boolean }): boolean => {
      if (fn.generator === true) return true
      const call = fn.parent
      return (
        call?.type === "CallExpression" &&
        call.callee?.type === "MemberExpression" &&
        isModule(names, RUNS_CALLBACKS, call.callee.object) &&
        EFFECT_CALLBACKS.has(calleeName(call.callee) ?? "")
      )
    }
    return {
      Program: (node: Node) => {
        names = moduleNames(node, RUNS_CALLBACKS)
      },
      ThrowStatement: (node: Node & { parent?: Node; argument?: Node }) => {
        const thrown = node.argument
        if (thrown?.type === "CallExpression" && calleeName(thrown.callee) === "bugInRunbooksError")
          return
        let up: (Node & { parent?: Node }) | undefined = node.parent
        while (up !== undefined && !/Function/.test(up.type)) up = up.parent
        if (up !== undefined && runsInAnEffect(up))
          context.report({ node, messageId: "thrown", data: { owner: BUG_OWNER } })
      },
    }
  },
}

const LISTED_FOR_A_PERSON = "packages/core/src/domain/plan/summary.ts"

const noLocaleOrderInCore = {
  meta: {
    type: "problem",
    docs: { description: "The core orders text by code unit, the same on every machine" },
    messages: {
      locale:
        "{{name}} orders text by the machine's language, so two machines can order one list two ways. Sort with Order.String (effect), which orders by code unit.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const pkg = production(context)
    if ((pkg !== "core" && pkg !== "blocks-core") || fileOf(context).file === LISTED_FOR_A_PERSON)
      return {}
    return {
      MemberExpression: (node: Node) => {
        const name = keyName(node.property, node.computed)
        if (name === "localeCompare" || (name === "Collator" && node.object?.name === "Intl"))
          context.report({ node: node.property, messageId: "locale", data: { name } })
      },
    }
  },
}

const HELD = "packages/core/src/engine/held.ts"

const REVEALS: ReadonlySet<string> = new Set(
  ["credentials", "form", "linked", "session"].map((name) => `packages/core/src/engine/${name}.ts`),
)

const heldValueRevealedOutsideEngineValues = {
  meta: {
    type: "problem",
    docs: { description: "Only the engine's own values reveal a held value" },
    messages: {
      revealed:
        "reveal gives a sensitive value as it is. Only the engine's {{files}} take it: ask visible or shownValue ({{owner}}) for what a view, an event or a block gets.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { root, file } = fileOf(context)
    if (production(context) === undefined || REVEALS.has(file)) return {}
    return imports((node: Node) => {
      const spec = specOf(node)
      if (
        spec === undefined ||
        !spec.startsWith(".") ||
        target(root, context.filename, spec) !== HELD
      )
        return
      const all = node.type === "ExportAllDeclaration" || node.type === "ImportExpression"
      const taken = (node.specifiers ?? []).some(
        (each) =>
          each.type === "ImportNamespaceSpecifier" ||
          nameOf(each.imported ?? each.local) === "reveal",
      )
      if (all || taken)
        context.report({
          node,
          messageId: "revealed",
          data: { files: "credentials.ts, form.ts, linked.ts and session.ts", owner: HELD },
        })
    })
  },
}

const ACTION_OWNER = "packages/core/src/document/valueTemplate.ts"

const READS_TEXT: ReadonlySet<string> = new Set([
  "includes",
  "indexOf",
  "lastIndexOf",
  "startsWith",
  "endsWith",
  "split",
  "search",
  "match",
  "matchAll",
  "replace",
  "replaceAll",
])

const BRACES = /\{\{|\}\}/

const templateActionOutsideOwner = {
  meta: {
    type: "problem",
    docs: { description: "Only valueTemplate.ts finds the {{ }} actions in a text" },
    messages: {
      read: "This looks for a template's braces in a text by hand. Only {{owner}} does: ask holdsAction, holdsBraces, actionSpans, escapedActions or outputNamed.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const pkg = production(context)
    if (pkg === undefined || pkg === "app-main" || fileOf(context).file === ACTION_OWNER) return {}
    const report = (node: Node) =>
      context.report({ node, messageId: "read", data: { owner: ACTION_OWNER } })
    const holds = (pattern: string) => BRACES.test(pattern.replaceAll("\\", ""))
    const constructed = (node: Node) => {
      if (isRegExp(node.callee) && regexTexts(node.arguments?.[0]).some(holds)) report(node)
    }
    return {
      Literal: (node: Node) => {
        const { regex } = node as { readonly regex?: { readonly pattern: string } }
        if (regex !== undefined && holds(regex.pattern)) report(node)
      },
      NewExpression: constructed,
      CallExpression: (node: Node) => {
        constructed(node)
        const callee = node.callee
        if (callee?.type !== "MemberExpression") return
        if (!READS_TEXT.has(keyName(callee.property, callee.computed) ?? "")) return
        if (regexTexts(node.arguments?.[0]).some((text) => BRACES.test(text))) report(node)
      },
    }
  },
}

const FOLDER_OWNER = "packages/core/src/services/FileSystem.ts"
const LIST_OWNER = "packages/cli/src/atOnce.ts"
const FOLDER_MAKERS: ReadonlySet<string> = new Set([
  FOLDER_OWNER,
  LIST_OWNER,
  "packages/app-main/src/system/cliInstall.ts",
  "packages/cli/src/mcp.ts",
  "packages/platform-node/src/layers/NodeFileSystem.ts",
  "packages/platform-node/src/layers/NodePluginProcess.ts",
])
const LAYERS = "packages/platform-node/src/layers/"
const PLAIN_FILES = "NodeFileSystemLive"
const PLAIN_GIT = "GitCliClientLive"
const PLAIN_GIT_OWNER = "packages/platform-node/src/layers/GitCliClient.ts"

const temporaryFolderOutsideOwner = {
  meta: {
    type: "problem",
    docs: { description: "A temporary folder is made where its removal is certain" },
    messages: {
      made: "{{name}} makes a temporary folder that nothing is sure to remove. Make it with temporaryFolder ({{owner}}), which removes it when its scope closes.",
      unlisted:
        "{{name}} makes temporary folders that {{list}} doesn't list, so a second Ctrl-C leaves them. In the command take the file system from recordingNodeFiles, and in a layer it runs take FileSystem as a service.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { file } = fileOf(context)
    const pkg = production(context)
    if (pkg === undefined) return {}
    const made = (node: Node | undefined, name: string | undefined) => {
      if (node !== undefined && name?.startsWith("mkdtemp") === true && !FOLDER_MAKERS.has(file))
        context.report({ node, messageId: "made", data: { name, owner: FOLDER_OWNER } })
    }
    const unlisted = (node: Node | undefined, name: string | undefined) => {
      const plain =
        (name === PLAIN_FILES && file !== PLAIN_GIT_OWNER) || (name === PLAIN_GIT && pkg === "cli")
      if (node === undefined || name === undefined || !plain) return
      if ((pkg === "cli" || file.startsWith(LAYERS)) && file !== LIST_OWNER)
        context.report({ node, messageId: "unlisted", data: { name, list: LIST_OWNER } })
    }
    return {
      ImportSpecifier: (node: Node) => {
        made(node.imported, nameOf(node.imported))
        unlisted(node.imported, nameOf(node.imported))
      },
      MemberExpression: (node: Node) => {
        const name = keyName(node.property, node.computed)
        made(node.property, name)
        unlisted(node.property, name)
      },
      Property: (node: Node) => made(node.key, keyName(node.key, node.computed)),
    }
  },
}

function registryLines(
  program: Node,
  context: Context,
  file: string,
  { line: form, holds }: LineForm,
): void {
  for (const node of program.body ?? []) {
    const line = context.sourceCode.lines[node.loc.start.line - 1] ?? ""
    const exports = node.type === "ExportNamedDeclaration" && !node.declaration
    const empty = exports && node.source === null && node.specifiers?.length === 0
    const one = exports && node.specifiers?.length === 1 && form.test(line)
    if (!empty && !one) context.report({ node, messageId: "notALine", data: { file, holds } })
  }
}

const SHELL_QUOTE_OWNER = "packages/core/src/domain/exec/blockEnv.ts"

const HAND_QUOTE = "'" + "\\" + "''"

const shellQuoteOutsideOwner = {
  meta: {
    type: "problem",
    docs: { description: "Only blockEnv.ts quotes a word for a shell" },
    messages: {
      quoted:
        "This quotes a shell word by hand. Only {{owner}} does: call shellQuote, or shellWord for a word that may need no quotes.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    if (production(context) === undefined || fileOf(context).file === SHELL_QUOTE_OWNER) return {}
    const text = (node: Node, value: unknown) => {
      if (typeof value === "string" && value.includes(HAND_QUOTE))
        context.report({ node, messageId: "quoted", data: { owner: SHELL_QUOTE_OWNER } })
    }
    return {
      Literal: (node: Node) => text(node, node.value),
      TemplateElement: (node: Node) => text(node, quasiText(node)),
    }
  },
}

const PACKAGE_EXPORT = /^@runbooks\/([a-z-]+)(?:\/(.+))?$/

const importOutsidePackageReads = {
  meta: {
    type: "problem",
    docs: { description: "A package imports only the exports scripts/packages.ts says it reads" },
    messages: {
      unread:
        '{{from}} lists no {{spec}} among what it reads. Import an export it reads already, or add "{{sub}}" under {{to}} in the reads of {{from}} in scripts/packages.ts, where a reviewer sees what the package now depends on.',
      forbidden:
        "{{from}} may import nothing from {{to}} by name: scripts/packages.ts lists what it reads of each package it may import.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const from = production(context)
    if (from === undefined) return {}
    const { reads } = PACKAGES[from]
    const check = (node: Node) => {
      const spec = specOf(node)
      const [, to = "", sub = "."] = PACKAGE_EXPORT.exec(spec ?? "") ?? []
      if (spec === undefined || !isPackage(to) || reads[to]?.includes(sub) === true) return
      context.report({
        node: node.source,
        messageId: reads[to] === undefined ? "forbidden" : "unread",
        data: { from, to, spec, sub },
      })
    }
    return { ...imports(check), TSImportType: check }
  },
}

const EQUALITY: ReadonlySet<string> = new Set(["===", "!==", "==", "!="])

const SANDBOXED_GUARD = "packages/core/src/document/embedMessages.ts"

const objectGuardOutsidePredicate = {
  meta: {
    type: "problem",
    docs: { description: "An object is told from other values by Effect's Predicate" },
    messages: {
      guard:
        'typeof is "object" for null and for an array too. Ask Predicate.isObject (an object that is no array), Predicate.isObjectOrArray, Predicate.hasProperty(value, "key") or a schema.',
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    if (production(context) === undefined || fileOf(context).file === SANDBOXED_GUARD) return {}
    const isTypeof = (node: Node | undefined) =>
      node?.type === "UnaryExpression" && node.operator === "typeof"
    return {
      BinaryExpression: (node: Node) => {
        if (!EQUALITY.has(node.operator ?? "")) return
        if (
          (isTypeof(node.left) && plainText(node.right) === "object") ||
          (isTypeof(node.right) && plainText(node.left) === "object")
        )
          context.report({ node, messageId: "guard" })
      },
    }
  },
}

const CLASSES: ReadonlySet<string> = new Set(["display", "form", "task", "credential"])

const readsAClass = (node: Node | undefined): boolean => {
  const read = node?.type === "ChainExpression" ? node.expression : node
  return read?.type === "MemberExpression"
    ? keyName(read.property, read.computed) === "class"
    : read?.type === "Identifier" && /(?:^class|Class)$/.test(read.name ?? "")
}

const asksForAClass = (node: Node | undefined): boolean => {
  if (node === undefined) return false
  switch (node.type) {
    case "CallExpression":
      return nameOf(node.callee) === "ifClass"
    case "UnaryExpression":
      return node.operator === "!" && asksForAClass(node.argument)
    case "BinaryExpression":
      return (
        EQUALITY.has(node.operator ?? "") && (asksForAClass(node.left) || asksForAClass(node.right))
      )
    case "LogicalExpression":
      return node.operator !== "??" && (asksForAClass(node.left) || asksForAClass(node.right))
    default:
      return false
  }
}

const givesNothing = (node: Node | undefined): boolean => {
  if (node === undefined) return false
  switch (node.type) {
    case "Identifier":
      return node.name === "undefined"
    case "Literal":
      return node.value === null || node.value === false
    case "ArrayExpression":
      return node.elements?.length === 0
    case "ObjectExpression":
      return node.properties?.length === 0
    default:
      return false
  }
}

const classChoiceNamesEveryClass = {
  meta: {
    type: "problem",
    docs: { description: "A choice by a block's class names every class" },
    messages: {
      one: "This compares a block's class with one class, so a fifth class takes the other side unseen. Read what only that class has through ifClass (@runbooks/blocks-core/contract, or @runbooks/core/protocol in the window). Where both sides do something, write a switch that names every class.",
      either:
        "This asks for one class and does something either way, so every class but one gets the same answer and a fifth class gets it unseen. Write a switch that names every class.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    if (production(context) === undefined) return {}
    const isClass = (node: Node | undefined) => CLASSES.has(plainText(node) ?? "")
    return {
      BinaryExpression: (node: Node) => {
        if (!EQUALITY.has(node.operator ?? "")) return
        if (
          (isClass(node.left) && readsAClass(node.right)) ||
          (isClass(node.right) && readsAClass(node.left))
        )
          context.report({ node, messageId: "one" })
      },
      ConditionalExpression: (node: Node) => {
        if (
          asksForAClass(node.test) &&
          !givesNothing(node.consequent) &&
          !givesNothing(node.alternate ?? undefined)
        )
          context.report({ node: node.test, messageId: "either" })
      },
      IfStatement: (node: Node) => {
        if (asksForAClass(node.test) && node.alternate)
          context.report({ node: node.test, messageId: "either" })
      },
    }
  },
}

export const GIT_PROVIDER_IDS: ReadonlySet<string> = new Set(["github", "gitlab"])

const gitProviderChoiceNamesEveryProvider = {
  meta: {
    type: "problem",
    docs: { description: "A choice by git provider names every provider" },
    messages: {
      compared:
        "This compares with one git provider's id, so another provider takes the other side unseen. Read what differs from its record (GIT_PROVIDER_FACTS, @runbooks/core/domain/git/providers) or from a Record<GitProvider, ...> of this module's own words. Where the providers do different things, write a switch that names every one.",
      partial:
        "This switch names a git provider and leaves out {{missing}}. Name every provider in a case of its own, so a new one fails the typecheck here.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    if (production(context) === undefined) return {}
    const isId = (node: Node | undefined) => GIT_PROVIDER_IDS.has(plainText(node) ?? "")
    return {
      BinaryExpression: (node: Node) => {
        if (EQUALITY.has(node.operator ?? "") && (isId(node.left) || isId(node.right)))
          context.report({ node, messageId: "compared" })
      },
      CallExpression: (node: Node) => {
        const callee = node.callee
        if (
          callee?.type === "MemberExpression" &&
          ["includes", "indexOf"].includes(keyName(callee.property, callee.computed) ?? "") &&
          node.arguments?.some(isId)
        )
          context.report({ node, messageId: "compared" })
      },
      SwitchStatement: (node: Node) => {
        const named = new Set(
          (node.cases ?? []).map((each) => plainText(each.test ?? undefined) ?? ""),
        )
        const missing = [...GIT_PROVIDER_IDS].filter((id) => !named.has(id))
        if (missing.length === 0 || missing.length === GIT_PROVIDER_IDS.size) return
        context.report({ node, messageId: "partial", data: { missing: missing.join(", ") } })
      },
    }
  },
}

const KEPT_WAITS = "scripts/source/kept-waits.txt"

/** What waits, and which of its arguments says how long. */
const WAITS: ReadonlyMap<string, number> = new Map([
  ["Bun.sleep", 0],
  ["Bun.sleepSync", 0],
  ["setTimeout", 1],
  ["timers.setTimeout", 1],
  ["timers.promises.setTimeout", 0],
  ["timers.promises.scheduler.wait", 0],
  ["effect.Effect.sleep", 0],
  ["effect.Effect.delay", -1],
  ["effect.Schedule.spaced", 0],
  ["effect.Schedule.fixed", 0],
  ["effect.Schedule.windowed", 0],
  ["effect.Schedule.exponential", 0],
  ["effect.Schedule.fibonacci", 0],
  ["effect.Schedule.duration", 0],
])
const MOVES_EFFECTS_CLOCK = ["onQuickClock", "runOnQuickClock"]
const HOOKS = /^before(?:Each|All)$/
const ON_REAL_TIMERS = /^(?:beforeAll|after(?:Each|All))$/

const isUnitTestCode = (file: string): boolean =>
  (isTest(file) || isTestSupport(file) || MORE_TEST_SUPPORT.test(file)) && !file.startsWith("e2e/")

const keptByList = new Map<string, ReadonlyArray<string>>()

function keptOf(root: string, list: string, file: string): string[] {
  const from = path.join(root, list)
  let lines = keptByList.get(from)
  if (lines === undefined) {
    lines = existsSync(from) ? readFileSync(from, "utf8").split("\n") : []
    keptByList.set(from, lines)
  }
  return lines.flatMap((line) => (line.startsWith(`${file} `) ? [line.slice(file.length + 1)] : []))
}

function parentsOf(node: Node): ReadonlyArray<Node> {
  const parents: Node[] = []
  for (let up = node.parent; up; up = up.parent) parents.push(up)
  return parents
}

const isFunction = (node: Node): boolean => node.type.includes("Function")
const isLoop = (node: Node): boolean => /^(?:Do|For|While)\w*Statement$/.test(node.type)

/** The loop a wait is in, also when the wait is handed on, as in `act(() => Bun.sleep(5))`. */
function loopAround(wait: Node): Node | undefined {
  for (const up of parentsOf(wait)) {
    if (isLoop(up)) return up
    const { async, generator } = up as { readonly async?: boolean; readonly generator?: boolean }
    if (isFunction(up) && (async === true || generator === true)) return undefined
  }
  return undefined
}

const isCountOrTime = (node: Node | undefined): boolean => {
  if (node === undefined) return false
  switch (node.type) {
    case "Literal":
      return typeof node.value === "number"
    case "Identifier":
      return node.name !== "undefined"
    case "UpdateExpression":
      return isCountOrTime(node.argument)
    case "BinaryExpression":
      return isCountOrTime(node.left) && isCountOrTime(node.right)
    case "CallExpression":
      return calleeName(node.callee) === "now"
    default:
      return false
  }
}

const looksForAState = (test: Node | null | undefined): boolean => {
  if (!test || test.type === "Literal") return false
  if (test.type === "LogicalExpression")
    return looksForAState(test.left) || looksForAState(test.right)
  return test.type !== "BinaryExpression" || !isCountOrTime(test)
}

const isZero = (length: Node | undefined): boolean =>
  length === undefined || (length.type === "Literal" && /^0(?!\.)/.test(String(length.value)))

const noRealWaitInUnitTests = {
  meta: {
    type: "problem",
    docs: { description: "A unit test waits for a state, and not for a time on the real clock" },
    messages: {
      waits:
        "`{{wait}}` is a timed wait. Wait for the state instead: with eventually (packages/core/src/test-utils/eventually.ts), waitFor, or a loop that looks for it. Where the product itself waits, run the test with runOnQuickClock (packages/core/src/test-utils/quickClock.ts), or in the window call quickTimers() (packages/app-renderer/src/test-utils/quickTimers.ts). {{list}} holds the waits that stay: a new line there is for a reviewer to accept.",
      gone: "{{list}} lists `{{wait}}` more often than this file has it. Take the line out.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { root, file } = fileOf(context)
    if (!isUnitTestCode(file)) return {}
    const imported = new Map<string, string>()
    const nameOfCall = (node: Node | undefined): string | undefined => {
      if (node?.type === "Identifier") return imported.get(node.name ?? "") ?? node.name
      if (node?.type !== "MemberExpression") return undefined
      const property = keyName(node.property, node.computed)
      const object = nameOfCall(node.object)
      return object === "globalThis" || object === "window" ? property : `${object}.${property}`
    }
    const waits: Array<{ readonly node: Node; readonly name: string; readonly length: Node }> = []
    const exits = new Map<Node, Node[]>()
    const onRealTimers = new Set<Node | undefined>()
    const onQuickTimers = new Set<Node | undefined>()
    const callsIt = (node: Node, name: string) =>
      [node.callee, ...(node.arguments ?? [])].some((each) => nameOf(each) === name)
    /** The function a call to a clock helper covers, undefined for the file: a hook's covers the tests around it. */
    const coveredBy = (node: Node) => {
      const around = parentsOf(node).filter(isFunction)
      const hooks = around.map((up) => HOOKS.test(calleeName(up.parent?.callee) ?? ""))
      return around[hooks.lastIndexOf(true) + 1]
    }
    const leaves = (node: Node) => {
      const tests: Node[] = []
      for (const up of parentsOf(node)) {
        if (isFunction(up)) return
        if (up.type === "IfStatement" && up.test) tests.push(up.test)
        if (isLoop(up)) return void exits.set(up, [...(exits.get(up) ?? []), ...tests])
      }
    }
    return {
      ImportDeclaration: (node: Node) => {
        const module = String(node.source?.value)
          .replace(/^node:/, "")
          .replace(/^bun$/, "Bun")
          .replace("/", ".")
        for (const { local, imported: name } of node.specifiers ?? [])
          imported.set(local?.name ?? "", name ? `${module}.${nameOf(name)}` : module)
      },
      ReturnStatement: leaves,
      BreakStatement: leaves,
      CallExpression: (node: Node) => {
        const args = node.arguments ?? []
        if (callsIt(node, "realTimers")) onRealTimers.add(coveredBy(node))
        if (callsIt(node, "quickTimers") || callsIt(node, "startPageClock"))
          onQuickTimers.add(coveredBy(node))
        const name = nameOfCall(node.callee) ?? ""
        const place = WAITS.get(name)
        const length = place === undefined ? undefined : args.at(place)
        if (length !== undefined && !isZero(length)) waits.push({ node, name, length })
      },
      "Program:exit": (program: Node) => {
        const importsOneOf = (names: ReadonlyArray<string>) =>
          names.some((name) => imported.has(name))
        const kept = keptOf(root, KEPT_WAITS, file)
        for (const { node, name, length } of waits) {
          if (name.startsWith("effect.") && importsOneOf(MOVES_EFFECTS_CLOCK)) continue
          const around = [undefined, ...parentsOf(node)]
          if (
            around.some((up) => onQuickTimers.has(up)) &&
            !around.some((up) => ON_REAL_TIMERS.test(calleeName(up?.callee) ?? "")) &&
            !around.some((up) => onRealTimers.has(up))
          )
            continue
          const loop = loopAround(node)
          if (loop && [loop.test, ...(exits.get(loop) ?? [])].some(looksForAState)) continue
          const written = (part: Node | undefined) =>
            part === undefined ? "" : context.sourceCode.getText(part).replace(/\s+/g, " ")
          const wait = `${written(node.callee)} ${written(length)}`
          const listed = kept.indexOf(wait)
          if (listed === -1)
            context.report({ node, messageId: "waits", data: { wait, list: KEPT_WAITS } })
          else kept.splice(listed, 1)
        }
        for (const wait of kept)
          context.report({ node: program, messageId: "gone", data: { wait, list: KEPT_WAITS } })
      },
    }
  },
}

const KEPT_CLASS_NAMES = "scripts/source/kept-class-names.txt"
const STYLES = ["packages/app-renderer/src", "packages/ui/src"]
const A_LIBRARYS_STYLES = /(?:github-markdown|syntax)\.css$/
const NOT_ITS_OWN = /\/\*[^]*?\*\/|url\([^)]*\)|"[^"]*"|\.(?:ansi|language|lucide|token)[\w.-]*/g
const CLASS_SELECTOR = /\.(-?[A-Za-z_][\w-]*)/g
const CLASS_IN_MARKUP = /(?<![\w-])class="([^"]*)/g
const TAKES_A_SELECTOR = /^(?:closest|matches|querySelector(?:All)?)$/
const READS_CLASSES =
  /\.(?:(?:classList|className|getElementsByClassName)\b|getAttribute\("class"\))/

const appClassesByRoot = new Map<string, ReadonlySet<string>>()

function appClassesOf(root: string): ReadonlySet<string> {
  let classes = appClassesByRoot.get(root)
  if (classes === undefined) {
    classes = new Set(
      STYLES.map((folder) => path.join(root, folder))
        .filter((folder) => existsSync(folder))
        .flatMap((folder) =>
          readdirSync(folder, { encoding: "utf8", recursive: true })
            .filter((file) => file.endsWith(".css") && !A_LIBRARYS_STYLES.test(file))
            .map((file) => readFileSync(path.join(folder, file), "utf8").replace(NOT_ITS_OWN, "")),
        )
        .flatMap((css) => Array.from(css.matchAll(CLASS_SELECTOR), ([, name]) => name ?? "")),
    )
    appClassesByRoot.set(root, classes)
  }
  return classes
}

const noClassSelectorInUnitTests = {
  meta: {
    type: "problem",
    docs: { description: "A test finds a part of the window as a person does, not by its class" },
    messages: {
      byClass:
        "`{{name}}` is a class of the window's style sheets, so this breaks when only the look changes. Find the part by its role and name, by its text, or by a data-testid; packages/app-renderer/src/test-utils/parts.ts has partIn for a test id and unstyled for HTML. {{list}} holds the classes that stay, each group under its reason: a new line there is for a reviewer to accept.",
      gone: "{{list}} lists `{{name}}` more often than this file has it. Take the line out.",
    },
    schema: ROOT_OPTION,
  },
  create(context: Context) {
    const { root, file } = fileOf(context)
    if (!isUnitTestCode(file)) return {}
    const classes = appClassesOf(root)
    const kept = keptOf(root, KEPT_CLASS_NAMES, file)
    const letsAllOff = kept.includes("*")
    let found = 0
    const readsClasses = (node: Node | undefined) =>
      node !== undefined && READS_CLASSES.test(context.sourceCode.getText(node))
    const wayOf = (text: Node): "selector" | "names" | undefined => {
      for (const up of parentsOf(text)) {
        if (isFunction(up)) return undefined
        if (up.type === "JSXAttribute")
          return context.sourceCode.getText(up).startsWith("className") ? "names" : undefined
        if (up.type === "Property" && keyName(up.key, up.computed) === "selector") return "selector"
        if (up.type === "BinaryExpression" && (readsClasses(up.left) || readsClasses(up.right)))
          return "names"
        if (up.type === "CallExpression") {
          if (TAKES_A_SELECTOR.test(calleeName(up.callee) ?? "")) return "selector"
          return readsClasses(up.callee) ? "names" : undefined
        }
      }
      return undefined
    }
    const look = (node: Node, text: string) => {
      const named = Array.from(text.matchAll(CLASS_IN_MARKUP), ([, names]) => names ?? "")
      const way = wayOf(node)
      if (way === "names") named.push(text)
      const names = named.flatMap((each) => each.split(/\s+/))
      if (way === "selector")
        names.push(
          ...Array.from(
            text.replace(NOT_ITS_OWN, "").matchAll(CLASS_SELECTOR),
            ([, name]) => name ?? "",
          ),
        )
      for (const name of names) {
        if (!classes.has(name)) continue
        found += 1
        const listed = kept.indexOf(name)
        if (listed !== -1) kept.splice(listed, 1)
        else if (!letsAllOff)
          context.report({ node, messageId: "byClass", data: { name, list: KEPT_CLASS_NAMES } })
      }
    }
    return {
      Literal: (node: Node) => {
        if (typeof node.value === "string") look(node, node.value)
      },
      TemplateElement: (node: Node) => look(node, quasiText(node) ?? ""),
      "Program:exit": (program: Node) => {
        for (const name of kept)
          if (name !== "*" || found === 0)
            context.report({
              node: program,
              messageId: "gone",
              data: { name, list: KEPT_CLASS_NAMES },
            })
      },
    }
  },
}

export default {
  meta: { name: "runbooks" },
  rules: {
    "no-relative-import-across-packages": noRelativeImportAcrossPackages,
    "no-import-between-blocks": noImportBetweenBlocks,
    "no-react-in-block-ts": noReactInBlockTs,
    "no-node-in-block-ts": noNodeInBlockTs,
    "block-name-outside-its-folder": blockNameOutsideItsFolder,
    "plugin-binary-outside-owner": pluginBinaryOutsideOwner,
    "git-outside-owner": gitOutsideOwner,
    "no-computed-import": noComputedImport,
    "blocks-core-imports-only-effect": blocksCoreImportsOnlyEffect,
    "no-throw-in-blocks": noThrowInBlocks,
    "no-import-meta-in-core-or-blocks": noImportMetaInCoreOrBlocks,
    "no-test-import-outside-tests": noTestImportOutsideTests,
    "die-outside-bug-in-runbooks": dieOutsideBugInRunbooks,
    "no-focused-tests": noFocusedTests,
    "clipboard-outside-owner": clipboardOutsideOwner,
    "invisible-class-outside-owner": invisibleClassOutsideOwner,
    "celebrate-outside-owner": celebrateOutsideOwner,
    "no-throw-in-effect": noThrowInEffect,
    "no-locale-order-in-core": noLocaleOrderInCore,
    "held-value-revealed-outside-engine-values": heldValueRevealedOutsideEngineValues,
    "forge-cli-outside-owner": forgeCliOutsideOwner,
    "template-action-outside-owner": templateActionOutsideOwner,
    "temporary-folder-outside-owner": temporaryFolderOutsideOwner,
    "shell-quote-outside-owner": shellQuoteOutsideOwner,
    "import-outside-package-reads": importOutsidePackageReads,
    "object-guard-outside-predicate": objectGuardOutsidePredicate,
    "class-choice-names-every-class": classChoiceNamesEveryClass,
    "no-real-wait-in-unit-tests": noRealWaitInUnitTests,
    "no-class-selector-in-unit-tests": noClassSelectorInUnitTests,
    "git-provider-choice-names-every-provider": gitProviderChoiceNamesEveryProvider,
  },
}
