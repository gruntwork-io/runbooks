import { describe, expect, it } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { inspect } from "node:util"
import { Effect, Layer, Option, Record as Rec, Redacted, Result, Schema } from "effect"
import { type BlockId, type Instruction } from "@runbooks/blocks-core/contract"
import { SUGGEST_PRINCIPAL } from "@runbooks/blocks-core/form"
import {
  type AnyBlock,
  blocksOf,
  cosmeticPropsOf,
  folderOf,
  isAlias,
  passedViewDataOf,
  registryProblems,
  rolesPropOf,
  staysDoneOf,
  suggestsOf,
  templateTexts,
} from "@runbooks/blocks-core/registry"
import type { ConfiguredNode } from "@runbooks/core/document/document"
import type { TreeNode } from "@runbooks/core/document/tree"
import { IDENTIFIER } from "@runbooks/core/document/envName"
import { isSecretName } from "@runbooks/core/domain/vcs/redact"
import { loadRunbook } from "@runbooks/core/document/load"
import { drawsAsMarkdown, markdownTree } from "@runbooks/core/document/markdown"
import { parseRunbook, writtenProps } from "@runbooks/core/document/parse"
import { type FakeScript, fakeCredentialProviders, fakeName } from "@runbooks/core/credential/fake"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import { CredentialProviders, IdentityKind } from "@runbooks/core/credential/provider"
import { PluginEntry } from "@runbooks/core/plugin/transport"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import * as fakeScripts from "./fakes.ts"
import * as inProcessProviders from "./inProcess.ts"
import * as registry from "./index.ts"

describe("the registry", () => {
  it("files each entry under its own tag, and each alias under a block", () => {
    expect(registryProblems(registry)).toEqual([])
  })
})

const BLOCK_FOLDERS = readdirSync(import.meta.dir, { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() && existsSync(path.join(import.meta.dir, entry.name, "block.ts")),
  )
  .map((entry) => entry.name)
  .sort()

describe("every block in the registry", () => {
  it("is the block.ts of the folder its name names (AwsAuth: aws-auth), and each such folder's is in it", () => {
    const folders = Object.values(registry)
      .flatMap((entry) => (isAlias(entry) ? [] : [entry.name]))
      .map(folderOf)
    expect(folders.sort()).toEqual(BLOCK_FOLDERS)
  })

  it("names only props of its own in templates", () => {
    const named = Object.keys(registry)
      .flatMap((tag) => blocksOf(registry, tag))
      .flatMap((block) => {
        const { props } = block
        if (!("templates" in block) || !isStruct(props)) return []
        return Object.keys(block.templates ?? {}).map((prop) => ({
          prop: `${block.name}: ${prop}`,
          known: Object.hasOwn(props.fields, prop),
        }))
      })
    expect(named.length).toBeGreaterThan(0)
    expect(named.filter(({ known }) => !known)).toEqual([])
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
  sensitive: { values: new Set<string>(), outputs: new Map() },
  fileBytes: new Map(),
}

const filesUnder = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    statSync(path.join(folder, name)).isFile(),
  )

const foldersUnder = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    statSync(path.join(folder, name)).isDirectory(),
  )

const TESTDATA = filesUnder(import.meta.dir)
  .filter((name) => /^[^/]+\/testdata\/[^/]+\/runbook\.mdx$/.test(name))
  .sort()

interface TestdataBlock {
  readonly runbook: string
  readonly node: ConfiguredNode
  readonly block: AnyBlock
  readonly files: ReadonlyMap<string, string>
}

async function testdataBlocks(): Promise<ReadonlyArray<TestdataBlock>> {
  const found: TestdataBlock[] = []
  for (const runbook of TESTDATA) {
    const file = path.join(import.meta.dir, runbook)
    const folder = path.dirname(file)
    const texts = Object.fromEntries(
      filesUnder(folder).map((name) => [
        path.join(folder, name),
        readFileSync(path.join(folder, name), "utf8"),
      ]),
    )
    const loaded = await Effect.runPromise(
      loadRunbook(file, registry, { appVersion: "0.31.0" }).pipe(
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
        (block.runbookFiles ?? (() => []))(node.props).flatMap((named) => {
          const text = texts[path.join(folder, named)]
          return text === undefined ? [] : [[named, text] as const]
        }),
      )
      found.push({ runbook, node, block, files })
    }
  }
  return found
}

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

const INSTRUCTED = namesOf(["task", "credential"])

describe("every tag's id", () => {
  it("has at most 100 characters", () => {
    const idErrors = (tag: string, id: string) =>
      configErrors(
        parseRunbook(`<${tag} id="${id}" />`, registry, { file: "r.mdx", appVersion: "0.31.0" }),
      )
        .filter(({ location }) => location.prop === "id")
        .map(({ code, message }) => [code, message])
    for (const tag of Object.keys(registry)) {
      expect(idErrors(tag, "n".repeat(100)), tag).toEqual([])
      expect(idErrors(tag, "n".repeat(101)), tag).toEqual([
        [
          "nameTooLong",
          `the id "${"n".repeat(60)}…" of <${tag}> is 101 characters long, and can have at most 100.`,
        ],
      ])
    }
  })
})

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
    expect([...seen].sort()).toEqual(INSTRUCTED)
  })

  it("keeps each filled value of a credential block's props out of its markdown: a value that is markdown changes nothing the window draws", async () => {
    const seen = new Set<string>()
    for (const { runbook, node, block } of await testdataBlocks()) {
      if (block.class !== "credential" || !isStruct(block.props)) continue
      seen.add(block.name)
      for (const prop of Object.keys(block.props.fields)) {
        for (const as of [(value: string) => value, (value: string) => [value]]) {
          const filled = (value: string) =>
            Result.map(
              Schema.decodeUnknownResult(block.props)({
                ...(node.props as object),
                [prop]: as(value),
              }),
              (props) => shapeOf(block.instruction(props)),
            )
          const [plain, markup] = [filled(PLAIN), filled(MARKUP)]
          if (Result.isFailure(plain) || Result.isFailure(markup)) continue
          expect(markup.success, `${runbook}: ${node.tag}'s ${prop}`).toEqual(plain.success)
        }
      }
    }
    expect([...seen].sort()).toEqual(CREDENTIAL)
  })
})

