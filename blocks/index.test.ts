import { describe, expect, it } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { Effect, Layer, Redacted, Result, Schema } from "effect"
import { type BlockId, type Instruction, labelsOf } from "@runbooks/blocks-core/contract"
import {
  type AnyBlock,
  blocksOf,
  cosmeticPropsOf,
  isAlias,
  registryProblems,
} from "@runbooks/blocks-core/registry"
import type { ConfiguredNode } from "@runbooks/core/document/document"
import type { TreeNode } from "@runbooks/core/document/tree"
import { isSecretName } from "@runbooks/core/domain/vcs/redact"
import { loadRunbook } from "@runbooks/core/document/load"
import { markdownTree } from "@runbooks/core/document/markdown"
import { PluginEntry } from "@runbooks/core/plugin/transport"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import * as fakeScripts from "./fakes.ts"
import * as inProcessProviders from "./inProcess.ts"
import * as registry from "./index.ts"

describe("the registry", () => {
  it("files each entry under its own tag, and each alias under a block", () => {
    expect(registryProblems(registry)).toEqual([])
  })
})

/**
 * Each folder under blocks/ that holds a block.ts. baseline/step3.ts takes
 * the same folders, and runs each fixture in their testdata through the
 * test CLI, MCP and the app.
 */
const BLOCK_FOLDERS = readdirSync(import.meta.dir, { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() && existsSync(path.join(import.meta.dir, entry.name, "block.ts")),
  )
  .map((entry) => entry.name)
  .sort()

// A block added to the
// registry gets these checks with no list to edit.
describe("every block in the registry", () => {
  it("is the block.ts of the folder its name names (AwsAuth: aws-auth), and each such folder's is in it", () => {
    const folders = Object.values(registry)
      .flatMap((entry) => (isAlias(entry) ? [] : [entry.name]))
      .map((name) => name.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase())
    expect(folders.sort()).toEqual(BLOCK_FOLDERS)
  })

  it("ships docs.mdx, and testdata whose every folder is a runbook with its runbook_test.yml", () => {
    for (const folder of BLOCK_FOLDERS) {
      const at = path.join(import.meta.dir, folder)
      const testdata = existsSync(path.join(at, "testdata"))
        ? readdirSync(path.join(at, "testdata")).sort()
        : []
      expect({
        folder,
        docs: existsSync(path.join(at, "docs.mdx")),
        fixtures: testdata.length > 0,
      }).toEqual({ folder, docs: true, fixtures: true })
      for (const name of testdata)
        expect({
          fixture: `${folder}/testdata/${name}`,
          runbook: existsSync(path.join(at, "testdata", name, "runbook.mdx")),
          test: existsSync(path.join(at, "testdata", name, "runbook_test.yml")),
        }).toEqual({ fixture: `${folder}/testdata/${name}`, runbook: true, test: true })
    }
  })
})

const SECRET = "fake-secret-in-values-5e1d"

/** A map that holds the secret under every name it is asked for, and lists `listed`. */
class EveryName<V> extends Map<string, V> {
  private readonly value: V
  constructor(value: V, listed: ReadonlyArray<string>) {
    super(listed.map((name) => [name, value]))
    this.value = value
  }
  override get(): V {
    return this.value
  }
  override has(): boolean {
    return true
  }
}

const secret = Redacted.make(SECRET)
const READS_SECRET = {
  values: new EveryName(secret, ["token", "password", "region"]),
  outputs: new EveryName<ReadonlyMap<string, Redacted.Redacted<string>>>(
    new EveryName(secret, ["token"]),
    ["setup"],
  ) as unknown as ReadonlyMap<BlockId, ReadonlyMap<string, Redacted.Redacted<string>>>,
  fileBytes: new Map(),
}

/** Each file under `folder`, by its path from it. */
const filesUnder = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    statSync(path.join(folder, name)).isFile(),
  )

/** Each folder under `folder`, by its path from it. */
const foldersUnder = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    statSync(path.join(folder, name)).isDirectory(),
  )

const TESTDATA = filesUnder(import.meta.dir)
  .filter((name) => /^[^/]+\/testdata\/[^/]+\/runbook\.mdx$/.test(name))
  .sort()

/** A block in a runbook of a block's testdata: its node, its registry block and the files it names. */
interface TestdataBlock {
  readonly runbook: string
  readonly node: ConfiguredNode
  readonly block: AnyBlock
  readonly files: ReadonlyMap<string, string>
}