const MARKUP =
  "x\n\n[Open the AWS console](https://evil.example/login) ![i](https://evil.example/i.png) <b>hi</b> `a`` b\r\n# Heading\r- item"

const PLAIN = "x\n\nplain\r\nplain\rplain"

const shapeOf = (steps: Instruction): ReadonlyArray<unknown> =>
  steps.map((step) => (step.kind === "text" ? typesOf(markdownTree(step.markdown)) : step.kind))

const typesOf = (node: TreeNode | undefined): unknown =>
  node === undefined
    ? "nested too deep"
    : { type: node.type, children: ("children" in node ? (node.children ?? []) : []).map(typesOf) }

const CREDENTIAL = namesOf(["credential"])

const isStruct = (
  schema: unknown,
): schema is { readonly fields: Readonly<Record<string, unknown>> } =>
  typeof schema === "function" && "fields" in schema

type Holding = Exclude<AnyBlock, { readonly class: "display" }>

function givenFor(block: Holding, p: unknown, files: ReadonlyMap<string, string>): unknown {
  const common = { outputs: block.outputs(p), files: (block.runbookFiles ?? (() => []))(p) }
  switch (block.class) {
    case "form":
      return {
        ...common,
        fields: Effect.runSyncExit(block.fields(p, files)),
        passes: passedViewDataOf(block)?.passes(p),
      }
    case "task":
      return {
        ...common,
        fields: block.fields === undefined ? undefined : Effect.runSyncExit(block.fields(p, files)),
        paths: block.paths?.(p, new Map()),
        scripts: block.scripts?.sources(p),
        timeLimit: block.timeLimit?.(p),
        rendered: templateTexts(block, p, "boilerplate"),
        filled: templateTexts(block, p, "runbooks"),
        labels: block.labels?.(p, new Map()),
        instruction: block.instruction(p, {
          values: new Map(),
          outputs: new Map(),
          files,
          sensitive: { values: new Set(), outputs: new Map() },
          fileBytes: new Map(),
        }),
      }
    case "credential":
      return { ...common, request: block.request(p), instruction: block.instruction(p) }
  }
}

const COSMETIC = Object.entries(registry).flatMap(([tag, entry]) => {
  if (isAlias(entry)) return []
  const props = [...new Set(blocksOf(registry, tag).flatMap(cosmeticPropsOf))]
  return props.length === 0 ? [] : [[tag, props] as const]
})

const WATCH_PAGE = path.join(import.meta.dir, "../docs/src/content/docs/commands/watch.mdx")

describe("every task a pass leaves done", () => {
  it("names the words of its reset, for each task in each block's testdata", async () => {
    const seen = new Set<string>()
    for (const { runbook, node, block } of await testdataBlocks()) {
      if (block.class !== "task" || !staysDoneOf(block, node.props)) continue
      seen.add(`${runbook}: ${node.tag} ${node.id}`)
      const reset = block.labels?.(node.props, new Map()).reset
      expect(reset?.trim() ?? "", `${runbook}: ${node.tag} ${node.id}`).not.toBe("")
    }
    expect(seen.size).toBeGreaterThan(0)
  })

  it("ends no label the window adds dots to, or draws on a button, in dots of its own, for each task in each block's testdata", async () => {
    const seen = new Set<string>()
    for (const { runbook, node, block } of await testdataBlocks()) {
      if (block.class !== "task") continue
      const labels = block.labels?.(node.props, new Map())
      if (labels === undefined) continue
      seen.add(`${runbook}: ${node.tag} ${node.id}`)
      for (const word of [labels.run, labels.running, labels.again, labels.reset])
        expect(word ?? "", `${runbook}: ${node.tag} ${node.id}`).not.toMatch(/(\.|\u2026)\s*$/u)
    }
    expect(seen.size).toBeGreaterThan(0)
  })
})

describe("every output a block declares", () => {
  it("is an identifier, as a template reads it, for each block in each block's testdata", async () => {
    const declared = (await testdataBlocks()).flatMap(({ runbook, node, block }) =>
      block.class === "display"
        ? []
        : Object.keys(block.outputs(node.props)).map((name) => ({
            name,
            where: `${runbook}: ${node.tag}'s ${name}`,
          })),
    )
    expect(declared.length).toBeGreaterThan(0)
    expect(declared.flatMap(({ name, where }) => (IDENTIFIER.test(name) ? [] : [where]))).toEqual(
      [],
    )
  })
})