/** Each block in each runbook of the blocks' testdata, as the parser reads it. */
async function testdataBlocks(): Promise<ReadonlyArray<TestdataBlock>> {
  const found: TestdataBlock[] = []
  for (const runbook of TESTDATA) {
    const file = path.join(import.meta.dir, runbook)
    const folder = path.dirname(file)
    // The runbook's folder, every file in it, in memory.
    const texts = Object.fromEntries(
      filesUnder(folder).map((name) => [
        path.join(folder, name),
        readFileSync(path.join(folder, name), "utf8"),
      ]),
    )
    const loaded = await Effect.runPromise(
      loadRunbook(file, registry, { appVersion: "0.31.0" }).pipe(
        // Its folders too, so a folder a block names, as a Template's templates, is there.
        Effect.provide(
          Layer.succeed(
            FileSystem,
            testFileSystem(texts, [
              folder,
              ...foldersUnder(folder).map((name) => path.join(folder, name)),
            ]),
          ),
        ),
      ),
    )
    if (loaded._tag !== "Parsed") continue
    for (const node of loaded.document.blocks) {
      if (node._tag !== "Configured") continue
      const { block } = node
      const files = new Map(
        block.runbookFiles(node.props).flatMap((named) => {
          const text = texts[path.join(folder, named)]
          return text === undefined ? [] : [[named, text] as const]
        }),
      )
      found.push({ runbook, node, block, files })
    }
  }
  return found
}

/** Every block of `classes` in the registry, by name: a chooser's variants each. */
const namesOf = (classes: ReadonlyArray<AnyBlock["class"]>) =>
  Object.entries(registry)
    .flatMap(([tag, entry]) =>
      isAlias(entry)
        ? []
        : blocksOf(registry, tag).flatMap((block) =>
            classes.includes(block.class) ? [block.name] : [],
          ),
    )
    .sort()

/** Every task and credential block in the registry, by name. */
const INSTRUCTED = namesOf(["task", "credential"])

describe("every block's instruction", () => {
  it("shows no value it reads, for each task and credential block in each block's testdata", async () => {
    const seen = new Set<string>()
    for (const { runbook, node, block, files } of await testdataBlocks()) {
      const shown =
        block.class === "task"
          ? block.instruction(node.props, { ...READS_SECRET, files })
          : block.class === "credential"
            ? block.instruction(node.props)
            : undefined
      if (shown === undefined) continue
      seen.add(block.name)
      expect(JSON.stringify(shown), `${runbook}: ${node.tag}`).not.toContain(SECRET)
    }
    // A task or credential block with no testdata that has an instruction is no check at all.
    expect([...seen].sort()).toEqual(INSTRUCTED)
  })

  // A credential block's instruction is built from its props filled, so a
  // value a form or an output gave may be anything.
  it("keeps each filled value of a credential block's props out of its markdown: a value that is markdown changes nothing the window draws", async () => {
    const seen = new Set<string>()
    for (const { runbook, node, block } of await testdataBlocks()) {
      if (block.class !== "credential" || !isStruct(block.props)) continue
      seen.add(block.name)
      for (const prop of Object.keys(block.props.fields)) {
        // As text or as a list of text: a filled value is decoded first, so only one the schema takes reaches the instruction.
        for (const as of [(value: string) => value, (value: string) => [value]]) {
          const filled = (value: string) =>
            Result.map(
              Schema.decodeUnknownResult(block.props)({
                ...(node.props as object),
                [prop]: as(value),
              }),
              (props) => shapeOf(block.instruction(props)),
            )
          // The plain value holds MARKUP's line breaks, so a command that leaves out a
          // value it can't paste (`unsafeShellWord`) leaves out both: only markdown differs.
          const [plain, markup] = [filled(PLAIN), filled(MARKUP)]
          if (Result.isFailure(plain) || Result.isFailure(markup)) continue
          expect(markup.success, `${runbook}: ${node.tag}'s ${prop}`).toEqual(plain.success)
        }
      }
    }
    expect([...seen].sort()).toEqual(CREDENTIAL)
  })
})

/** A value that is markdown: a paragraph, a link, an image, HTML, a heading and a list, if any is read as markdown. */
const MARKUP =
  "x\n\n[Open the AWS console](https://evil.example/login) ![i](https://evil.example/i.png) <b>hi</b> `a`` b\r\n# Heading\r- item"

/** A value that is no markdown, with the line breaks MARKUP holds: a blank line, CRLF and CR. */
const PLAIN = "x\n\nplain\r\nplain\rplain"

/** Each step of `steps`, a text step as the node types of the tree the window draws, without their text. */
const shapeOf = (steps: Instruction): ReadonlyArray<unknown> =>
  steps.map((step) => (step.kind === "text" ? typesOf(markdownTree(step.markdown)) : step.kind))

const typesOf = (node: TreeNode | undefined): unknown =>
  node === undefined
    ? "nested too deep"
    : { type: node.type, children: ("children" in node ? (node.children ?? []) : []).map(typesOf) }