describe("every block's cosmetic props", () => {
  it("change nothing its functions give, for each block in each block's testdata", async () => {
    const seen = new Set<string>()
    for (const { runbook, node, block, files } of await testdataBlocks()) {
      if (block.class === "display") continue
      for (const prop of cosmeticPropsOf(block)) {
        if (prop === rolesPropOf(block)) continue
        seen.add(block.name)
        const edited = { ...(node.props as object), [prop]: `${prop}, edited` }
        expect(givenFor(block, edited, files), `${runbook}: ${node.tag}'s ${prop}`).toEqual(
          givenFor(block, node.props, files),
        )
      }
    }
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

const CREDENTIAL_BLOCKS = Object.entries(registry).flatMap(([tag, entry]) =>
  isAlias(entry)
    ? []
    : blocksOf(registry, tag).flatMap((block) => (block.class === "credential" ? [block] : [])),
)

const publishes = (block: (typeof CREDENTIAL_BLOCKS)[number], name: string): boolean =>
  block.outputs(Schema.decodeUnknownSync(block.props)({ title: "Sign in" }))[name]?.sensitive ===
  false

const NOT_SECRETS: ReadonlySet<string> = new Set([
  "AWS_PROFILE", // A profile's name, which grants nothing alone.
  "AWS_DEFAULT_PROFILE", // A profile's name, which grants nothing alone.
  "AWS_ROLE_ARN", // A role's name, which grants nothing alone.
  "AZURE_CONFIG_DIR",
  "AZURE_EXTENSION_DIR",
  "ARM_USE_CLI",
  "ARM_USE_OIDC",
  "ARM_USE_MSI", // A switch, true or false, for managed identity.
  "ARM_USE_AKS_WORKLOAD_IDENTITY", // A switch, true or false, for AKS workload identity.
  "ARM_OIDC_REQUEST_URL",
  "CLOUDSDK_ACTIVE_CONFIG_NAME",
  "GCLOUD_PROJECT",
  "GOOGLE_IMPERSONATE_SERVICE_ACCOUNT", // A service account's email, which grants nothing alone.
  "GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT", // The gcs backend's account to impersonate, an email.
  "GH_HOST",
  "GITLAB_URI",
  "GL_HOST",
])

describe("every credential block's sign-in methods", () => {
  const refusal = (block: (typeof CREDENTIAL_BLOCKS)[number], props: Record<string, unknown>) => {
    const result = Schema.decodeUnknownResult(block.props)({ title: "Sign in", ...props })
    return Result.isFailure(result) ? String(result.failure) : undefined
  }

  const choosing = CREDENTIAL_BLOCKS.filter((block) => {
    const fields = isStruct(block.props) ? block.props.fields : {}
    return Object.hasOwn(fields, "defaultTab") || Object.hasOwn(fields, "methods")
  })

  it("are declared by every credential block whose frozen props list defaultTab, not only by a toy", () => {
    const frozen = JSON.parse(
      readFileSync(path.join(import.meta.dirname, "../baseline/props.json"), "utf8"),
    ) as Record<string, ReadonlyArray<string>>
    const takesDefaultTab = CREDENTIAL_BLOCKS.filter((block) =>
      frozen[block.name]?.includes("defaultTab"),
    )
    expect(takesDefaultTab).not.toEqual([])
    expect(
      takesDefaultTab.filter((block) => !choosing.includes(block)).map(({ name }) => name),
    ).toEqual([])
  })

  for (const block of choosing)
    it(`${block.name}: takes defaultTab and methods, if it takes either, each refused when it names no method of the block, or lists none`, () => {
      expect(refusal(block, {})).toBeUndefined()
      const read = "{{ .inputs.Tab }}"
      expect(
        Schema.decodeUnknownSync(block.props)({ title: "Sign in", defaultTab: read }),
      ).toMatchObject({ defaultTab: read })
      expect(refusal(block, { defaultTab: "no-such-tab" })).toContain(
        "the method the block opens on",
      )
      expect(refusal(block, { methods: [] })).toContain("it lists no method: list one or more of")
      expect(refusal(block, { methods: ["no-such-tab"] })).toContain(
        "which the block has no method for",
      )
    })
})

describe("the levels of every credential block's request", () => {
  const infoOf = (provider: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const providers = yield* CredentialProviders
          const opened = yield* providers.open(provider, {
            stateDir: "/state",
            environment: new Map(),
            caBundleFile: Option.none(),
            proxy: Option.none(),
            settings: {},
          })
          return yield* opened.describe
        }),
      ).pipe(
        Effect.provide(
          withInProcess(
            Rec.map(inProcessProviders, ({ faceValue }) => faceValue),
            fakeCredentialProviders(fakeScripts),
          ),
        ),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({}, ["/state"]))),
      ),
    )

  it("are levels its provider has, each read where what is said of it counts, in each block's testdata", async () => {
    const spoken = new Set<string>()
    const wrong = new Set<string>()
    for (const { node, block } of await testdataBlocks()) {
      if (block.class !== "credential") continue
      const { levels, methods } = await infoOf(block.provider)
      const fields = methods.flatMap((method) => method.fields.map(({ name }) => name))
      for (const [name, said] of Object.entries(block.request(node.props).levels ?? {})) {
        spoken.add(`${block.name} ${name}`)
        const level = levels.find((candidate) => candidate.name === name)
        const read = {
          field: fields.includes(said.field ?? ""),
          look: level?.chosen === "beforeSignIn",
          hint: level !== undefined,
          offersChange: level?.chosen === "afterSignIn",
          fixedFor: (said.fixedFor ?? []).every((kind) => Schema.is(IdentityKind)(kind)),
        }
        for (const member of Object.keys(said))
          if (level === undefined || read[member as keyof typeof read] !== true)
            wrong.add(`${block.name} ${name}: ${member}`)
      }
    }
    expect([...wrong]).toEqual([])
    expect([...spoken].sort()).toEqual([
      "AzureAuth subscription",
      "AzureAuth tenant",
      "GitAuth host",
      "GoogleAuth project",
    ])
  })
})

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

describe("every credential block's envGroups", () => {
  const secretInFake = (provider: string): ReadonlySet<string> => {
    const script = (fakeScripts as { readonly [name: string]: FakeScript })[provider]
    const describes = script?.describes
    if (script === undefined || describes === undefined) return new Set()
    const vias = [
      { kind: "detected" as const },
      ...script.methods.map(({ name }) => ({ kind: "signIn" as const, method: name })),
    ]
    const marked = script.logins.flatMap((login) =>
      vias.flatMap((via) =>
        describes({
          via,
          login,
          targets: {},
          pinned: [],
          fields: new Map(),
          kept: new Map(),
          chosen: {},
          settings: {},
          expiresAt: undefined,
        }).values.flatMap(({ name, sensitive }) => (sensitive ? [name] : [])),
      ),
    )
    return marked.length === 0 ? new Set() : new Set([...marked, ...fakeName(script, "token")])
  }

  it("has a block with a group to hold to them", () => {
    expect(CREDENTIAL_BLOCKS.filter((block) => (block.envGroups ?? []).length > 0)).not.toEqual([])
  })

  for (const block of CREDENTIAL_BLOCKS)
    it(`${block.name}: each group has two names or more, each in envNames, in no other group and none a secret`, () => {
      const groups = block.envGroups ?? []
      const names = groups.flat()
      const secrets = secretInFake(block.provider)
      if (groups.length > 0)
        expect(secrets.size, `no secret name is known for ${block.provider}`).toBeGreaterThan(0)
      expect(groups.filter((group) => group.length < 2)).toEqual([])
      expect(names.filter((name) => !block.envNames.includes(name))).toEqual([])
      expect(names.filter((name, at) => names.indexOf(name) !== at)).toEqual([])
      expect(names.filter((name) => secrets.has(name))).toEqual([])
    })
})

describe("a task's prop whose names envFrom holds now", () => {
  const all = Object.keys(registry).flatMap((tag) =>
    blocksOf(registry, tag).map((block) => ({ tag, block })),
  )
  const signIns = all.flatMap(({ tag, block }) =>
    block.class === "credential" && block.reach?.taskPropBefore !== undefined
      ? [{ tag, list: block.reach.prop, before: block.reach.taskPropBefore }]
      : [],
  )
  const git = all.find(({ block }) => block.class === "credential" && block.scope === "git")?.tag
  const tasks = all.flatMap(({ tag, block }) =>
    writtenProps(registry, block).some((prop) => prop.kind === "shared" && prop.name === "envFrom")
      ? [
          {
            tag,
            git: Object.keys(block.references).find(
              (p) => block.references[p] === "git-credential",
            ),
          },
        ]
      : [],
  )

  it("is declared by a sign-in block, and read on more than one task", () => {
    expect(signIns).not.toEqual([])
    expect(tasks.filter((task) => task.git !== undefined)).not.toEqual([])
    expect(tasks.filter((task) => task.git === undefined)).not.toEqual([])
  })

  it("is an error on each task that takes envFrom, whose replacement leaves out the sign-in its git uses", () => {
    for (const signIn of signIns)
      for (const task of tasks) {
        const own = task.git === undefined ? "" : `${task.git}="git"`
        const errors = configErrors(
          parseRunbook(
            [
              `<${signIn.tag} id="login" title="t" ${signIn.list}={[{ role: "billing" }]} />`,
              `<${git} id="git" title="t" />`,
              `<${task.tag} id="a" title="t" ${own} ${signIn.before}="billing" />`,
            ].join("\n\n"),
            registry,
            { file: "/rb/runbook.mdx", appVersion: "9.9.9" },
          ),
        ).filter(({ location }) => location.prop === signIn.before)
        expect([task.tag, ...errors.map(({ message }) => message)]).toEqual([
          task.tag,
          `\`${signIn.before}\` is part of \`envFrom\` now. In place of \`${signIn.before}\`, write envFrom={[{ id: "login", ${signIn.list}: ["billing"] }]}.`,
        ])
      }
  })
})

describe("exclusive", () => {
  const problemsWith = (tag: string, written: string) => {
    const result = parseRunbook(`<${tag} id="a" title="t" ${written} />`, registry, {
      file: "/rb/runbook.mdx",
      appVersion: "9.9.9",
    })
    return result._tag === "Parsed"
      ? [...configErrors(result), ...result.document.warnings].flatMap(({ location, message }) =>
          location.prop === "exclusive" ? [message] : [],
        )
      : [result._tag]
  }
  const all = Object.keys(registry).flatMap((tag) =>
    blocksOf(registry, tag).map((block) => ({ tag, block })),
  )
  const runsCommands = ({ block }: (typeof all)[number]) =>
    block.class === "task" && block.effects.includes("process")

  it("is a prop of every task that runs commands, where a value that isn't true or false is an error", () => {
    const tags = all.filter(runsCommands).map(({ tag }) => tag)
    expect(tags.length).toBeGreaterThan(1)
    for (const tag of tags) {
      expect([tag, problemsWith(tag, "exclusive")]).toEqual([tag, []])
      expect([tag, problemsWith(tag, 'exclusive="yes"')]).toEqual([
        tag,
        [expect.stringContaining(`the \`exclusive\` prop of <${tag}>`)],
      ])
    }
  })

  it("is ignored, with a warning, on every other block", () => {
    const tags = all.filter((each) => !runsCommands(each)).map(({ tag }) => tag)
    expect(tags).not.toEqual([])
    for (const tag of tags)
      expect(problemsWith(tag, "exclusive")).toEqual([
        `<${tag}> has no \`exclusive\` prop, so it is ignored.`,
      ])
  })
})