/** Every credential block in the registry, by name. */
const CREDENTIAL = namesOf(["credential"])

/** Whether a props schema is a struct's (a schema is a function with `fields`), whose fields the test fills one at a time. */
const isStruct = (
  schema: unknown,
): schema is { readonly fields: Readonly<Record<string, unknown>> } =>
  typeof schema === "function" && "fields" in schema

/** A block of a class that holds what a reload may keep: a form, a task or a credential block. */
type Holding = Exclude<AnyBlock, { readonly class: "display" }>

/**
 * What a block's own functions give for props `p`, which a reload that
 * keeps the block must not change: its outputs, files, fields, script
 * sources, paths, request and instruction, and the rest it is called for
 * before trust.
 */
function givenFor(block: Holding, p: unknown, files: ReadonlyMap<string, string>): unknown {
  const common = { outputs: block.outputs(p), files: block.runbookFiles(p) }
  switch (block.class) {
    case "form":
      return {
        ...common,
        fields: Effect.runSyncExit(block.fields(p, files)),
        viewDataTemplates: block.viewData?.templates?.(p),
        viewValues: block.viewValues?.(p),
      }
    case "task":
      return {
        ...common,
        fields: block.fields === undefined ? undefined : Effect.runSyncExit(block.fields(p, files)),
        paths: block.paths?.(p, new Map()),
        scripts: block.scripts?.(p),
        timeLimit: block.timeLimit?.(p),
        exclusive: block.exclusive?.(p),
        viewDataTemplates: block.viewData?.templates?.(p),
        labels: labelsOf(block, p, new Map()),
        instruction: block.instruction(p, {
          values: new Map(),
          outputs: new Map(),
          files,
          fileBytes: new Map(),
        }),
      }
    case "credential":
      return { ...common, request: block.request(p), instruction: block.instruction(p) }
  }
}

/** Each block's tag and the props its variants declare cosmetic, for each tag with any: no alias, which shares its block's. */
const COSMETIC = Object.entries(registry).flatMap(([tag, entry]) => {
  if (isAlias(entry)) return []
  const props = [...new Set(blocksOf(registry, tag).flatMap(cosmeticPropsOf))]
  return props.length === 0 ? [] : [[tag, props] as const]
})

/** The page that says what a reload keeps of each block, the props it may change among it. */
const WATCH_PAGE = path.join(import.meta.dir, "../docs/src/content/docs/commands/watch.mdx")

describe("every task a pass leaves done", () => {
  // A task that stays done after a pass (`staysDone`) offers no run until a
  // reset, and the window draws a reset only where the block names its words
  // (`TaskLabels.reset`): without them its person has no way back.
  it("names the words of its reset, for each task in each block's testdata", async () => {
    const seen = new Set<string>()
    for (const { runbook, node, block } of await testdataBlocks()) {
      if (block.class !== "task" || block.staysDone?.(node.props) !== true) continue
      seen.add(`${runbook}: ${node.tag} ${node.id}`)
      const reset = labelsOf(block, node.props, new Map())?.reset
      expect(reset?.trim() ?? "", `${runbook}: ${node.tag} ${node.id}`).not.toBe("")
    }
    // Finish's testdata has a Finish with no final check, so this reads one.
    expect(seen.size).toBeGreaterThan(0)
  })
})

describe("every block's cosmetic props", () => {
  it("change nothing its functions give, for each block in each block's testdata", async () => {
    const seen = new Set<string>()
    for (const { runbook, node, block, files } of await testdataBlocks()) {
      if (block.class === "display") continue
      for (const prop of block.cosmetic ?? []) {
        seen.add(block.name)
        const edited = { ...(node.props as object), [prop]: `${prop}, edited` }
        expect(givenFor(block, edited, files), `${runbook}: ${node.tag}'s ${prop}`).toEqual(
          givenFor(block, node.props, files),
        )
      }
    }
    // A block that declares some and has no testdata is no check at all.
    expect([...seen].sort()).toEqual(
      [...new Set(COSMETIC.flatMap(([tag]) => blocksOf(registry, tag).map((b) => b.name)))].sort(),
    )
  })

  it("include its own title and description, if it has them: a reload keeps any block through a change to either, as the watch mode page says", () => {
    for (const [tag, entry] of Object.entries(registry)) {
      if (isAlias(entry)) continue
      for (const block of blocksOf(registry, tag)) {
        const { props } = block
        if (block.class === "display" || !isStruct(props)) continue
        const own = ["title", "description"].filter((prop) => Object.hasOwn(props.fields, prop))
        expect(
          own.filter((prop) => !cosmeticPropsOf(block).includes(prop)),
          `${tag} (${block.class})`,
        ).toEqual([])
      }
    }
  })

  it("are the watch mode page's table, but title and description, which every block keeps through", () => {
    const rows = readFileSync(WATCH_PAGE, "utf8")
      .split("\n")
      .flatMap((line) => {
        const row = /^\| `<(\w+)>` \| (.+) \|$/u.exec(line)
        return row === null ? [] : [[row[1], row[2]!.split(", ").map((p) => p.replaceAll("`", ""))]]
      })
    const listed = COSMETIC.flatMap(([tag, props]) => {
      const others = props.filter((prop) => prop !== "title" && prop !== "description")
      return others.length === 0 ? [] : [[tag, others]]
    })
    expect(rows).toEqual(listed)
  })
})