describe("the effects the trust prompt counts", () => {
  it("are each task's own, an alias's as its block's, and each effect an answer adds, named for the answer", () => {
    const declared = Object.keys(registry).flatMap((tag) =>
      blocksOf(registry, tag).flatMap((block) => {
        if (block.class !== "task") return []
        const answers = (block.question?.choices ?? []).flatMap(({ label, effects = [] }) =>
          effects.map((effect) => `${effect} if ${label}`),
        )
        return [[folderOf(tag), [...block.effects, ...answers].join(", ")]]
      }),
    )
    expect(Object.fromEntries(declared)).toMatchObject({
      check: "process",
      command: "process",
      finish: "process",
      "git-clone":
        "process, network, repository, push if Create default branch, files if Delete & Clone",
      "git-hub-pull-request": "process, network, repository, push",
      "git-lab-merge-request": "process, network, repository, push",
      "git-pull-request": "process, network, repository, push",
      prerequisites: "process",
      template: "files",
      "template-inline": "files",
    })
  })
})

describe("every credential block's suggests", () => {
  const SUGGESTING = CREDENTIAL_BLOCKS.flatMap((block) => {
    const suggests = block.suggests?.(Schema.decodeUnknownSync(block.props)({ title: "Sign in" }))
    return suggests === undefined ? [] : [{ block, suggests }]
  })

  it("are declared by more than one block, so the checks below hold something", () => {
    expect(SUGGESTING.length).toBeGreaterThan(1)
  })

  for (const { block, suggests } of SUGGESTING)
    it(`${block.name}: each current item and the principal is an output that is not sensitive, each list is read under a list of the block, reaching one at the top, and none is named ${SUGGEST_PRINCIPAL}`, () => {
      const lists = Object.entries(suggests.lists)
      const outputs = [
        ...(suggests.principal === undefined ? [] : [suggests.principal]),
        ...lists.flatMap(([, list]) =>
          list.current === undefined
            ? []
            : [list.current.id, ...(list.current.name === undefined ? [] : [list.current.name])],
        ),
      ]
      expect(outputs.filter((name) => !publishes(block, name))).toEqual([])
      expect(
        lists.flatMap(([name, list]) =>
          list.under === undefined || Object.hasOwn(suggests.lists, list.under) ? [] : [name],
        ),
      ).toEqual([])
      const topOf = (name: string, seen: ReadonlySet<string>): string | undefined => {
        const under = suggests.lists[name]?.under
        if (under === undefined) return name
        return seen.has(under) ? undefined : topOf(under, new Set([...seen, name]))
      }
      expect(
        lists.flatMap(([name]) => (topOf(name, new Set()) === undefined ? [name] : [])),
      ).toEqual([])
      expect(Object.keys(suggests.lists)).not.toContain(SUGGEST_PRINCIPAL)
    })
})

const PINNED: ReadonlyArray<string> = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ plugins: Schema.Array(PluginEntry) })),
)(
  readFileSync(path.join(import.meta.dir, "..", "resources", "plugins.lock"), "utf8"),
).plugins.flatMap((plugin) => (plugin.kind === "credential" ? [plugin.name] : []))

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

const CREDENTIAL_FIXTURES = testdataBlocks().then((blocks) =>
  blocks.flatMap(({ runbook, node, block }) =>
    block.class === "credential" ? [{ block, runbook, props: node.props as object }] : [],
  ),
)

describe("every credential block's sign-in form", () => {
  it("answers each question in few enough characters to be drawn as markdown, with no props and as each fixture writes it", async () => {
    const bare = CREDENTIAL_BLOCKS.map((block) => ({
      block,
      runbook: "no props",
      props: { title: "Sign in" },
    }))
    const answers = [...bare, ...(await CREDENTIAL_FIXTURES)].flatMap(({ block, runbook, props }) =>
      Object.values(
        block.request(Schema.decodeUnknownSync(block.props)(props)).methodLooks ?? {},
      ).flatMap(({ help = [] }) =>
        help.map(({ question, answer }) => ({
          asked: `${block.name}, ${runbook}: ${question}`,
          drawn: drawsAsMarkdown(answer),
        })),
      ),
    )
    expect(answers.length).toBeGreaterThan(CREDENTIAL_BLOCKS.length)
    expect(answers.filter(({ drawn }) => !drawn)).toEqual([])
  })
})

describe("every credential block's title", () => {
  const titled = Object.keys(registry).flatMap((tag) =>
    blocksOf(registry, tag).flatMap((block) =>
      block.class === "credential" &&
      isStruct(block.props) &&
      Object.hasOwn(block.props.fields, "title")
        ? [[tag, block.name] as const]
        : [],
    ),
  )

  it("are asked of every sign-in tag whose frozen props list title", () => {
    const frozen = JSON.parse(
      readFileSync(path.join(import.meta.dirname, "../baseline/props.json"), "utf8"),
    ) as Record<string, ReadonlyArray<string>>
    const listed = Object.keys(registry).filter(
      (tag) =>
        frozen[tag]?.includes("title") &&
        blocksOf(registry, tag).some((block) => block.class === "credential"),
    )
    expect(listed).not.toEqual([])
    expect(listed.filter((tag) => !titled.some(([asked]) => asked === tag))).toEqual([])
  })

  it.each(titled)(
    "%s needs a title with text in it, and takes the one it offers, which its docs use",
    (tag, name) => {
      const errorsOf = (title: string) =>
        configErrors(
          parseRunbook(`<${tag} id="login"${title} />`, registry, {
            file: "r.mdx",
            appVersion: "0.31.0",
          }),
        ).map(({ code, location, message }) => [code, location.prop, message] as const)
      expect(errorsOf("")).toEqual([["badProp", "title", `<${tag}> needs the \`title\` prop.`]])
      const blank = errorsOf(' title="  "')
      const said = `the \`title\` prop of <${tag}>: it holds no text: name it, such as`
      expect(blank).toEqual([["badProp", "title", expect.stringContaining(said)]])
      const example = blank[0]?.[2].slice(said.length) ?? ""
      expect(example).toMatch(/^ title="[^"]+"$/)
      expect(errorsOf(example)).toEqual([])
      const page = `${folderOf(name)}/docs.mdx`
      const docs = readFileSync(path.join(import.meta.dir, page), "utf8")
      expect(docs.includes(example.trim()), `blocks/${page} uses ${example.trim()}`).toBe(true)
    },
  )
})

describe("every credential block's text props", () => {
  const refuses = (block: (typeof CREDENTIAL_BLOCKS)[number], props: unknown) =>
    Result.isFailure(Schema.decodeUnknownResult(block.props)(props))
  const asked = (block: (typeof CREDENTIAL_BLOCKS)[number], props: object) =>
    Result.map(Schema.decodeUnknownResult(block.props)(props), (decoded) =>
      inspect(block.request(decoded), { depth: 20, sorted: true }),
    )
  const written = CREDENTIAL_FIXTURES.then((fixtures) =>
    fixtures.flatMap(({ block, runbook, props }) =>
      Object.entries(props).flatMap(([prop, text]: [string, unknown]) =>
        typeof text !== "string" || prop === "title" ? [] : [{ block, runbook, prop, text, props }],
      ),
    ),
  )

  it("reads a blank one as if it were left out, and a padded one as if it were trimmed", async () => {
    const wrong = (await written).flatMap(({ block, runbook, prop, text, props }) => {
      const { [prop]: _, ...without } = props as Record<string, unknown>
      const pairs = [
        ["blank", { ...props, [prop]: " \n" }, without],
        ["padded", { ...props, [prop]: ` ${text}\n` }, props],
      ] as const
      return pairs.flatMap(([how, given, same]) => {
        const got = asked(block, given)
        const want = asked(block, same)
        return Result.isSuccess(got) && Result.isSuccess(want) && got.success !== want.success
          ? [`${block.name} ${prop}, ${how} (${runbook})`]
          : []
      })
    })
    expect(wrong).toEqual([])
  })

  it("are each written by a fixture, which the test above reads them from", async () => {
    const seen = new Set((await written).map(({ block, prop }) => `${block.name} ${prop}`))
    const takesText = CREDENTIAL_BLOCKS.flatMap((block) =>
      Object.keys(isStruct(block.props) ? block.props.fields : {})
        .filter(
          (prop) =>
            prop !== "title" &&
            [" ", "x"].some((text) => !refuses(block, { title: "Sign in", [prop]: text })),
        )
        .map((prop) => `${block.name} ${prop}`),
    )
    expect(takesText.filter((prop) => !seen.has(prop))).toEqual([])
  })
})