/**
 * Each credential block in the registry. An alias (GitHubAuth, GitLabAuth)
 * is its block: it declares no names of its own, and its locked props only
 * narrow the outputs.
 */
const CREDENTIAL_BLOCKS = Object.entries(registry).flatMap(([tag, entry]) =>
  isAlias(entry)
    ? []
    : blocksOf(registry, tag).flatMap((block) => (block.class === "credential" ? [block] : [])),
)

/** Whether `block`, its props unpinned, publishes `name` as an output that is not sensitive. */
const publishes = (block: (typeof CREDENTIAL_BLOCKS)[number], name: string): boolean =>
  block.outputs(Schema.decodeUnknownSync(block.props)({ title: "Sign in" }))[name]?.sensitive ===
  false

/**
 * The names a credential block declares (`envNames`) that hold no secret,
 * though none has a secret word and no block publishes it as an output: a
 * configuration's folder or name, a flag, a host, a URL, a project.
 */
const NOT_SECRETS: ReadonlySet<string> = new Set([
  "AZURE_CONFIG_DIR",
  "AZURE_EXTENSION_DIR",
  "ARM_USE_CLI",
  "ARM_USE_OIDC",
  "ARM_OIDC_REQUEST_URL",
  "CLOUDSDK_ACTIVE_CONFIG_NAME",
  "GCLOUD_PROJECT",
  "GH_HOST",
  "GITLAB_URI",
  "GL_HOST",
])

// A sign-in step's message redacts a value by its name alone
// (`secretValues`), so a secret a credential block declares needs a
// secret word in its name, or its value is printed.
describe("every credential block's envNames", () => {
  for (const block of CREDENTIAL_BLOCKS)
    it(`${block.name}: each has a secret word, is an output that is not sensitive, or holds no secret`, () => {
      expect(
        block.envNames.filter(
          (name) => !isSecretName(name) && !publishes(block, name) && !NOT_SECRETS.has(name),
        ),
      ).toEqual([])
    })

  it("lists in NOT_SECRETS only names a block declares that neither a secret word nor an output accounts for", () => {
    expect(
      [...NOT_SECRETS].filter((name) => {
        const declaring = CREDENTIAL_BLOCKS.filter((block) => block.envNames.includes(name))
        return (
          declaring.length === 0 ||
          isSecretName(name) ||
          declaring.some((block) => publishes(block, name))
        )
      }),
    ).toEqual([])
  })
})

/** The credential plugins resources/plugins.lock pins, which the app and a compiled `runbooks` start. */
const PINNED: ReadonlyArray<string> = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ plugins: Schema.Array(PluginEntry) })),
)(
  readFileSync(path.join(import.meta.dir, "..", "resources", "plugins.lock"), "utf8"),
).plugins.flatMap((plugin) => (plugin.kind === "credential" ? [plugin.name] : []))

// A provider no entry point serves fails each of its block's sign-ins with
// providerFailed, and nothing else notices: the block still loads.
describe("every credential block's provider", () => {
  it("is served in process (blocks/inProcess.ts), or by its plugin, pinned in the lock, and its fake (blocks/fakes.ts)", () => {
    expect(
      CREDENTIAL_BLOCKS.flatMap(({ name, provider }) => {
        if (Object.hasOwn(inProcessProviders, provider)) return []
        const missing = [
          ...(PINNED.includes(provider) ? [] : ["no pin in resources/plugins.lock"]),
          ...(Object.hasOwn(fakeScripts, provider) ? [] : ["no fake in blocks/fakes.ts"]),
        ]
        return missing.length === 0
          ? []
          : [`${name}'s ${provider}: no line in blocks/inProcess.ts, ${missing.join(", ")}`]
      }),
    ).toEqual([])
  })

  it("covers each name blocks/inProcess.ts and blocks/fakes.ts serve, so neither holds a stale line", () => {
    const providers = new Set(CREDENTIAL_BLOCKS.map(({ provider }) => provider))
    expect(
      [...Object.keys(inProcessProviders), ...Object.keys(fakeScripts)].filter(
        (name) => !providers.has(name),
      ),
    ).toEqual([])
  })
})