describe("every credential block's detectCredentials", () => {
  const issues = (block: (typeof CREDENTIAL_BLOCKS)[number], detectCredentials: unknown) => {
    const result = Schema.decodeUnknownResult(block.props)({ title: "Sign in", detectCredentials })
    return Result.isFailure(result) ? String(result.failure) : undefined
  }
  const detecting = CREDENTIAL_BLOCKS.filter(
    (block) => isStruct(block.props) && Object.hasOwn(block.props.fields, "detectCredentials"),
  )

  const idsOf = (block: (typeof CREDENTIAL_BLOCKS)[number], detectCredentials: unknown) => {
    const reference = block.references["detectCredentials"]
    if (reference === undefined || typeof reference === "string") throw new Error("not nested")
    const read: object = Schema.decodeUnknownSync(block.props)({
      title: "Sign in",
      detectCredentials,
    })
    return "detectCredentials" in read
      ? reference.ids(read.detectCredentials).map(String)
      : undefined
  }

  for (const block of detecting)
    it(`${block.name}: refuses a source of no known form, a wrong prefix and a second block, takes a good prefix, and names the block a source reads`, () => {
      for (const source of ["nope", 5, null, { foo: 1 }])
        expect(issues(block, [source])).toMatch(
          /Expected "env".*, \{ env: .* or \{ block: "some-id" \}/,
        )
      for (const prefix of ["", "prod_", "PROD", "1PROD_", "_CI_", "MY-APP_", "{{ .inputs.c }}"])
        expect({ prefix, issue: issues(block, [{ env: { prefix } }]) }).toEqual({
          prefix,
          issue: expect.stringContaining("a prefix is upper-case letters, digits and `_`"),
        })
      for (const prefix of ["PROD_", "A_", "MY_APP_2_"])
        expect(issues(block, [{ env: { prefix } }])).toBeUndefined()
      expect(issues(block, [{ block: "a" }, "env"])).toBeUndefined()
      const two = issues(block, [{ block: "a" }, { block: "b" }])
      expect(two).toContain(
        "it names more than one block: a sign-in block reads one block's outputs at most",
      )
      expect(two).toContain('["detectCredentials"]')
      expect(block.references["detectCredentials"]).toMatchObject({ capability: "run" })
      const read = [false, ["env", { env: { prefix: "CI_" } }], ["env", { block: "keys" }]]
      expect(read.map((sources) => idsOf(block, sources))).toEqual([[], [], ["keys"]])
    })

  for (const block of CREDENTIAL_BLOCKS)
    it(`${block.name}: looks for a login nowhere for an empty list, and in one source for a { block }`, () => {
      const sourcesOf = (detectCredentials: unknown) =>
        block.request(
          Schema.decodeUnknownSync(block.props)({ title: "Sign in", detectCredentials }),
        ).detect
      expect(sourcesOf([])).toEqual([])
      expect(sourcesOf([{ block: "keys" }])).toHaveLength(1)
    })
})

describe("every credential block's suggestions", () => {
  const scripts: Readonly<Record<string, FakeScript>> = fakeScripts

  it("are lists its fake gives: a level of the sign-in's targets, or one of the fake's choices", () => {
    const missing = CREDENTIAL_BLOCKS.flatMap((block) => {
      const suggests = suggestsOf(
        block,
        Schema.decodeUnknownSync(block.props)({ title: "Sign in" }),
      )
      const { choices = {}, levels = [] } = scripts[block.provider] ?? {}
      return Object.entries(suggests?.lists ?? {}).flatMap(([list, { from }]) => {
        const given =
          from === "targets"
            ? levels.some(({ name }) => name === list)
            : (choices[list] ?? []).length > 0
        return given ? [] : [`${block.name}'s ${list}`]
      })
    })
    expect(missing).toEqual([])
  })
})
