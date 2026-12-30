import { describe, expect, it } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import plugin, { GIT_PROVIDER_IDS, THROWING_CALLS, THROWING_NEWS } from "./oxlint-plugin.ts"
import { PACKAGES, type PackageName } from "./packages.ts"

const REPO = path.resolve(import.meta.dirname, "..")
const OXLINT = path.join(REPO, "node_modules", ".bin", "oxlint")
const PLUGIN = path.join(REPO, "scripts", "oxlint-plugin.ts")
const RULES = [
  "no-relative-import-across-packages",
  "no-import-between-blocks",
  "no-react-in-block-ts",
  "no-node-in-block-ts",
  "block-name-outside-its-folder",
  "plugin-binary-outside-owner",
  "git-outside-owner",
  "no-computed-import",
  "blocks-core-imports-only-effect",
  "no-throw-in-blocks",
  "no-import-meta-in-core-or-blocks",
  "no-test-import-outside-tests",
  "die-outside-bug-in-runbooks",
  "no-focused-tests",
  "clipboard-outside-owner",
  "invisible-class-outside-owner",
  "celebrate-outside-owner",
  "no-throw-in-effect",
  "no-locale-order-in-core",
  "held-value-revealed-outside-engine-values",
  "forge-cli-outside-owner",
  "template-action-outside-owner",
  "temporary-folder-outside-owner",
  "shell-quote-outside-owner",
  "import-outside-package-reads",
  "object-guard-outside-predicate",
  "class-choice-names-every-class",
  "no-real-wait-in-unit-tests",
  "no-class-selector-in-unit-tests",
  "git-provider-choice-names-every-provider",
]

interface Finding {
  readonly rule: string
  readonly file: string
  readonly line: number
  readonly message: string
}

interface Diagnostic {
  readonly code: string
  readonly filename: string
  readonly message: string
  readonly labels: ReadonlyArray<{ readonly span: { readonly line: number } }>
}

interface Config {
  readonly options?: Record<string, unknown>
  readonly jsPlugins?: ReadonlyArray<{ readonly name: string; readonly specifier: string }>
  readonly rules?: Record<string, unknown>
  readonly overrides?: ReadonlyArray<{ readonly rules?: Record<string, unknown> }>
}

function deniedGlobals(config: Config): string[] {
  return [config.rules, ...(config.overrides ?? []).map(({ rules }) => rules)].flatMap((rules) => {
    const rule: unknown = rules?.["no-restricted-globals"]
    if (!Array.isArray(rule)) return []
    return rule.slice(1).flatMap((entry: unknown) => {
      if (typeof entry === "string") return [entry]
      if (typeof entry === "object" && entry !== null && "name" in entry) {
        return typeof entry.name === "string" ? [entry.name] : []
      }
      return []
    })
  })
}

function repoConfig(): Config {
  const config = JSON.parse(readFileSync(path.join(REPO, ".oxlintrc.json"), "utf8")) as Config
  const { typeAware: _, ...options } = config.options ?? {}
  return {
    ...config,
    options,
    jsPlugins: (config.jsPlugins ?? []).map(({ name, specifier }) => ({
      name,
      specifier: specifier.startsWith("./")
        ? path.join(REPO, specifier)
        : Bun.resolveSync(specifier, REPO),
    })),
  }
}

function oxlint(files: Record<string, string>, args: ReadonlyArray<string>, config?: Config) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-lint-")))
  try {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      writeFileSync(path.join(root, file), text)
    }
    const rules = {
      jsPlugins: [{ name: "runbooks", specifier: PLUGIN }],
      rules: Object.fromEntries(RULES.map((rule) => [`runbooks/${rule}`, ["error", { root }]])),
    }
    writeFileSync(path.join(root, ".oxlintrc.json"), JSON.stringify(config ?? rules))
    if (config?.options?.["typeAware"] === true) {
      mkdirSync(path.join(root, "node_modules", ".bin"), { recursive: true })
      symlinkSync(
        path.join(REPO, "node_modules", ".bin", "tsgolint"),
        path.join(root, "node_modules", ".bin", "tsgolint"),
      )
    }
    const run = Bun.spawnSync([OXLINT, "-c", ".oxlintrc.json", ...args, "."], { cwd: root })
    return { exitCode: run.exitCode, output: run.stdout.toString() }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function diagnose(files: Record<string, string>, config?: Config): Finding[] {
  const { diagnostics } = JSON.parse(oxlint(files, ["-f", "json"], config).output) as {
    diagnostics: ReadonlyArray<Diagnostic>
  }
  return diagnostics
    .map((d) => ({
      rule: d.code,
      file: d.filename,
      line: d.labels[0]?.span.line ?? 0,
      message: d.message,
    }))
    .sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
}

function lint(files: Record<string, string>): Finding[] {
  return diagnose(files)
    .filter((f) => f.rule.startsWith("runbooks("))
    .map((f) => ({ ...f, rule: f.rule.slice("runbooks(".length, -1) }))
}

const brief = (found: ReadonlyArray<Finding>) => found.map((f) => `${f.rule} ${f.file}:${f.line}`)

describe("no-relative-import-across-packages", () => {
  it("reports a relative import into another package, and not one inside a package", () => {
    const found = lint({
      "packages/cli/src/main.ts": 'export * from "../../core/src/engine/protocol.ts"\n',
      "packages/core/src/a.ts": 'export * from "./b.ts"\n',
    })
    expect(found).toEqual([
      {
        rule: "no-relative-import-across-packages",
        file: "packages/cli/src/main.ts",
        line: 1,
        message:
          "../../core/src/engine/protocol.ts crosses from cli into core. Import a package by name, as @runbooks/<package>/<export>, from a package that references it.",
      },
    ])
  })

  it("covers the app's main and renderer packages", () => {
    const found = lint({
      "packages/app-main/src/main.ts": 'export * from "../../app-renderer/src/main.tsx"\n',
      "packages/app-renderer/src/main.tsx": 'export * from "../../core/src/engine/inProcess.ts"\n',
      "packages/app-renderer/src/view.tsx": 'export * from "./main.tsx"\n',
    })
    expect(found.map(({ file, message }) => `${file}: ${message.split(". ")[0]}`)).toEqual([
      "packages/app-main/src/main.ts: ../../app-renderer/src/main.tsx crosses from app-main into app-renderer",
      "packages/app-renderer/src/main.tsx: ../../core/src/engine/inProcess.ts crosses from app-renderer into core",
    ])
  })
})

describe("no-import-between-blocks", () => {
  it("reports a block folder importing another block, the registry or the view map", () => {
    const found = lint({
      "blocks/command/block.ts": [
        'export * from "../check/block.ts"',
        'export * from "./shell.ts"',
        'export * from "@runbooks/blocks-core/contract"',
        'export * from "@runbooks/core/protocol"',
      ].join("\n"),
      "blocks/command/View.tsx": [
        'export * from "@runbooks/blocks"',
        'export * from "../views.ts"',
        'export const load = () => import("../check/View.tsx")',
      ].join("\n"),
      "blocks/index.ts": 'export { command as Command } from "./command/block.ts"\n',
    }).filter((f) => f.rule === "no-import-between-blocks")
    expect(brief(found)).toEqual([
      "no-import-between-blocks blocks/command/View.tsx:1",
      "no-import-between-blocks blocks/command/View.tsx:2",
      "no-import-between-blocks blocks/command/View.tsx:3",
      "no-import-between-blocks blocks/command/block.ts:1",
    ])
    expect(found.map((f) => f.message)).toEqual([
      "@runbooks/blocks reaches from blocks/command/ into the registry. A block imports no other block: code two blocks need moves to blocks/core or a service.",
      "../views.ts reaches from blocks/command/ into blocks/views.ts. A block imports no other block: code two blocks need moves to blocks/core or a service.",
      "../check/View.tsx reaches from blocks/command/ into blocks/check/. A block imports no other block: code two blocks need moves to blocks/core or a service.",
      "../check/block.ts reaches from blocks/command/ into blocks/check/. A block imports no other block: code two blocks need moves to blocks/core or a service.",
    ])
  })
})

describe("no-react-in-block-ts", () => {
  it("reports React or a .tsx file in block.ts and shape.ts, and not in the block's view", () => {
    const react = [
      'export * from "react"',
      'export * from "react-dom/client"',
      'export * from "./View.tsx"',
    ]
    const found = lint({
      "blocks/command/block.ts": [...react, 'export * from "./reactive.ts"'].join("\n"),
      "blocks/command/shape.ts": react.slice(0, 1).join("\n"),
      "blocks/command/View.tsx": react.slice(0, 2).join("\n"),
    })
    expect(brief(found)).toEqual([
      "no-react-in-block-ts blocks/command/block.ts:1",
      "no-react-in-block-ts blocks/command/block.ts:2",
      "no-react-in-block-ts blocks/command/block.ts:3",
      "no-react-in-block-ts blocks/command/shape.ts:1",
    ])
    expect(found[2]?.message).toBe(
      "block.ts imports ./View.tsx. The engine and the CLI load block.ts, so it imports no React: the view goes in View.tsx and a line in blocks/views.ts.",
    )
  })
})

describe("no-node-in-block-ts", () => {
  it("reports a Node built-in in block.ts and shape.ts, with or without node:, and not in its tests", () => {
    const node = [
      'export * from "node:path"',
      'export * from "path"',
      'export * from "crypto"',
      'export * from "fs/promises"',
    ]
    const found = lint({
      "blocks/command/block.ts": [
        ...node,
        'export * from "effect"',
        'export * from "./pathy.ts"',
      ].join("\n"),
      "blocks/command/shape.ts": node.slice(0, 1).join("\n"),
      "blocks/command/block.test.ts": node.join("\n"),
    })
    expect(brief(found)).toEqual([
      "no-node-in-block-ts blocks/command/block.ts:1",
      "no-node-in-block-ts blocks/command/block.ts:2",
      "no-node-in-block-ts blocks/command/block.ts:3",
      "no-node-in-block-ts blocks/command/block.ts:4",
      "no-node-in-block-ts blocks/command/shape.ts:1",
    ])
    expect(found[0]?.message).toBe(
      "block.ts imports node:path. A block does no I/O of its own, and the window loads its shape.ts, so neither imports a Node built-in: the block reaches the OS through the services its run gets, and pure helpers go in packages/core.",
    )
  })
})

describe("block-name-outside-its-folder", () => {
  const tree = {
    "blocks/index.ts": [
      "/** The registry. */",
      'export { command as Command } from "./command/block.ts"',
      'export { gitHubAuth as GitHubAuth } from "./git-auth/block.ts"',
    ].join("\n"),
  }

  it("reports code that names a block: its tag as a string, `<Tag` in text, a key, an element", () => {
    const found = lint({
      ...tree,
      "packages/core/src/engine.ts": [
        'export const a = "Command"',
        "export const b = 'run <Command id=\"x\" /> first'",
        "export const c = { Command: 1 }",
        "export type D = { GitHubAuth: string }",
        'export { a as GitHubAuth } from "./x.ts"',
      ].join("\n"),
      "packages/core/src/engine.test.ts": "export const g = '<Command id=\"a\" />'\n",
      "packages/app-renderer/src/Frame.tsx": "export const h = <Command />\n",
    })
    expect(brief(found)).toEqual([
      "block-name-outside-its-folder packages/app-renderer/src/Frame.tsx:1",
      "block-name-outside-its-folder packages/core/src/engine.test.ts:1",
      ...[1, 2, 3, 4, 5].map(
        (line) => `block-name-outside-its-folder packages/core/src/engine.ts:${line}`,
      ),
    ])
    expect(found[2]?.message).toBe(
      "Command is the block in blocks/command/. Only that folder and its lines in blocks/index.ts and blocks/views.ts may name it: elsewhere, ask the registry, or key on a class or capability.",
    )
  })

  it("takes only the registry's tags for blocks: a tag the frozen baseline holds and the registry doesn't is none", () => {
    const found = lint({
      ...tree,
      "baseline/props.json": JSON.stringify({ Check: [], Command: [] }),
      "packages/core/src/engine.ts": [
        'export const e = "Check"',
        "export const f = `<Check>`",
      ].join("\n"),
    })
    expect(found).toEqual([])
  })

  it("leaves comments, prose, imported names, and files outside the packages alone", () => {
    const found = lint({
      ...tree,
      "packages/core/src/engine.ts": [
        "// <Command> and <Check> in a comment",
        'export const a = "Check your network connection"',
        'export const b = "<CommandLine>"',
        'import { Command } from "effect/cli"',
        "export const c = Command",
      ].join("\n"),
      "baseline/blocks.ts": 'export const blocks = ["Command", "Check"]\n',
      "scripts/x.ts": 'export const tag = "Command"\n',
    })
    expect(found).toEqual([])
  })

  it("lets a block's folder and its registry lines name it, and nothing else", () => {
    const found = lint({
      ...tree,
      "blocks/command/block.ts":
        'export const name = "Command"\nexport const sibling = "GitHubAuth"\n',
      "blocks/git-auth/block.ts": 'export const name = "GitHubAuth"\n',
      "blocks/views.ts": [
        'export { CommandView as Command } from "./command/View.tsx"',
        'export { CommandView as GitHubAuth } from "./command/View.tsx"',
      ].join("\n"),
    })
    expect(brief(found)).toEqual([
      "block-name-outside-its-folder blocks/command/block.ts:2",
      "block-name-outside-its-folder blocks/views.ts:2",
    ])
  })

  it("holds blocks/index.ts to registry lines, so the rule reads every tag", () => {
    const found = lint({
      "blocks/index.ts": [
        'export { command as Command } from "./command/block.ts"',
        'import { check } from "./check/block.ts"',
        'export { check as Check, other as Other } from "./check/block.ts"',
        "export const Extra = check",
      ].join("\n"),
    })
    expect(brief(found)).toEqual([
      "block-name-outside-its-folder blocks/index.ts:2",
      "block-name-outside-its-folder blocks/index.ts:3",
      "block-name-outside-its-folder blocks/index.ts:4",
    ])
    expect(found[0]?.message).toBe(
      'blocks/index.ts holds one line per block or alias, naming the block\'s block.ts, `export { command as Command } from "./command/block.ts"`, and nothing else.',
    )
    expect(lint({ "blocks/index.ts": "/** No blocks yet. */\nexport {}\n" })).toEqual([])
  })

  it("holds each registry line to a block's block.ts, so the registry loads no view", () => {
    const found = lint({
      "blocks/index.ts": [
        'export { command as Command } from "./command/View.tsx"',
        'export { check as Check } from "./check/check.ts"',
        'export { gitHubAuth as GitHubAuth } from "./git-auth/block.ts"',
      ].join("\n"),
    })
    expect(brief(found)).toEqual([
      "block-name-outside-its-folder blocks/index.ts:1",
      "block-name-outside-its-folder blocks/index.ts:2",
    ])
    expect(found[0]?.message).toContain('"./command/block.ts"')
  })

  it("holds blocks/views.ts to one line per view, each naming its block's View.tsx, so a view adds one line", () => {
    const found = lint({
      ...tree,
      "blocks/views.ts": [
        'export { CommandView as Command } from "./command/View.tsx"',
        'import { CommandView } from "./command/View.tsx"',
        "export const views = {}",
        'export { CommandView as Command } from "./command/block.ts"',
        'export { CommandView as Command, OtherView as Other } from "./command/View.tsx"',
      ].join("\n"),
    })
    expect(brief(found)).toEqual(
      [2, 3, 4, 5].map((line) => `block-name-outside-its-folder blocks/views.ts:${line}`),
    )
    expect(found[0]?.message).toBe(
      'blocks/views.ts holds one line per block with a view of its own, naming the view in the block\'s View.tsx, `export { AdmonitionView as Admonition } from "./admonition/View.tsx"`, and nothing else.',
    )
    expect(lint({ "blocks/views.ts": "/** No views yet. */\nexport {}\n" })).toEqual([])
  })

  it("holds blocks/fakes.ts to one line per provider, each naming its block's fake.ts, so a fake adds one line", () => {
    const found = lint({
      ...tree,
      "blocks/fakes.ts": [
        'export { AWS_FAKE as aws } from "./aws-auth/fake.ts"',
        'import { AZURE_FAKE } from "./azure-auth/fake.ts"',
        "export const fakeScripts = { azure: AZURE_FAKE }",
        'export { GOOGLE_FAKE as google } from "./google-auth/block.ts"',
      ].join("\n"),
    })
    expect(brief(found)).toEqual(
      [2, 3, 4].map((line) => `block-name-outside-its-folder blocks/fakes.ts:${line}`),
    )
    expect(found[0]?.message).toBe(
      'blocks/fakes.ts holds one line per credential provider with a fake, naming the fake in its block\'s fake.ts, `export { AWS_FAKE as aws } from "./aws-auth/fake.ts"`, and nothing else.',
    )
  })

  it("holds blocks/inProcess.ts to one line per provider, each naming its block's inProcess.ts, so a provider adds one line", () => {
    const found = lint({
      ...tree,
      "blocks/inProcess.ts": [
        'export { GIT_IN_PROCESS as git } from "./git-auth/inProcess.ts"',
        'import { gitCredentialProvider } from "@runbooks/core/domain/gitAuth/live"',
        "export const vcs = { live: gitCredentialProvider }",
        'export { GIT_IN_PROCESS as gitlab } from "@runbooks/core/domain/gitAuth/live"',
      ].join("\n"),
    })
    expect(brief(found)).toEqual(
      [2, 3, 4].map((line) => `block-name-outside-its-folder blocks/inProcess.ts:${line}`),
    )
    expect(found[0]?.message).toBe(
      'blocks/inProcess.ts holds one line per credential provider served in process, naming its forms in its block\'s inProcess.ts, `export { GIT_IN_PROCESS as git } from "./git-auth/inProcess.ts"`, and nothing else.',
    )
  })
})

describe("plugin-binary-outside-owner", () => {
  const TRANSPORT = "packages/core/src/plugin/transport.ts"
  const contract = { [TRANSPORT]: readFileSync(path.join(REPO, TRANSPORT), "utf8") }
  const OWNER = "packages/platform-node/src/layers/NodePluginProcess.ts"

  it("reports a plugin binary's name, or one being built, anywhere in the packages but the owner", () => {
    const found = lint({
      ...contract,
      "packages/app-main/src/start.ts": [
        'import { spawn } from "node:child_process"',
        'export const a = () => spawn("/opt/runbooks/bin/runbooks-credential-aws", [])',
        "export const b = (name: string) => `runbooks-driver-${name}`",
        'export const c = (kind: string) => "runbooks-" + kind',
        "export const d = (kind: string, name: string) => `${kind}/runbooks-${kind}-${name}`",
        'export type E = "runbooks-credential-google.exe"',
      ].join("\n"),
      "packages/platform-node/src/layers/NodePluginProcess.test.ts":
        'export const stub = "runbooks-credential-stub"\n',
    })
    expect(brief(found)).toEqual([
      ...[2, 3, 4, 5, 6].map(
        (line) => `plugin-binary-outside-owner packages/app-main/src/start.ts:${line}`,
      ),
      "plugin-binary-outside-owner packages/platform-node/src/layers/NodePluginProcess.test.ts:1",
    ])
    expect(found[0]?.message).toBe(
      "runbooks-credential- names a plugin binary, `runbooks-<kind>-<name>`. Only packages/platform-node/src/layers/NodePluginProcess.ts starts a plugin: open one through PluginProcess, by its registry name.",
    )
    expect(found[2]?.message.startsWith("runbooks- names a plugin binary")).toBe(true)
  })

  it("leaves the owner, comments, Command's and git's spawns, other runbooks- names, and files outside the packages alone", () => {
    const found = lint({
      ...contract,
      [OWNER]:
        "export const binaryName = (kind: string, name: string) => `runbooks-${kind}-${name}`\n",
      "packages/platform-node/src/layers/NodeSpawner.ts": [
        'import { spawn } from "node:child_process"',
        "// runbooks-credential-aws is started by the owner, not here",
        'export const command = (script: string) => spawn("bash", ["-c", script])',
        'export const workDir = "runbooks-run-"',
        'export const author = "runbooks-noreply@gruntwork.io"',
        'export const adc = "/tmp/runbooks-gcp-A7oaHl/adc.json"',
      ].join("\n"),
      "packages/core/src/domain/git/gitCliClient.ts":
        'export const git = (spawner: any, url: string) => spawner.spawn("git", ["clone", "--", url])\n',
      "src/legacy.ts": 'export const old = "runbooks-credential-aws"\n',
      "scripts/x.ts": 'export const x = "runbooks-driver-tofu"\n',
    })
    expect(found).toEqual([])
  })

  it("fails the lint when it cannot read the kinds from the transport contract", () => {
    const { exitCode, output } = oxlint(
      {
        [TRANSPORT]: 'export const PluginKind = Schema.Literal("credential")\n',
        "packages/core/src/a.ts": 'export const a = "runbooks-credential-aws"\n',
      },
      ["-f", "default"],
    )
    expect(exitCode).toBe(1)
    expect(output).toContain(
      "packages/core/src/plugin/transport.ts declares no `export const PluginKind = Schema.Literals([...])`",
    )
  })
})

describe("celebrate-outside-owner", () => {
  it("reports an import, an export or an import() of the confetti in a block's view or another file of the window", () => {
    const found = lint({
      "blocks/finish/View.tsx":
        'import { celebrate } from "@runbooks/ui/celebrate"\nexport const a = celebrate\n',
      "packages/app-renderer/src/frame.tsx": 'export { celebrate } from "@runbooks/ui/celebrate"\n',
      "packages/app-renderer/src/later.ts":
        'export const a = () => import("@runbooks/ui/celebrate")\n',
    }).filter((f) => f.rule === "celebrate-outside-owner")
    expect(brief(found)).toEqual([
      "celebrate-outside-owner blocks/finish/View.tsx:1",
      "celebrate-outside-owner packages/app-renderer/src/frame.tsx:1",
      "celebrate-outside-owner packages/app-renderer/src/later.ts:1",
    ])
    expect(found[0]?.message).toStartWith(
      "Only packages/app-renderer/src/live.ts imports @runbooks/ui/celebrate.",
    )
  })

  it("reports an import of canvas-confetti outside the kit, in the event reader too", () => {
    const fires = 'import confetti from "canvas-confetti"\nexport const a = confetti\n'
    const found = lint({
      "packages/app-renderer/src/frame.tsx": fires,
      "packages/app-renderer/src/live.ts": fires,
      "packages/ui/src/celebrate.ts": fires,
    })
    expect(brief(found)).toEqual([
      "celebrate-outside-owner packages/app-renderer/src/frame.tsx:1",
      "celebrate-outside-owner packages/app-renderer/src/live.ts:1",
    ])
    expect(found[0]?.message).toStartWith("Only packages/ui imports canvas-confetti.")
    expect(found[0]?.message).toContain("@runbooks/ui/celebrate")
  })

  it("leaves the event reader, the kit, tests and files outside the packages alone", () => {
    const celebrates =
      'import { celebrate } from "@runbooks/ui/celebrate"\nexport const a = celebrate\n'
    const found = lint({
      "packages/app-renderer/src/live.ts": celebrates,
      "packages/app-renderer/src/live.test.ts": celebrates,
      "packages/ui/src/celebrate.ts": "export const celebrate = () => {}\n",
      "scripts/x.ts": celebrates,
    })
    expect(brief(found).filter((line) => line.startsWith("celebrate-outside-owner"))).toEqual([])
  })
})

describe("git-outside-owner", () => {
  const OWNER = "packages/core/src/domain/git/gitCliClient.ts"

  it("reports each call that starts git, by name, path or array, anywhere in the packages but the owner", () => {
    const found = lint({
      "packages/app-main/src/start.ts": [
        'import { execFileSync } from "node:child_process"',
        'export const a = (spawner: any) => spawner.spawn("git", ["status"])',
        'export const b = () => execFileSync("/usr/bin/git", ["--version"])',
        "export const c = (args: string[]) => Bun.spawn([`git`, ...args])",
        'export const d = (run: any) => run("C:\\\\Program Files\\\\Git\\\\cmd\\\\git.exe", [])',
      ].join("\n"),
      "blocks/git-clone/run.ts": 'export const e = (spawner: any) => spawner.spawn("git", [])\n',
    })
    expect(brief(found)).toEqual([
      "git-outside-owner blocks/git-clone/run.ts:1",
      ...[2, 3, 4, 5].map((line) => `git-outside-owner packages/app-main/src/start.ts:${line}`),
    ])
    expect(found[1]?.message).toBe(
      "This call starts git, `git`. Only packages/core/src/domain/git/gitCliClient.ts starts git: ask GitClient, by one of its methods, or by `start` with an environment it built, after `checkOwnRepository` for one in a repository.",
    )
  })

  it("reports git as a shell command line, a Bun shell command, and git behind env", () => {
    const found = lint({
      "packages/app-main/src/shell.ts": [
        'import * as cp from "node:child_process"',
        'export const a = () => cp.exec("git status")',
        "export const b = (ref: string) => cp.execSync(`git log -1 ${ref}`)",
        'export const c = () => cp.execSync("env GIT_DIR=/x git status")',
        "export const d = () => $`git status`",
        "export const e = (args: string[]) => Bun.$`git ${args}`",
        'export const f = () => cp.execFile("/usr/bin/env", ["git", "status"])',
        'export const g = () => Bun.spawn(["env", "git", "status"])',
        'export const h = (spawner: any) => spawner.spawn("env", ["-i", "HOME=/h", "git", "status"])',
      ].join("\n"),
    })
    expect(brief(found)).toEqual(
      [2, 3, 4, 5, 6, 7, 8, 9].map(
        (line) => `git-outside-owner packages/app-main/src/shell.ts:${line}`,
      ),
    )
  })

  it("leaves other command lines, Bun shell commands and env commands alone", () => {
    const found = lint({
      "packages/app-main/src/shell.ts": [
        'import * as cp from "node:child_process"',
        'export const a = () => cp.exec("gitleaks detect")',
        'export const b = () => cp.execSync("echo git status")',
        "export const c = () => $`gh pr list`",
        "export const d = (tool: string) => $`${tool} status`",
        "export const e = () => Bun.$`gitk`",
        'export const f = () => cp.execFile("/usr/bin/env", ["node", "git.js"])',
        'export const g = () => Bun.spawn(["env", "GIT_DIR=/x", "node", "x.js"])',
        'export const h = (say: any) => say("git status failed")',
        "export const i = (say: any) => say`git status failed`",
        "export const j = (suffix: string) => $`git${suffix} version`",
      ].join("\n"),
    }).filter((f) => f.rule === "git-outside-owner")
    expect(brief(found)).toEqual([])
  })

  it("leaves the owner, tests, other commands, git named as data, and files outside the packages alone", () => {
    const found = lint({
      [OWNER]: 'export const a = (spawner: any) => spawner.spawn("git", ["status"])\n',
      "packages/platform-node/src/layers/GitCliClient.test.ts":
        'import { execFileSync } from "node:child_process"\nexecFileSync("git", ["init"])\n',
      "packages/core/src/domain/vcs/cli-status.ts": [
        'export const a = (spawner: any) => spawner.spawn("gh", ["version"])',
        'export const b = (spawner: any) => spawner.spawn("git-lfs", ["version"])',
        'export const c = { command: "git", scope: "git" }',
        'export const d = (say: any) => say("run git status")',
        "export const e = (spawner: any, name: string) => spawner.spawn(`${name}`, [])",
        'export const f = (labels: Map<string, string>) => labels.get("git") ?? labels.has("git")',
        'export const g = (labels: Map<string, string>) => labels.set("git", "Git").delete("git")',
        'export const h = (names: Set<string>) => names.add("git")',
      ].join("\n"),
      "scripts/x.ts": 'export const x = () => Bun.spawnSync(["git", "ls-files"])\n',
    }).filter((f) => f.rule === "git-outside-owner")
    expect(brief(found)).toEqual([])
  })
})

describe("no-computed-import", () => {
  it("reports an import() that names its module with a template literal, in any package", () => {
    const found = lint({
      "blocks/command/block.ts": "export const a = () => import(`react`)\n",
      "packages/cli/src/main.ts":
        "export const b = () => import(`../../core/src/engine/protocol.ts`)\n",
      "packages/platform-node/src/wasm.ts":
        'const dir = "/opt"\nexport const c = () => import(`${dir}/wasm_exec.js`)\n',
      "scripts/x.ts": "export const d = () => import(`./y.ts`)\n",
    })
    expect(brief(found)).toEqual([
      "no-computed-import blocks/command/block.ts:1",
      "no-computed-import packages/cli/src/main.ts:1",
      "no-computed-import packages/platform-node/src/wasm.ts:2",
    ])
    expect(found[0]?.message).toBe(
      'import() names its module with a template literal, which no import rule reads. Write it as a plain string: import("./x.ts").',
    )
  })

  it("reports any other module chosen at run time in the core and the blocks, and not in the layers", () => {
    const load = "export const load = (name: string) => import(name)\n"
    const found = lint({
      "blocks/core/load.ts": load,
      "blocks/command/block.ts": 'export const load = (name: string) => import("./" + name)\n',
      "packages/core/src/load.ts": load,
      "packages/core/src/view.ts": 'export const view = () => import("./x.ts")\n',
      "packages/platform-node/src/load.ts": load,
    })
    expect(brief(found)).toEqual([
      "no-computed-import blocks/command/block.ts:1",
      "no-computed-import blocks/core/load.ts:1",
      "no-computed-import packages/core/src/load.ts:1",
    ])
    expect(found[1]?.message).toBe(
      'blocks/core does no I/O, so it loads no module chosen at run time: name the module with a plain string, import("./x.ts"), which the import rules read.',
    )
  })
})

describe("no-throw-in-blocks", () => {
  it("reports a throw, a throwing decoder or runner, and getOrThrow in block code, and not in its tests, its view or the core", () => {
    const code = [
      'import { Effect, Option, Schema } from "effect"',
      'import { getOrThrow as orThrow } from "effect/Option"',
      "export const a = (x: unknown) => Schema.decodeUnknownSync(Schema.String)(x)",
      "export const b = (o: Option.Option<string>) => Option.getOrThrow(o)",
      'export const c = () => { throw new Error("no") }',
      "export const d = () => Effect.runSync(Effect.succeed(1))",
      "export const g = (x: unknown) => Schema.asserts(Schema.String, x)",
      "export const { decodeUnknownSync, is } = Schema",
      "export const e = Schema.is(Schema.String)",
      "export const f = (o: Option.Option<string>) => Option.getOrElse(o, () => '')",
    ].join("\n")
    const found = lint({
      "blocks/command/block.ts": code,
      "blocks/command/helper.ts": code,
      "blocks/core/contract.ts": code,
      "blocks/command/block.test.ts": code,
      "blocks/command/View.tsx": code,
      "packages/core/src/x.ts": code,
    }).filter((f) => f.rule === "no-throw-in-blocks")
    expect(brief(found)).toEqual(
      ["blocks/command/block.ts", "blocks/command/helper.ts", "blocks/core/contract.ts"].flatMap(
        (file) => [2, 3, 4, 5, 6, 7, 8].map((line) => `no-throw-in-blocks ${file}:${line}`),
      ),
    )
    expect(found[0]?.message).toStartWith("getOrThrow throws on a bad value.")
    expect(found[1]?.message).toStartWith("decodeUnknownSync throws on a bad value.")
    expect(found[1]?.message).toContain("decode in the block's props schema")
    expect(found[3]?.message).toContain("fail an Effect, or return a Result")
  })

  it("reports JSON.parse, new URL, the URI coders, RegExp, BigInt, Effect.die and orDie in block code, and not URL.parse, a regex literal or String", () => {
    const code = [
      'import { Effect } from "effect"',
      'import { orDie as crash } from "effect/Effect"',
      "export const a = (x: string) => JSON.parse(x)",
      "export const b = (x: string) => new URL(x)",
      "export const c = (x: string) => decodeURIComponent(x)",
      "export const d = (x: string) => decodeURI(x)",
      "export const e = (x: string) => encodeURIComponent(x)",
      "export const f = (x: string) => new RegExp(x)",
      "export const g = (x: string) => RegExp(x)",
      "export const h = (x: string) => BigInt(x)",
      'export const i = Effect.die("no")',
      "export const j = (e: Effect.Effect<number, string>) => Effect.orDie(e)",
      "export const k = (x: string) => URL.parse(x)",
      "export const l = /a+/",
      "export const m = (x: string) => JSON.stringify(x)",
      "export const n = (x: string) => String(x)",
      "export const o = crash",
    ].join("\n")
    const found = lint({
      "blocks/command/block.ts": code,
      "blocks/command/helper.ts": code,
      "blocks/core/contract.ts": code,
      "blocks/command/block.test.ts": code,
      "blocks/command/View.tsx": code,
      "packages/core/src/x.ts": code,
    }).filter((f) => f.rule === "no-throw-in-blocks")
    expect(brief(found)).toEqual(
      ["blocks/command/block.ts", "blocks/command/helper.ts", "blocks/core/contract.ts"].flatMap(
        (file) =>
          [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((line) => `no-throw-in-blocks ${file}:${line}`),
      ),
    )
    expect(found[0]?.message).toStartWith("orDie ends the Effect with a defect")
    expect(found[1]?.message).toStartWith("JSON.parse throws on a bad value.")
    expect(found[2]?.message).toStartWith("URL throws on a bad value.")
    expect(found[9]?.message).toStartWith("die ends the Effect with a defect")
  })

  it("reports each global that throws on a bad value, called or constructed, and JSON.parse in each form", () => {
    const called = [
      "BigInt",
      "RegExp",
      "decodeURI",
      "decodeURIComponent",
      "encodeURI",
      "encodeURIComponent",
    ]
    const constructed = ["RegExp", "URL"]
    const probes: ReadonlyArray<readonly [use: string, line: string, name: string]> = [
      ...[...new Set([...called, ...THROWING_CALLS])].map(
        (name, i) => [`${name}()`, `export const c${i} = (x: string) => ${name}(x)`, name] as const,
      ),
      ...[...new Set([...constructed, ...THROWING_NEWS])].map(
        (name, i) =>
          [`new ${name}()`, `export const n${i} = (x: string) => new ${name}(x)`, name] as const,
      ),
      ["JSON.parse", "export const j = (x: string) => JSON.parse(x)", "JSON.parse"],
      ['JSON["parse"]', 'export const k = (x: string) => JSON["parse"](x)', "JSON.parse"],
      ["JSON?.parse", "export const o = (x: string) => JSON?.parse(x)", "JSON.parse"],
      ["{ parse } = JSON", "export const { parse } = JSON", "JSON.parse"],
      ["({ parse: p } = JSON)", "let p\n;({ parse: p } = JSON)", "JSON.parse"],
    ]
    const lines = probes.flatMap(([use, line]) => line.split("\n").map(() => use))
    const found = lint({
      "blocks/command/block.ts": probes.map(([, line]) => line).join("\n"),
    }).filter((f) => f.rule === "no-throw-in-blocks")
    expect(
      found.map((f) => {
        const use = lines[f.line - 1] ?? ""
        const name = probes.find(([probe]) => probe === use)?.[2]
        return f.message.startsWith(`${name} throws on a bad value.`) ? use : `${use}: ${f.message}`
      }),
    ).toEqual([
      ...called.map((name) => `${name}()`),
      ...constructed.map((name) => `new ${name}()`),
      "JSON.parse",
      'JSON["parse"]',
      "JSON?.parse",
      "{ parse } = JSON",
      "({ parse: p } = JSON)",
    ])
  })
})

describe("blocks-core-imports-only-effect", () => {
  it("reports any import in blocks/core but effect and its own files, and lets its tests import bun:test", () => {
    const found = lint({
      "blocks/core/contract.ts": [
        'import { Schema } from "effect"',
        'import type { Rpc } from "effect/rpc"',
        'import type { FormSpec } from "./form.ts"',
        'import path from "node:path"',
        'import type { ReactNode } from "react"',
        'import { parse } from "yaml"',
        'export * from "@runbooks/core/protocol"',
        'import { it } from "bun:test"',
        'export const x = () => import("zod")',
        'import { pipe } from "effectful"',
      ].join("\n"),
      "blocks/core/contract.test.ts": [
        'import { it } from "bun:test"',
        'import { Schema } from "effect"',
        'import path from "node:path"',
      ].join("\n"),
      "packages/core/src/a.ts": 'import { parse } from "yaml"\n',
    }).filter((f) => f.rule === "blocks-core-imports-only-effect")
    expect(brief(found)).toEqual([
      "blocks-core-imports-only-effect blocks/core/contract.test.ts:3",
      ...[4, 5, 6, 7, 8, 9, 10].map(
        (line) => `blocks-core-imports-only-effect blocks/core/contract.ts:${line}`,
      ),
    ])
    expect(found[1]?.message).toBe(
      "blocks/core imports node:path. The block contract imports only effect, so every block and every client can load it: write what it needs with effect, or keep it out of the contract.",
    )
  })
})

describe("no-import-meta-in-core-or-blocks", () => {
  it("reports import.meta, in any form, in the core's and the blocks' code, and not in their tests, other packages, or new.target", () => {
    const code = [
      'export const a = import.meta.require("node:fs")',
      'export const b = import.meta["require"]("node:os")',
      "export const { require: c } = import.meta",
      "export const d = import.meta.env.HOME",
      "export const e = import.meta.url",
      "export function F() { return new.target }",
    ].join("\n")
    const found = lint({
      "packages/core/src/a.ts": code,
      "blocks/core/a.ts": code,
      "blocks/command/block.ts": code,
      "blocks/command/helper.ts": code,
      "blocks/command/View.tsx": code,
      "packages/core/src/a.test.ts": code,
      "blocks/command/block.test.ts": code,
      "packages/platform-node/src/a.ts": code,
      "packages/cli/src/a.ts": code,
    }).filter((f) => f.rule === "no-import-meta-in-core-or-blocks")
    expect(brief(found)).toEqual(
      [
        "blocks/command/View.tsx",
        "blocks/command/block.ts",
        "blocks/command/helper.ts",
        "blocks/core/a.ts",
        "packages/core/src/a.ts",
      ].flatMap((file) =>
        [1, 2, 3, 4, 5].map((line) => `no-import-meta-in-core-or-blocks ${file}:${line}`),
      ),
    )
    expect(found.at(-1)?.message).toBe(
      "packages/core does no I/O, so it reads nothing from import.meta: under Bun, import.meta.require loads a module no import names, and import.meta.env is process.env. Import the module by name, and reach the OS and the environment through a service.",
    )
  })
})

describe("the packages that do no I/O", () => {
  it("are those the I/O imports of .oxlintrc.json cover, and those no-import-meta-in-core-or-blocks reports in", () => {
    const config = Bun.JSONC.parse(readFileSync(path.join(REPO, ".oxlintrc.json"), "utf8")) as {
      readonly overrides: ReadonlyArray<{
        readonly files: ReadonlyArray<string>
        readonly rules?: Readonly<Record<string, unknown>>
      }>
    }
    const covered = config.overrides
      .filter((override) =>
        JSON.stringify(override.rules?.["no-restricted-imports"] ?? "").includes("node:fs"),
      )
      .flatMap((override) => override.files.map((glob) => glob.replace(/\/\*\*$/, "")))
    const reported = Object.entries(PACKAGES)
      .filter(([, { dir }]) =>
        covered.some((prefix) => dir === prefix || dir.startsWith(`${prefix}/`)),
      )
      .map(([name]) => name)
      .sort()
    expect(reported.length).toBeGreaterThan(0)
    const files = Object.fromEntries(
      Object.entries(PACKAGES).map(([name, { dir }]) => [
        `${dir}/a.ts`,
        `export const ${name.replace(/\W/g, "_")} = import.meta.url\n`,
      ]),
    )
    const found = lint(files).filter((f) => f.rule === "no-import-meta-in-core-or-blocks")
    expect(
      Object.entries(PACKAGES)
        .filter(([, { dir }]) => found.some((f) => f.file === `${dir}/a.ts`))
        .map(([name]) => name)
        .sort(),
    ).toEqual(reported)
  })
})

describe("no-test-import-outside-tests", () => {
  const file = [
    'import a from "./zz.test"',
    'import "./zz.test.ts"',
    'export * from "./zz.test.tsx"',
    'export { b } from "./zz.spec"',
    'export const c = import("@runbooks/core/zz.test.js")',
  ]
  const code = [
    'import d from "@runbooks/core/test-utils/zz"',
    'import e from "../integration/zz.ts"',
    'import f from "./fixtures/zz.ts"',
    'import g from "./testdata/zz.ts"',
    'import { it } from "bun:test"',
    'import { test } from "@playwright/test"',
    'import { render } from "@testing-library/react"',
  ]
  const own = [
    'import h from "./latest"',
    'import i from "./zz.testing"',
    'import j from "./test-utilities/zz"',
  ]
  const text = [...file, ...code, ...own].join("\n")
  const reported = (files: ReadonlyArray<string>, lines: number) =>
    files.flatMap((name) =>
      Array.from({ length: lines }, (_, at) => `no-test-import-outside-tests ${name}:${at + 1}`),
    )
  const found = (files: ReadonlyArray<string>) =>
    lint(Object.fromEntries(files.map((name) => [name, text]))).filter(
      (f) => f.rule === "no-test-import-outside-tests",
    )

  it("reports an import of test code, in any form, in each package's own code and in the test support the lint checks", () => {
    const files = [
      "blocks/command/View.tsx",
      "blocks/command/block.ts",
      "blocks/core/a.ts",
      "packages/app-main/src/a.ts",
      "packages/app-renderer/src/a.tsx",
      "packages/cli/src/a.ts",
      "packages/core/src/a.ts",
      "packages/platform-node/src/a.ts",
      "packages/platform-node/src/test-utils/pluginStub.ts",
      "packages/ui/src/a.tsx",
    ]
    const all = found(files)
    expect(brief(all)).toEqual(reported(files, file.length + code.length))
    expect(all[0]?.message).toBe(
      "./zz.test is test code, which a program never loads. Move what both need into a file that is not a test's.",
    )
  })

  it("reports only an import of a test file in the tests' support, and nothing in a test or outside the packages", () => {
    const support = [
      "blocks/iframe/testdata/pages/app.js",
      "packages/app-renderer/src/fakeMain.ts",
      "packages/app-renderer/src/testDom.ts",
      "packages/cli/src/integration/a.ts",
      "packages/core/src/test-utils/a.ts",
    ]
    const others = ["blocks/command/View.test.tsx", "packages/core/src/a.test.ts", "scripts/a.ts"]
    expect(brief(found([...support, ...others]))).toEqual(reported(support, file.length))
  })
})

describe("die-outside-bug-in-runbooks", () => {
  it("reports a die in the core's and the layers' code, by member, import or key, and not in the owner, tests, test support or other packages", () => {
    const code = [
      'import { Cause, Deferred, Effect, Exit } from "effect"',
      'import { die as crash } from "effect/Effect"',
      'export const a = Effect.die(new Error("no"))',
      'export const b = Exit.die("no")',
      "export const { die } = Effect",
      'export const c = Effect.orDie(Effect.fail("no"))',
      'export const d = Effect.fail(new Error("no"))',
      "export const e = (d: Deferred.Deferred<void>) => Deferred.dieSync(d, () => 1)",
      'export const f = Effect.dieMessage("no")',
      'export const g = Effect["die"]("no")',
      "export const h = Effect[`dieSync`]",
      'export const i = Cause.makeDieReason("no")',
      'export const j = Effect.orDieWith(Effect.fail("no"), () => 1)',
      'export const { ["die"]: k } = Effect',
      'const key = "die"',
      "export const l = Effect[key]",
      "export const m = Effect.promise(() => Promise.resolve(1))",
      'export const n = Effect["promise"](() => Promise.resolve(1))',
      'import { promise as lift } from "effect/Effect"',
      "export const { promise } = Effect",
      "export const o = Effect.tryPromise(() => Promise.resolve(1))",
      "export const p = Promise.withResolvers<number>().promise",
      "export const q = (job: { promise: Promise<number> }) => job.promise",
      "export const { promise: settled } = Promise.withResolvers<number>()",
      'import { promise as made } from "x"',
      "export const r = [settled, made]",
    ].join("\n")
    const found = lint({
      "packages/core/src/engine/a.ts": code,
      "packages/platform-node/src/layers/a.ts": code,
      "packages/core/src/errors/bug.ts": code,
      "packages/core/src/engine/a.test.ts": code,
      "packages/core/src/test-utils/a.ts": code,
      "packages/platform-node/src/test-utils/a.ts": code,
      "packages/platform-node/src/test-utils/pluginStub.ts": code,
      "packages/platform-node/src/integration/a.ts": code,
      "packages/app-main/src/a.ts": code,
      "packages/cli/src/a.ts": code,
    }).filter((f) => f.rule === "die-outside-bug-in-runbooks")
    expect(brief(found)).toEqual(
      [
        "packages/core/src/engine/a.ts",
        "packages/platform-node/src/layers/a.ts",
        "packages/platform-node/src/test-utils/pluginStub.ts",
      ].flatMap((file) =>
        [2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 17, 18, 19, 20].map(
          (line) => `die-outside-bug-in-runbooks ${file}:${line}`,
        ),
      ),
    )
    expect(found[0]?.message).toContain(
      "die through bugInRunbooks (packages/core/src/errors/bug.ts), whose message says so",
    )
    const promised = found.find(({ line }) => line === 17)?.message ?? ""
    expect(promised).toContain("Effect.tryPromise")
    expect(promised).toContain("neverRejects (packages/core/src/errors/bug.ts)")
  })
})

describe("die-outside-bug-in-runbooks, through an Effect imported under another name", () => {
  it("reports Effect.promise reached through a namespace or an alias, and not tryPromise, another module's member, or test support", () => {
    const code = [
      'import * as E from "effect"',
      'import { Effect as X } from "effect"',
      'import * as Fx from "effect/Effect"',
      "export const a = E.Effect.promise(() => Promise.resolve(1))",
      'export const b = E.Effect["promise"](() => Promise.resolve(1))',
      "export const { promise: p2 } = E.Effect",
      "export const c = X.promise(() => Promise.resolve(1))",
      "export const { promise } = X",
      "export const d = Fx.promise(() => Promise.resolve(1))",
      "export const e = X.tryPromise(() => Promise.resolve(1))",
      "export const f = E.Exit.succeed(1)",
      "export const g = (Y: { promise: number }) => Y.promise",
    ].join("\n")
    const found = lint({
      "packages/core/src/engine/a.ts": code,
      "packages/core/src/test-utils/a.ts": code,
    }).filter((f) => f.rule === "die-outside-bug-in-runbooks")
    expect(brief(found)).toEqual(
      [4, 5, 6, 7, 8, 9].map(
        (line) => `die-outside-bug-in-runbooks packages/core/src/engine/a.ts:${line}`,
      ),
    )
  })
})

describe("die-outside-bug-in-runbooks, through a const that names Effect", () => {
  it("reports Effect.promise reached through a const holding Effect, or one holding that const, and not tryPromise", () => {
    const code = [
      'import { Effect } from "effect"',
      "const E = Effect",
      "export const a = E.promise(() => Promise.resolve(1))",
      "export const { promise } = E",
      "const F = E",
      "export const b = F.promise(() => Promise.resolve(1))",
      "export const c = E.tryPromise(() => Promise.resolve(1))",
    ].join("\n")
    const found = lint({ "packages/core/src/engine/b.ts": code }).filter(
      (f) => f.rule === "die-outside-bug-in-runbooks",
    )
    expect(brief(found)).toEqual(
      [3, 4, 6].map((line) => `die-outside-bug-in-runbooks packages/core/src/engine/b.ts:${line}`),
    )
  })
})

describe("no-focused-tests", () => {
  // Oxlint's own rule reads only the names a test framework's module exports, and misses `it` from bun:test.
  it("reports a test or describe focused with only, in bun's, Playwright's and Jest's forms, and not a comment, a string or another receiver", () => {
    const code = [
      'import { describe, it } from "bun:test"',
      'import { test } from "@playwright/test"',
      'it.only("a", () => {})',
      'test.only("b", () => {})',
      'describe.only("c", () => {})',
      'test.describe.only("d", () => {})',
      'test.describe.serial.only("e", () => {})',
      'test["only"]("f", () => {})',
      "export const g = it.only",
      "export const h = test.describe.parallel.only",
      '// it.only("i", () => {})',
      'export const j = "it.only(\\"j\\")"',
      "export const k = [1].only",
      "export const l = (suite: { only: () => void }) => suite.only()",
      'it("m", () => {})',
      'it.skip("n", () => {})',
      'test.describe("o", () => {})',
    ].join("\n")
    const found = lint({
      "packages/core/src/a.test.ts": code,
      "e2e/a.spec.ts": code,
      "baseline/gate/helper.ts": code,
    }).filter((f) => f.rule === "no-focused-tests")
    expect(brief(found)).toEqual(
      ["baseline/gate/helper.ts", "e2e/a.spec.ts", "packages/core/src/a.test.ts"].flatMap((file) =>
        [3, 4, 5, 6, 7, 8, 9, 10].map((line) => `no-focused-tests ${file}:${line}`),
      ),
    )
    expect(found[0]?.message).toContain("Remove `only`")
  })
})

describe("no-focused-tests, in Jest's fit and fdescribe", () => {
  it("reports fit, fdescribe and fdescribe.each once each, and not a member named fit or another name", () => {
    const code = [
      'fit("a", () => {})',
      'fdescribe("b", () => {})',
      'fdescribe.each([1])("c", () => {})',
      "export const d = { fit: 1 }.fit",
      "fit2()",
    ].join("\n")
    const found = lint({ "packages/core/src/a.test.ts": code }).filter(
      (f) => f.rule === "no-focused-tests",
    )
    expect(brief(found)).toEqual(
      [1, 2, 3].map((line) => `no-focused-tests packages/core/src/a.test.ts:${line}`),
    )
  })
})

describe("no-focused-tests, after a condition", () => {
  it("reports only after describe.if or it.skipIf, and not a test the condition alone keeps", () => {
    const code = [
      'import { describe, it } from "bun:test"',
      'describe.if(true).only("a", () => {})',
      'it.skipIf(false).only("b", () => {})',
      'describe.if(true)("c", () => {})',
    ].join("\n")
    const found = lint({ "packages/core/src/a.test.ts": code }).filter(
      (f) => f.rule === "no-focused-tests",
    )
    expect(brief(found)).toEqual(
      [2, 3].map((line) => `no-focused-tests packages/core/src/a.test.ts:${line}`),
    )
  })
})

describe("invisible-class-outside-owner", () => {
  const zeroWidth = [0x200b, 0x200d].map((code) => String.fromCodePoint(code))
  const arabicLetterMark = String.fromCodePoint(0x061c)
  const flagged = [
    "export const a = /\\p{Cf}/u",
    'export const b = new RegExp("[\\\\u202A-\\\\u202E]")',
    `export const c = /[${zeroWidth[0]}-${zeroWidth[1]}]/`,
    'export const d = new RegExp("\\\\p{Default_Ignorable_Code_Point}", "u")',
    "export const e = String.raw`\\p{Cf}`",
    "export const f = /\\p{Bidi_Control}/u",
    "export const g = /[\\u{200B}]/u",
    `export const h = /${arabicLetterMark}/`,
    `export const m = /[ -${String.fromCodePoint(0x2100)}]/`,
    `export const n = String.raw\`[${zeroWidth[1]}]\``,
    'export const o = RegExp("[\\\\u200b]")',
    `export const p = /[${String.fromCodePoint(0xfe00)}-${String.fromCodePoint(0xfe0f)}]/u`,
    "export const q = /[\\u{E0000}-\\u{E007F}]/u",
    ...[0xad, 0x34f, 0x115f].map(
      (code, at) => `export const r${at} = /${String.fromCodePoint(code)}/`,
    ),
    "export const s = /\\p{Variation_Selector}/u",
    "export const t = /\\p{VS}/u",
  ]
  const clean = [
    "export const i = /\\p{Cc}/u",
    `export const j = "${zeroWidth[0]}"`,
    "export const k = /\\\\u200B/",
    `export const l = /[^\\u0000-${String.fromCodePoint(0x5ff)}]/`,
    "export const u = /[\\u{10000}-\\u{10FFFF}]/gu",
    'export const v = new RegExp("\\\\u{FFFFFFFF}")',
  ]
  const code = [...flagged, ...clean].join("\n")

  it("reports a regex or regex source naming format, default-ignorable or bidi characters in the packages and the blocks, and not a control class, a string, an escaped backslash, tests, test support or the owners", () => {
    const owners = [
      "packages/core/src/document/invisible.ts",
      "packages/core/src/credential/rustDebug.ts",
      "packages/core/src/domain/git/git-folder.ts",
    ]
    const found = lint({
      "packages/core/src/x.ts": code,
      "blocks/command/x.ts": code,
      "packages/core/src/x.test.ts": code,
      "packages/core/src/test-utils/secretLeaks.ts": code,
      "packages/ui/src/test-utils/x.ts": code,
      "packages/ui/src/test-utils/test-dom.ts": code,
      ...Object.fromEntries(owners.map((owner) => [owner, code])),
    }).filter((f) => f.rule === "invisible-class-outside-owner")
    expect(brief(found)).toEqual(
      [
        "blocks/command/x.ts",
        "packages/core/src/x.ts",
        "packages/ui/src/test-utils/test-dom.ts",
      ].flatMap((file) =>
        flagged.map((_, at) => `invisible-class-outside-owner ${file}:${at + 1}`),
      ),
    )
  })

  it("reports git-folder.ts's own class at any other path", () => {
    const gitFolder = readFileSync(
      path.join(REPO, "packages/core/src/domain/git/git-folder.ts"),
      "utf8",
    )
    const found = lint({ "packages/core/src/domain/git/copy.ts": gitFolder }).filter(
      (f) => f.rule === "invisible-class-outside-owner",
    )
    expect(brief(found)).toEqual([
      "invisible-class-outside-owner packages/core/src/domain/git/copy.ts:5",
    ])
  })

  it("reports invisible.ts's own classes at any other path", () => {
    const invisible = readFileSync(
      path.join(REPO, "packages/core/src/document/invisible.ts"),
      "utf8",
    )
    const found = lint({ "packages/core/src/document/copy.ts": invisible }).filter(
      (f) => f.rule === "invisible-class-outside-owner",
    )
    expect(brief(found)).toEqual(
      [4, 7, 9, 19].map(
        (line) => `invisible-class-outside-owner packages/core/src/document/copy.ts:${line}`,
      ),
    )
  })
})

describe("no-throw-in-effect", () => {
  it("reports a throw of anything but bugInRunbooksError in a generator or in an Effect's sync or suspend, in the core and the layers, and not in a function the callback calls, a test or another package", () => {
    const code = [
      "export const a = Effect.sync(() => { throw new Error() })",
      "export const b = Effect.suspend(function () { if (x) throw new Error(); return y })",
      "export const c = Effect.gen(function* () { throw new Error() })",
      "export const d = Stream.suspend(() => { throw new Error() })",
      "export const e = Effect.sync(() => { throw bugInRunbooksError('x') })",
      "export const f = Effect.gen(function* () { throw bugInRunbooksError('x') })",
      "export const g = Effect.try({ try: () => { throw new Error() }, catch: (e) => e })",
      "export const h = Effect.sync(() => list.map(() => { throw new Error() }))",
      "export function i() { throw new Error() }",
    ].join("\n")
    const found = lint({
      "packages/core/src/a.ts": code,
      "packages/platform-node/src/layers/a.ts": code,
      "packages/core/src/errors/bug.ts": code,
      "packages/core/src/a.test.ts": code,
      "packages/core/src/test-utils/a.ts": code,
      "packages/app-main/src/a.ts": code,
    }).filter((f) => f.rule === "no-throw-in-effect")
    expect(brief(found)).toEqual(
      ["packages/core/src/a.ts", "packages/platform-node/src/layers/a.ts"].flatMap((file) =>
        [1, 2, 3, 4].map((line) => `no-throw-in-effect ${file}:${line}`),
      ),
    )
    expect(found[0]?.message).toBe(
      "A throw here ends the Effect with a defect, which a person reads as an unexpected error. Fail the Effect with a typed error, or, for a state the code rules out, throw bugInRunbooksError (packages/core/src/errors/bug.ts).",
    )
  })
})

describe("no-throw-in-effect, through a module imported under another name", () => {
  it("reports a throw in sync or suspend of Effect, Stream or Layer reached through an alias or a namespace, and not another module's", () => {
    const code = [
      'import * as fx from "effect"',
      'import { Effect as E, Stream as S, Layer as L, Option as O } from "effect"',
      'import * as Eff from "effect/Effect"',
      'import * as Str from "effect/Stream"',
      'import * as Lay from "effect/Layer"',
      "export const a = E.sync(() => { throw new Error() })",
      "export const b = S.suspend(() => { throw new Error() })",
      "export const c = L.sync(() => { throw new Error() })",
      "export const d = Eff.sync(() => { throw new Error() })",
      "export const e = Str.suspend(() => { throw new Error() })",
      "export const f = Lay.suspend(() => { throw new Error() })",
      "export const g = fx.Effect.sync(() => { throw new Error() })",
      "export const h = fx.Stream.suspend(() => { throw new Error() })",
      "export const i = fx.Layer.sync(() => { throw new Error() })",
      "export const j = O.sync(() => { throw new Error() })",
      "export const k = fx.Option.sync(() => { throw new Error() })",
      "export const l = E.try(() => { throw new Error() })",
    ].join("\n")
    const found = lint({ "packages/core/src/b.ts": code }).filter(
      (f) => f.rule === "no-throw-in-effect",
    )
    expect(brief(found)).toEqual(
      [6, 7, 8, 9, 10, 11, 12, 13, 14].map(
        (line) => `no-throw-in-effect packages/core/src/b.ts:${line}`,
      ),
    )
  })
})

describe("no-locale-order-in-core", () => {
  it("reports an order by the machine's language in the core and the contract, and not in the plan's list, a test or another package", () => {
    const code = [
      "export const a = (x: string, y: string) => x.localeCompare(y)",
      'export const b = (x: any, y: string) => x["localeCompare"](y)',
      "export const c = new Intl.Collator().compare",
      "export const d = (names: string[]) => names.sort()",
      "export const e = (x: string, y: string) => Order.String(x, y)",
    ].join("\n")
    const found = lint({
      "packages/core/src/a.ts": code,
      "blocks/core/a.ts": code,
      "packages/core/src/domain/plan/summary.ts": code,
      "packages/core/src/a.test.ts": code,
      "packages/app-renderer/src/a.ts": code,
      "blocks/git-clone/lookup.ts": code,
    }).filter((f) => f.rule === "no-locale-order-in-core")
    expect(brief(found)).toEqual(
      ["blocks/core/a.ts", "packages/core/src/a.ts"].flatMap((file) =>
        [1, 2, 3].map((line) => `no-locale-order-in-core ${file}:${line}`),
      ),
    )
  })
})

describe("held-value-revealed-outside-engine-values", () => {
  it("reports an import of reveal, by any form, but in the engine's four files, a test and an import of held.ts's other exports", () => {
    const code = [
      'import { reveal } from "./held.ts"',
      'import { reveal as shown } from "./held.ts"',
      'import * as held from "./held.ts"',
      'export { reveal } from "./held.ts"',
      'export * from "./held.ts"',
      'export const f = () => import("./held.ts")',
      'import { hold, visible, type Held } from "./held.ts"',
      'import { reveal as other } from "./other.ts"',
    ].join("\n")
    const found = lint({
      "packages/core/src/engine/viewData.ts": code,
      "packages/core/src/engine/form.ts": code,
      "packages/core/src/engine/linked.ts": code,
      "packages/core/src/engine/session.ts": code,
      "packages/core/src/engine/credentials.ts": code,
      "packages/core/src/engine/form.test.ts": code,
    }).filter((f) => f.rule === "held-value-revealed-outside-engine-values")
    expect(brief(found)).toEqual(
      [1, 2, 3, 4, 5, 6].map(
        (line) =>
          `held-value-revealed-outside-engine-values packages/core/src/engine/viewData.ts:${line}`,
      ),
    )
    expect(found[0]?.message).toStartWith(
      "reveal gives a sensitive value as it is. Only the engine",
    )
  })
})

describe("forge-cli-outside-owner", () => {
  it("reports each call that starts gh or glab, by name, path, array or shell line, anywhere in the packages but the owner", () => {
    const code = [
      'import * as cp from "node:child_process"',
      'export const a = (spawner: any) => spawner.spawn("gh", ["version"])',
      'export const b = () => cp.execFile("/opt/homebrew/bin/glab", ["version"])',
      'export const c = () => Bun.spawn(["env", "GH_HOST=x", "gh", "auth", "token"])',
      'export const d = () => cp.exec("glab auth status")',
      "export const e = () => $`gh auth token`",
      'export const f = (spawner: any) => spawner.spawn("ghostty", [])',
      'export const g = { command: "gh", args: ["version"] }',
      'export const h = (say: any) => say("run gh auth login")',
      'export const i = (labels: Map<string, string>) => labels.get("gh") ?? labels.has("glab")',
      'export const j = (labels: Map<string, string>) => labels.set("gh", "GitHub").delete("glab")',
      'export const k = (names: Set<string>) => names.add("gh")',
      'export const l = (get: any) => get("gh", ["version"])',
    ].join("\n")
    const found = lint({
      "packages/core/src/domain/github/auth.ts": code,
      "blocks/git-auth/block.ts": code,
      "packages/core/src/domain/vcs/forgeCli.ts": code,
      "packages/core/src/domain/github/auth.test.ts": code,
      "scripts/x.ts": code,
    }).filter((f) => f.rule === "forge-cli-outside-owner")
    expect(brief(found)).toEqual(
      ["blocks/git-auth/block.ts", "packages/core/src/domain/github/auth.ts"].flatMap((file) =>
        [2, 3, 4, 5, 6, 13].map((line) => `forge-cli-outside-owner ${file}:${line}`),
      ),
    )
    expect(found[0]?.message).toStartWith(
      "This call starts `gh`. Only packages/core/src/domain/vcs/",
    )
  })
})

describe("template-action-outside-owner", () => {
  it("reports a search of a text for a template's braces, in a pattern or a string method, and not a text that holds them, the owner, the app's own templates or a test", () => {
    const code = [
      "export const a = (text: string) => /\\{\\{(.*?)\\}\\}/.exec(text)",
      'export const b = (text: string) => new RegExp("\\\\{\\\\{").test(text)',
      'export const c = (text: string) => text.includes("{{")',
      "export const d = (text: string) => text.split(`}}`)",
      'export const e = (text: string) => text["replaceAll"]("{{", "x")',
      "export const f = (name: string) => `{{ .${name} }}`",
      'export const g = (text: string) => text.includes("{") || /[{}]/.test(text)',
      'export const h = (text: string) => text.replace("x", "{{")',
      "export const i = (text: string, name: string) => text.includes(`{{ .${name} }}`)",
      "export const j = (text: string, name: string) => text.includes(`.${name}`)",
    ].join("\n")
    const found = lint({
      "packages/core/src/a.ts": code,
      "blocks/template/block.ts": code,
      "packages/core/src/document/valueTemplate.ts": code,
      "packages/app-main/src/system/cliInstall.ts": code,
      "packages/core/src/a.test.ts": code,
    }).filter((f) => f.rule === "template-action-outside-owner")
    expect(brief(found)).toEqual(
      ["blocks/template/block.ts", "packages/core/src/a.ts"].flatMap((file) =>
        [1, 2, 3, 4, 5, 9].map((line) => `template-action-outside-owner ${file}:${line}`),
      ),
    )
    expect(found[0]?.message).toBe(
      "This looks for a template's braces in a text by hand. Only packages/core/src/document/valueTemplate.ts does: ask holdsAction, holdsBraces, actionSpans, escapedActions or outputNamed.",
    )
  })
})

describe("temporary-folder-outside-owner", () => {
  const RULE = "temporary-folder-outside-owner"
  const found = (files: Record<string, string>) => lint(files).filter(({ rule }) => rule === RULE)

  it("reports a call, an import, a taken-out name and an own version of what makes a temporary folder", () => {
    const makes = [
      'import { mkdtempSync } from "node:fs"',
      "export const a = (fs: any) => fs.mkdtemp",
      'export const b = (fs: any) => fs["mkdtempDisposable"]',
      "export const c = ({ mkdtemp }: any) => mkdtemp",
      "export const d = { mkdtemp: mkdtempSync }",
    ].join("\n")
    const files = ["packages/core/src/a.ts", "blocks/template/block.ts", "packages/cli/src/a.ts"]
    for (const file of files) {
      const reported = found({ [file]: makes })
      expect(brief(reported)).toEqual([1, 2, 3, 4, 5].map((line) => `${RULE} ${file}:${line}`))
      expect(reported[0]?.message).toStartWith("mkdtempSync makes a temporary folder")
      expect(reported[0]?.message).toContain(
        "Make it with temporaryFolder (packages/core/src/services/FileSystem.ts)",
      )
    }
  })

  it("reports the plain file system, and the git client over it, in the command and in a layer", () => {
    const FILES =
      'import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"\nexport const a = NodeFileSystemLive\n'
    const GIT =
      'import { GitCliClientLive } from "@runbooks/platform-node/layers/GitCliClient"\nexport const a = GitCliClientLive\n'
    const reported = found({
      "packages/cli/src/main.ts": FILES,
      "packages/cli/src/more.ts": GIT,
      "packages/platform-node/src/layers/Other.ts": FILES,
      "packages/platform-node/src/layers/All.ts":
        'import * as files from "./NodeFileSystem.ts"\nexport const a = files.NodeFileSystemLive\n',
      "packages/cli/src/atOnce.ts": FILES,
      "packages/cli/src/a.test.ts": FILES,
      "packages/platform-node/src/layers/GitCliClient.ts": FILES,
      "packages/platform-node/src/layers/GitHubHttpClient.ts": GIT,
      "packages/app-main/src/engine.ts": FILES + GIT.replaceAll(" a ", " b "),
    })
    expect(brief(reported).sort()).toEqual([
      `${RULE} packages/cli/src/main.ts:1`,
      `${RULE} packages/cli/src/more.ts:1`,
      `${RULE} packages/platform-node/src/layers/All.ts:2`,
      `${RULE} packages/platform-node/src/layers/Other.ts:1`,
    ])
    expect(reported[0]?.message).toContain("packages/cli/src/atOnce.ts doesn't list")
  })

  it("leaves each file that removes the folder itself, tests, their support and files outside the packages alone", () => {
    const makes = 'import { mkdtempSync } from "node:fs"\nexport const a = mkdtempSync\n'
    const owners = [
      "packages/core/src/services/FileSystem.ts",
      "packages/cli/src/atOnce.ts",
      "packages/cli/src/mcp.ts",
      "packages/app-main/src/system/cliInstall.ts",
      "packages/platform-node/src/layers/NodeFileSystem.ts",
      "packages/platform-node/src/layers/NodePluginProcess.ts",
    ]
    for (const owner of owners)
      expect(readFileSync(path.join(REPO, owner), "utf8")).toContain("mkdtemp")
    const others = [
      "packages/cli/src/a.test.ts",
      "packages/core/src/test-utils/a.ts",
      "scripts/a.ts",
    ]
    expect(found(Object.fromEntries([...owners, ...others].map((file) => [file, makes])))).toEqual(
      [],
    )
  })
})

describe("shell-quote-outside-owner", () => {
  it("reports a quote escaped for a shell by hand, in a string or a template, and not in blockEnv.ts or a test", () => {
    const code = [
      `export const a = (word: string) => "'" + word.replaceAll("'", "'\\\\''") + "'"`,
      "export const b = (word: string) => `${word}'\\\\''${word}`",
      `export const c = (word: string) => "'" + word + "'"`,
    ].join("\n")
    const found = lint({
      "packages/app-main/src/a.ts": code,
      "packages/core/src/domain/exec/blockEnv.ts": code,
      "packages/app-main/src/a.test.ts": code,
    }).filter((f) => f.rule === "shell-quote-outside-owner")
    expect(brief(found)).toEqual(
      [1, 2].map((line) => `shell-quote-outside-owner packages/app-main/src/a.ts:${line}`),
    )
  })
})

describe("import-outside-package-reads", () => {
  const found = (files: Record<string, string>) =>
    lint(files).filter((f) => f.rule === "import-outside-package-reads")

  it("reports an export its package doesn't list, and a package it lists nothing of, and nothing it lists, in each package", () => {
    const names = Object.keys(PACKAGES) as PackageName[]
    const files = names.map((name) => {
      const { dir, reads } = PACKAGES[name]
      const listed = Object.entries(reads).flatMap(([to, subs]) =>
        subs.map((sub) => (sub === "." ? `@runbooks/${to}` : `@runbooks/${to}/${sub}`)),
      )
      const others = names.map((to) => `@runbooks/${to}/zz`)
      const text = [...others, ...listed].map((spec) => `export type * from "${spec}"`).join("\n")
      return { file: `${dir}/zz.ts`, name, reads, text }
    })
    const all = found(Object.fromEntries(files.map(({ file, text }) => [file, text])))
    expect(brief(all).sort()).toEqual(
      files
        .flatMap(({ file }) =>
          names.map((_, at) => `import-outside-package-reads ${file}:${at + 1}`),
        )
        .sort(),
    )
    for (const { file, name, reads } of files)
      expect(all.filter((f) => f.file === file).map((f) => f.message.split(". ")[0])).toEqual(
        names.map((to) =>
          reads[to] === undefined
            ? `${name} may import nothing from ${to} by name: scripts/packages.ts lists what it reads of each package it may import.`
            : `${name} lists no @runbooks/${to}/zz among what it reads`,
        ),
      )
  })

  it("reports every form of an import, a package's name alone too, says the line to add, and leaves tests, their support and other modules alone", () => {
    const code = [
      'import { a } from "@runbooks/core/zz"',
      'import type { B } from "@runbooks/core"',
      'export { c } from "@runbooks/core/zz"',
      'export const d = () => import("@runbooks/core/zz")',
      'export type E = typeof import("@runbooks/core/zz")',
      'import { f } from "@runbooks/corex/zz"',
      'import { g } from "effect"',
      'import { h } from "./zz.ts"',
    ].join("\n")
    const all = found({
      "packages/cli/src/a.ts": code,
      "packages/cli/src/a.test.ts": code,
      "packages/cli/src/test-utils/a.ts": code,
      "packages/platform-node/src/test-utils/pluginStub.ts": code,
      "packages/app-renderer/src/testDom.ts": code,
      "blocks/command/testdata/a.ts": code,
      "scripts/a.ts": code,
    })
    expect(brief(all)).toEqual(
      ["packages/cli/src/a.ts", "packages/platform-node/src/test-utils/pluginStub.ts"].flatMap(
        (file) => [1, 2, 3, 4, 5].map((line) => `import-outside-package-reads ${file}:${line}`),
      ),
    )
    expect(all.slice(0, 2).map((f) => f.message)).toEqual([
      'cli lists no @runbooks/core/zz among what it reads. Import an export it reads already, or add "zz" under core in the reads of cli in scripts/packages.ts, where a reviewer sees what the package now depends on.',
      'cli lists no @runbooks/core among what it reads. Import an export it reads already, or add "." under core in the reads of cli in scripts/packages.ts, where a reviewer sees what the package now depends on.',
    ])
  })
})

describe("object-guard-outside-predicate", () => {
  it('reports typeof compared with "object", either way round, and not another type, the sandboxed preload\'s file or a test', () => {
    const code = [
      'export const a = (x: unknown) => typeof x === "object" && x !== null',
      'export const b = (x: unknown) => x !== null && "object" == typeof x',
      "export const c = (x: unknown) => typeof x !== `object`",
      'export const d = (x: unknown) => typeof x === "string"',
      'export const e = (x: { kind: string }) => x.kind === "object"',
      "export const f = (x: unknown) => Predicate.isObject(x)",
    ].join("\n")
    const found = lint({
      "packages/core/src/a.ts": code,
      "packages/app-renderer/src/a.tsx": code,
      "blocks/iframe/messages.ts": code,
      "packages/core/src/document/embedMessages.ts": code,
      "packages/core/src/a.test.ts": code,
      "packages/core/src/test-utils/a.ts": code,
      "scripts/a.ts": code,
    }).filter((f) => f.rule === "object-guard-outside-predicate")
    expect(brief(found)).toEqual(
      [
        "blocks/iframe/messages.ts",
        "packages/app-renderer/src/a.tsx",
        "packages/core/src/a.ts",
      ].flatMap((file) =>
        [1, 2, 3].map((line) => `object-guard-outside-predicate ${file}:${line}`),
      ),
    )
  })
})

describe("class-choice-names-every-class", () => {
  it("reports a block's class compared with one class, however it is read, and not a switch, another property, a name that is no class or a test", () => {
    const code = [
      'export const a = (b: any) => b.class === "task"',
      'export const b = (b: any) => "form" !== b?.block.class',
      'export const c = (b: any) => b["class"] == `credential`',
      'export const d = (blockClass: string) => blockClass !== "display"',
      'export const e = (b: any) => { switch (b.class) { case "task": return 1; default: return 2 } }',
      'export const f = (b: any) => b.kind === "task"',
      'export const g = (b: any) => b.class === "toolbar"',
      "export const h = (b: any, c: any) => b.class === c.class",
      'export const i = (b: any) => ifClass(b, "task")?.outputs',
    ].join("\n")
    const found = lint({
      "packages/app-renderer/src/a.tsx": code,
      "blocks/core/registry.ts": code,
      "packages/app-renderer/src/a.test.tsx": code,
      "packages/core/src/test-utils/a.ts": code,
      "scripts/a.ts": code,
    }).filter((f) => f.rule === "class-choice-names-every-class")
    expect(brief(found)).toEqual(
      ["blocks/core/registry.ts", "packages/app-renderer/src/a.tsx"].flatMap((file) =>
        [1, 2, 3, 4].map((line) => `class-choice-names-every-class ${file}:${line}`),
      ),
    )
  })

  it("reports an either-or that asks ifClass itself, and not one with nothing on a side, a member read, ??, a filter, an if with no else or a test", () => {
    const task = 'ifClass(b, "task")'
    const reported = [
      `export const a = (b: any) => ${task} !== undefined ? "run" : "submit"`,
      `export const b = (b: any) => ${task} === undefined ? "submit" : "run"`,
      `export const c = (b: any) => ${task} ? "run" : "submit"`,
      `export const d = (b: any) => !${task} ? "submit" : "run"`,
      `export const e = (b: any, more: any) => ${task} && more ? "run" : "submit"`,
      `export const f = (b: any, more: any) => more || (${task} !== undefined) ? "run" : "submit"`,
      `export const g = (b: any) => ${task} ? true : "submit"`,
      `export const h = (b: any) => ${task} ? "run" : run(b)`,
      `export function i(b: any) { if (${task}) return "run"; else return "submit" }`,
    ]
    const nothing = ["undefined", "null", "false", "[]", "{}"].flatMap((side, i) => [
      `export const j${i} = (b: any) => ${task} ? ${side} : "submit"`,
      `export const k${i} = (b: any) => ${task} ? "run" : ${side}`,
    ])
    const allowed = [
      ...nothing,
      `export const l = (b: any) => ${task}?.scripts !== undefined ? "run" : "submit"`,
      `export const m = (b: any) => ${task} ?? ifClass(b, "form")`,
      `export const n = (b: any) => (${task} ?? ifClass(b, "form")) ? "run" : "submit"`,
      `export const o = (blocks: any[]) => blocks.filter((b) => ${task} !== undefined)`,
      `export function p(b: any) { if (${task}) return "run"; return "submit" }`,
    ]
    const code = [...reported, ...allowed].join("\n")
    const found = lint({
      "packages/app-renderer/src/a.tsx": code,
      "packages/app-renderer/src/a.test.tsx": code,
    }).filter((f) => f.rule === "class-choice-names-every-class")
    expect(brief(found)).toEqual(
      reported.map(
        (_, i) => `class-choice-names-every-class packages/app-renderer/src/a.tsx:${i + 1}`,
      ),
    )
  })
})

describe("no-real-wait-in-unit-tests", () => {
  it("reports a unit test's timed wait, and not a loop that looks for a state", () => {
    const code = ["await Bun.sleep(5)", "while (!done()) await Bun.sleep(5)"].join("\n")
    const found = lint({ "packages/cli/src/a.test.ts": code }).filter(
      (f) => f.rule === "no-real-wait-in-unit-tests",
    )
    expect(brief(found)).toEqual(["no-real-wait-in-unit-tests packages/cli/src/a.test.ts:1"])
  })
})

describe("no-class-selector-in-unit-tests", () => {
  it("reports a test that finds a part by a class of the style sheets, and not one by a class they lack", () => {
    const code = ['box.querySelector(".card")', 'box.querySelector(".card-own")'].join("\n")
    const found = lint({
      "packages/app-renderer/src/plan.css": ".card { }\n",
      "packages/app-renderer/src/a.test.ts": code,
    }).filter((f) => f.rule === "no-class-selector-in-unit-tests")
    expect(brief(found)).toEqual([
      "no-class-selector-in-unit-tests packages/app-renderer/src/a.test.ts:1",
    ])
  })
})

describe(".oxlintrc.json", () => {
  const reported = (rule: string, files: Record<string, string>) =>
    diagnose(files, repoConfig()).filter((f) => f.rule === rule)

  const REACHES_THE_OS = [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "Bun",
    "process",
    "require",
    "module",
    "globalThis",
    "global",
    "self", // under Bun, self is globalThis
    "navigator",
    "localStorage",
    "sessionStorage",
    "indexedDB",
    "caches",
    "BroadcastChannel",
    "Worker",
    "SharedWorker",
  ]
  const REACHES_THE_PAGE = ["window", "document", "location"]
  const KEEPS_TIME = ["setTimeout", "setInterval", "setImmediate"]

  it("keeps the core, the contract and each non-view block file off every global that reaches the OS, the page or a timer, and a view or view hook off those that reach the OS", () => {
    const config = repoConfig()
    const all = [...REACHES_THE_OS, ...REACHES_THE_PAGE, ...KEEPS_TIME]
    const names = [...new Set([...all, ...deniedGlobals(config)])]
    const probe = names.map((name, i) => `export const g${i} = ${name}`).join("\n")
    const denies: Record<string, ReadonlyArray<string>> = {
      "packages/core/src/io.ts": all,
      "blocks/core/io.ts": all,
      "blocks/command/block.ts": all,
      "blocks/command/helper.ts": all,
      "blocks/command/View.tsx": REACHES_THE_OS,
      "blocks/command/useThing.ts": REACHES_THE_OS,
      "blocks/command/testdata/x/helper.ts": REACHES_THE_OS,
      "blocks/command/block.test.ts": REACHES_THE_OS,
      "packages/core/src/io.test.ts": [],
      "packages/platform-node/src/io.ts": [],
    }
    const why = (file: string, name: string) => {
      const block = file.startsWith("blocks/")
      if (KEEPS_TIME.includes(name))
        return `${block ? "A block" : "The core"} keeps time through Effect`
      return block
        ? "A block reaches the OS only through the services its run gets"
        : "The core does no I/O itself"
    }
    const found = diagnose(
      Object.fromEntries(Object.keys(denies).map((file) => [file, probe])),
      config,
    ).filter((f) => f.rule === "eslint(no-restricted-globals)")
    expect(
      Object.fromEntries(
        Object.keys(denies).map((file) => [
          file,
          found
            .filter((f) => f.file === file)
            .map((f) => {
              const name = names[f.line - 1] ?? ""
              return f.message.startsWith(`Unexpected use of '${name}'. ${why(file, name)}`)
                ? name
                : `${name}: ${f.message}`
            }),
        ]),
      ),
    ).toEqual(
      Object.fromEntries(
        Object.entries(denies).map(([file, denied]) => [
          file,
          names.filter((name) => denied.includes(name)),
        ]),
      ),
    )
  })

  it("refuses eval, the Function constructor and a string a timer would run, as errors, in the core's and the blocks' code and their tests, and not in the layers", () => {
    const code = [
      'export const a = eval("process")',
      'export const b = (0, eval)("Bun")',
      'export const c = new Function("return Bun")()',
      'export const d = Function("return process")()',
      'const later = "process.exit()"',
      "export const e = setTimeout(later, 1)",
    ].join("\n")
    const files = [
      "packages/core/src/a.ts",
      "packages/core/src/a.test.ts",
      "blocks/core/a.ts",
      "blocks/command/block.ts",
      "blocks/command/helper.ts",
      "blocks/command/View.tsx",
      "blocks/command/block.test.ts",
      "packages/platform-node/src/a.ts",
    ]
    const tsconfig = {
      compilerOptions: { strict: true, target: "ES2022", module: "ESNext", lib: ["ES2022", "DOM"] },
      include: ["**/*.ts", "**/*.tsx"],
    }
    const config = repoConfig()
    const { diagnostics } = JSON.parse(
      oxlint(
        {
          "tsconfig.json": JSON.stringify(tsconfig),
          ...Object.fromEntries(files.map((file) => [file, code])),
        },
        ["-f", "json"],
        { ...config, options: { ...config.options, typeAware: true } },
      ).output,
    ) as { diagnostics: ReadonlyArray<Diagnostic & { readonly severity: string }> }
    const EVAL = ["eslint(no-eval)", "eslint(no-new-func)", "typescript(no-implied-eval)"]
    // `oxlint .` exits 0 on a warning, so each must be an error.
    const errors = diagnostics
      .filter((d) => EVAL.includes(d.code) && d.severity === "error")
      .map((d) => `${d.code} ${d.filename}:${d.labels[0]?.span.line ?? 0}`)
      .sort()
    expect(errors).toEqual(
      files
        .slice(0, -1)
        .flatMap((file) => [
          `eslint(no-eval) ${file}:1`,
          `eslint(no-eval) ${file}:2`,
          `eslint(no-new-func) ${file}:3`,
          `eslint(no-new-func) ${file}:4`,
          `typescript(no-implied-eval) ${file}:3`,
          `typescript(no-implied-eval) ${file}:4`,
          `typescript(no-implied-eval) ${file}:6`,
        ])
        .sort(),
    )
  })

  it("keeps hand-written useMemo, useCallback and memo, and React's default and namespace imports, out of the window and the blocks, their tests too, and not ui", () => {
    const code = [
      'import { useMemo } from "react"',
      'import { useCallback as cb } from "react"',
      'import { memo } from "react"',
      'import React from "react"',
      'import * as R from "react"',
      'import { useState } from "react"',
      "export const x = [useMemo, cb, memo, React, R, useState]",
    ].join("\n")
    const files = {
      "packages/app-renderer/src/memo.tsx": code,
      "packages/app-renderer/src/memo.test.tsx": code,
      "blocks/command/View.tsx": code,
      "blocks/command/View.test.tsx": code,
      "packages/ui/src/memo.tsx": code,
    }
    const found = reported("eslint(no-restricted-imports)", files)
    expect(brief(found)).toEqual(
      Object.keys(files)
        .filter((file) => !file.startsWith("packages/ui/"))
        .sort()
        .flatMap((file) =>
          [1, 2, 3, 4, 5].map((line) => `eslint(no-restricted-imports) ${file}:${line}`),
        ),
    )
    expect(found.find(({ line }) => line === 5)?.message).toContain(
      "'useMemo, useCallback, memo, default' from 'react' is restricted",
    )
  })

  it("keeps the window and the blocks to one kind of dialog, AppModal, their tests too, and not ui, which draws it", () => {
    const code = [
      'import { Dialog } from "@runbooks/ui/dialog"',
      'import { DialogContent } from "@runbooks/ui/dialog"',
      'import { DialogPortal as Portal } from "@runbooks/ui/dialog"',
      'import { DialogOverlay } from "@runbooks/ui/dialog"',
      'import { DialogTrigger } from "@runbooks/ui/dialog"',
      'import * as D from "@runbooks/ui/dialog"',
      'import { Root } from "@radix-ui/react-dialog"',
      'import { DialogClose, DialogHeader, DialogTitle } from "@runbooks/ui/dialog"',
      'import { AppModal } from "@runbooks/ui/app-modal"',
      "export const x = [Dialog, DialogContent, Portal, DialogOverlay, DialogTrigger, D, Root]",
      "export const y = [DialogClose, DialogHeader, DialogTitle, AppModal]",
    ].join("\n")
    const files = {
      "packages/app-renderer/src/dialog.tsx": code,
      "packages/app-renderer/src/dialog.test.tsx": code,
      "blocks/command/View.tsx": code,
      "blocks/command/View.test.tsx": code,
      "packages/ui/src/modal.tsx": code,
    }
    const found = reported("eslint(no-restricted-imports)", files)
    expect(brief(found)).toEqual(
      Object.keys(files)
        .filter((file) => !file.startsWith("packages/ui/"))
        .sort()
        .flatMap((file) =>
          [1, 2, 3, 4, 5, 6, 7].map((line) => `eslint(no-restricted-imports) ${file}:${line}`),
        ),
    )
    expect(found.find(({ line }) => line === 1)?.message).toContain(
      "'Dialog' import from '@runbooks/ui/dialog' is restricted",
    )
  })

  it("keeps the window and the blocks to the kit's popover and menu, their tests too, and not ui, which draws them", () => {
    const code = [
      'import { Root } from "@radix-ui/react-popover"',
      'import * as Menu from "@radix-ui/react-dropdown-menu"',
      'import { Popover } from "@runbooks/ui/popover"',
      'import { DropdownMenu } from "@runbooks/ui/dropdown-menu"',
      "export const x = [Root, Menu, Popover, DropdownMenu]",
    ].join("\n")
    const files = {
      "packages/app-renderer/src/list.tsx": code,
      "packages/app-renderer/src/list.test.tsx": code,
      "blocks/command/View.tsx": code,
      "blocks/command/View.test.tsx": code,
      "packages/ui/src/list.tsx": code,
    }
    const found = reported("eslint(no-restricted-imports)", files)
    expect(brief(found)).toEqual(
      Object.keys(files)
        .filter((file) => !file.startsWith("packages/ui/"))
        .sort()
        .flatMap((file) => [1, 2].map((line) => `eslint(no-restricted-imports) ${file}:${line}`)),
    )
  })

  it("keeps the window, the blocks and the kit off the clipboard but through the kit's clipboard.ts, and not the window's tests", () => {
    const code = [
      "export const a = (text: string) => navigator.clipboard.writeText(text)",
      'export const b = (text: string) => navigator["clipboard"].writeText(text)',
      "export const c = (text: string) => navigator?.clipboard?.writeText(text)",
      "export const d = () => { const { clipboard } = navigator; return clipboard }",
      "export const e = (text: string) => window.navigator.clipboard.writeText(text)",
      'export const f = (text: string) => Reflect.get(navigator, "clipboard").writeText(text)',
      "export const g = () => Reflect.get(window.navigator, `clipboard`)",
      'export const h = () => Reflect.getOwnPropertyDescriptor(navigator, "clipboard")',
      'export const i = () => Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard")',
      'export const j = () => Reflect.get(navigator, "userAgent")',
      "export const k = (name: string) => Reflect.get(navigator, name)",
    ].join("\n")
    const files = {
      "packages/app-renderer/src/copy.tsx": code,
      "packages/app-renderer/src/copy.test.tsx": code,
      "blocks/command/View.tsx": code,
      "packages/ui/src/menu.tsx": code,
      "packages/ui/src/clipboard.ts": code,
    }
    const sources = [
      "blocks/command/View.tsx",
      "packages/app-renderer/src/copy.tsx",
      "packages/ui/src/menu.tsx",
    ]
    const members = reported("eslint(no-restricted-properties)", files)
    expect(brief(members)).toEqual(
      sources.flatMap((file) =>
        [1, 2, 3, 4, 5].map((line) => `eslint(no-restricted-properties) ${file}:${line}`),
      ),
    )
    expect(members.find(({ line }) => line === 1)?.message).toContain("'clipboard' is restricted")
    const calls = lint(files).filter((f) => f.rule === "clipboard-outside-owner")
    expect(brief(calls)).toEqual(
      sources.flatMap((file) =>
        [6, 7, 8, 9].map((line) => `clipboard-outside-owner ${file}:${line}`),
      ),
    )
    expect(calls[0]?.message).toContain("useCopyToClipboard")
  })

  it("keeps String.trim, trimStart and trimEnd out of the sign-in blocks a plugin serves and their fake, and not out of git's, served in process, or a test", () => {
    const code = [
      "export const a = (text: string) => text.trim()",
      "export const b = (text: string) => navigator.clipboard.writeText(text)",
      "export const c = (text: string) => text.trimStart()",
      "export const d = (text: string) => text.trimEnd()",
    ].join("\n")
    const files = {
      "blocks/aws-auth/block.ts": code,
      "blocks/new-auth/View.tsx": code,
      "blocks/aws-auth/block.test.ts": code,
      "blocks/aws-auth/View.test.tsx": code,
      "blocks/git-auth/block.ts": code,
      "blocks/command/block.ts": code,
      "packages/core/src/credential/fake.ts": code,
      "packages/core/src/credential/plugin.ts": code,
    }
    const found = reported("eslint(no-restricted-properties)", files)
    const at = (word: string) =>
      brief(found.filter(({ message }) => message.includes(`'${word}' is restricted`)))
    for (const [word, line] of [
      ["trim", 1],
      ["trimStart", 3],
      ["trimEnd", 4],
    ] as const)
      expect(at(word)).toEqual(
        [
          "blocks/aws-auth/block.ts",
          "blocks/new-auth/View.tsx",
          "packages/core/src/credential/fake.ts",
        ].map((file) => `eslint(no-restricted-properties) ${file}:${line}`),
      )
    expect(at("clipboard")).toContain("eslint(no-restricted-properties) blocks/aws-auth/block.ts:2")
    expect(at("clipboard")).toContain("eslint(no-restricted-properties) blocks/git-auth/block.ts:2")
  })

  it("keeps the core and the blocks from importing process, module or bun, and not their tests", () => {
    const imports = [
      'import { env } from "node:process"',
      'import { createRequire } from "module"',
      'import { file } from "bun"',
      'import { Database } from "bun:sqlite"',
      "export const x = [env, createRequire, file, Database]",
    ].join("\n")
    const found = reported("eslint(no-restricted-imports)", {
      "packages/core/src/imports.ts": imports,
      "blocks/command/block.ts": imports,
      "packages/core/src/imports.test.ts": imports,
      "packages/platform-node/src/imports.ts": imports,
    })
    expect(brief(found)).toEqual(
      ["blocks/command/block.ts", "packages/core/src/imports.ts"].flatMap((file) =>
        [1, 2, 3, 4].map((line) => `eslint(no-restricted-imports) ${file}:${line}`),
      ),
    )
  })

  it("keeps Electron out of every package but app-main", () => {
    const electron = 'import { app } from "electron"\nexport const a = app\n'
    const owner = `${PACKAGES["app-main"].dir}/src/main.ts`
    const files = Object.fromEntries(
      Object.entries(PACKAGES).map(([name, { dir }]) => [
        name === "app-main" ? owner : `${dir}/src/electron.ts`,
        electron,
      ]),
    )
    const found = reported("eslint(no-restricted-imports)", files)
    expect(brief(found)).toEqual(
      Object.keys(files)
        .filter((file) => file !== owner)
        .sort()
        .map((file) => `eslint(no-restricted-imports) ${file}:1`),
    )
  })

  it("keeps app-main's files to Electron's types but main.ts, preload.ts, embedPreload.ts and system/applicationMenu.ts, and not its tests", () => {
    const code = [
      'import { app } from "electron"',
      'import { type Menu, dialog } from "electron"',
      'import { autoUpdater } from "electron-updater"',
      'import { ipcMain } from "electron/main"',
      'export { shell } from "electron"',
      'export const a = () => import("electron")',
      'import type { App } from "electron"',
      'import { type BrowserWindow } from "electron"',
      'import type { UpdateInfo } from "electron-updater"',
      'import type { IpcMain } from "electron/main"',
      "export const b = [app, dialog, autoUpdater, ipcMain]",
    ].join("\n")
    const owners = ["main.ts", "preload.ts", "embedPreload.ts", "system/applicationMenu.ts"]
    const files = {
      "packages/app-main/src/x.ts": code,
      "packages/app-main/src/system/x.ts": code,
      "packages/app-main/src/x.test.ts": code,
      ...Object.fromEntries(owners.map((owner) => [`packages/app-main/src/${owner}`, code])),
    }
    expect(brief(reported("eslint(no-restricted-imports)", files))).toEqual(
      ["packages/app-main/src/system/x.ts", "packages/app-main/src/x.ts"].flatMap((file) =>
        [1, 2, 3, 4, 5, 6].map((line) => `eslint(no-restricted-imports) ${file}:${line}`),
      ),
    )
  })

  it("keeps every import out of bridge.ts, dropped.ts and devServerNonce.ts, and not out of app-main's other files", () => {
    const code = [
      'import { a } from "./a"',
      'import { Effect } from "effect"',
      'import { join } from "node:path"',
      'import "./side"',
      'export * from "./star"',
      'export const b = () => import("./lazy")',
      'import type { C } from "./types"',
      "export const d = [a, Effect, join]",
    ].join("\n")
    const bare = ["bridge.ts", "dropped.ts", "devServerNonce.ts"].map(
      (file) => `packages/app-main/src/${file}`,
    )
    const files = {
      ...Object.fromEntries(bare.map((file) => [file, code])),
      "packages/app-main/src/other.ts": code,
    }
    expect(brief(reported("eslint(no-restricted-imports)", files))).toEqual(
      [...bare]
        .sort()
        .flatMap((file) =>
          [1, 2, 3, 4, 5, 6, 7].map((line) => `eslint(no-restricted-imports) ${file}:${line}`),
        ),
    )
  })

  it("keeps the process, by Node's or Bun's API, out of the CLI's code but main.ts, and its tests, and Electron out of all of it; globalThis.process is not seen", () => {
    const code = [
      'import { argv } from "node:process"',
      'import proc from "process"',
      'import { app } from "electron"',
      'import { env } from "bun"',
      "export const a = process.cwd()",
      'export const b = Bun.env["HOME"]',
      "export const c = Bun.argv.length",
      "export const d = Bun.stdin",
      "export const e = [argv, proc, app, env]",
    ].join("\n")
    const files = {
      "packages/cli/src/x.ts": code,
      "packages/cli/src/main.ts": code,
      "packages/cli/src/x.test.ts": code,
    }
    expect(brief(reported("eslint(no-restricted-imports)", files))).toEqual([
      "eslint(no-restricted-imports) packages/cli/src/main.ts:3",
      "eslint(no-restricted-imports) packages/cli/src/x.test.ts:3",
      ...[1, 2, 3, 4].map((line) => `eslint(no-restricted-imports) packages/cli/src/x.ts:${line}`),
    ])
    expect(brief(reported("eslint(no-restricted-globals)", files))).toEqual(
      [5, 6, 7, 8].map((line) => `eslint(no-restricted-globals) packages/cli/src/x.ts:${line}`),
    )
  })

  it("keeps stdout, by the process, Bun or Effect's Console, to the CLI, its environment, the fixtures that speak to the app and tests, and console to error and warn in the packages, the blocks and their tests, but the fixture that runs the preview parser; writeSync(1), a console method taken out of console or node:console, globalThis.process.stdout and Bun.write to /dev/stdout are not seen", () => {
    const code = [
      'export const a = () => console.log("a")',
      'export const b = () => console.info("b")',
      'export const c = () => console.debug("c")',
      'export const d = () => console.error("d")',
      'export const e = () => console.warn("e")',
      'export const f = () => process.stdout.write("f")',
      'export const g = () => process.stderr.write("g")',
      "export const { stdout } = process",
      'export const h = () => Bun.write(Bun.stdout, "h")',
      'export const i = Console.log("i")',
      'export const j = Console.info("j")',
      'export const k = Console.debug("k")',
      'export const l = Console.error("l")',
      'import { Console } from "effect"',
      'import { stdout as out } from "node:process"',
      'import { stdout as out2 } from "process"',
      "export const m = [out, out2]",
      ...[
        "table([1])",
        "dir({})",
        "dirxml({})",
        "group()",
        'withGroup(Effect.void, { label: "g" })',
        'time("t")',
        'timeLog("t")',
        'withTime(Effect.void, "t")',
        'count("c")',
        'trace("x")',
      ].map((call, at) => `export const n${at} = Console.${call}`),
      'import { Effect } from "effect"',
      'import { log } from "effect/Console"',
      'import * as EC from "effect/Console"',
      'import { error } from "effect/Console"',
      "export const o = [log, EC, error]",
    ].join("\n")
    const CONSOLE = [1, 2, 3]
    const STDOUT = [6, 8, 9]
    const EFFECT_CONSOLE = [10, 11, 12, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]
    const IMPORTED = [15, 16]
    const CONSOLE_IMPORTED = [...IMPORTED, 29, 30]
    const expected: Record<
      string,
      {
        readonly console: ReadonlyArray<number>
        readonly properties: ReadonlyArray<number>
        readonly imports: ReadonlyArray<number>
      }
    > = {
      "packages/platform-node/src/layers/out.ts": {
        console: CONSOLE,
        properties: [...STDOUT, ...EFFECT_CONSOLE],
        imports: CONSOLE_IMPORTED,
      },
      "packages/app-main/src/out.ts": {
        console: CONSOLE,
        properties: [...STDOUT, ...EFFECT_CONSOLE],
        imports: CONSOLE_IMPORTED,
      },
      "packages/app-main/src/main.ts": {
        console: CONSOLE,
        properties: [...STDOUT, ...EFFECT_CONSOLE],
        imports: CONSOLE_IMPORTED,
      },
      "packages/cli/src/out.ts": { console: CONSOLE, properties: STDOUT, imports: IMPORTED },
      "packages/platform-node/src/test-utils/out.ts": {
        console: CONSOLE,
        properties: [...STDOUT, ...EFFECT_CONSOLE],
        imports: CONSOLE_IMPORTED,
      },
      "packages/platform-node/src/test-utils/previewParserUnderNode.ts": {
        console: [],
        properties: [...STDOUT, ...EFFECT_CONSOLE],
        imports: CONSOLE_IMPORTED,
      },
      "packages/platform-node/src/test-utils/credentialFake.ts": {
        console: CONSOLE,
        properties: [],
        imports: [],
      },
      "packages/platform-node/src/test-utils/pluginStub.ts": {
        console: CONSOLE,
        properties: [],
        imports: [],
      },
      "packages/platform-node/src/layers/NodeCliEnvironment.ts": {
        console: CONSOLE,
        properties: [],
        imports: [],
      },
      "packages/cli/src/main.ts": { console: CONSOLE, properties: [], imports: [] },
      "packages/platform-node/src/layers/out.test.ts": {
        console: CONSOLE,
        properties: [],
        imports: [],
      },
      "blocks/command/out.ts": { console: CONSOLE, properties: [], imports: IMPORTED },
      "packages/core/src/out.ts": { console: CONSOLE, properties: [], imports: IMPORTED },
    }
    const files = Object.fromEntries(Object.keys(expected).map((file) => [file, code]))
    const of = (rule: string, pick: (lines: (typeof expected)[string]) => ReadonlyArray<number>) =>
      Object.keys(expected)
        .sort()
        .flatMap((file) => pick(expected[file]!).map((line) => `${rule} ${file}:${line}`))
    expect(brief(reported("eslint(no-console)", files))).toEqual(
      of("eslint(no-console)", (lines) => lines.console),
    )
    expect(brief(reported("eslint(no-restricted-properties)", files))).toEqual(
      of("eslint(no-restricted-properties)", (lines) => lines.properties),
    )
    expect(brief(reported("eslint(no-restricted-imports)", files))).toEqual(
      of("eslint(no-restricted-imports)", (lines) => lines.imports),
    )
  })

  it("keeps @runbooks/ui/test-dom to tests and the window's testDom.ts", () => {
    const code = [
      'import { page } from "@runbooks/ui/test-dom"',
      'export { page as other } from "@runbooks/ui/test-dom"',
      "export const a = page",
    ].join("\n")
    const refused = [
      "packages/app-renderer/src/x.tsx",
      "packages/app-renderer/src/test-utils/x.ts",
      "blocks/admonition/x.ts",
      "packages/ui/src/x.tsx",
      "packages/core/src/x.ts",
    ]
    const files = Object.fromEntries(
      [
        ...refused,
        "packages/app-renderer/src/testDom.ts",
        "packages/app-renderer/src/x.test.tsx",
        "packages/ui/src/list-place.test.ts",
      ].map((file) => [file, code]),
    )
    expect(brief(reported("eslint(no-restricted-imports)", files))).toEqual(
      [...refused]
        .sort()
        .flatMap((file) => [1, 2].map((line) => `eslint(no-restricted-imports) ${file}:${line}`)),
    )
  })

  it("keeps the test DOM out of the window and the kit by a relative path too, and not out of their tests or the window's testDom.ts", () => {
    const window = [
      'import a from "../testDom.ts"',
      'import b from "./test-utils/test-dom.ts"',
      'import c from "../../../ui/src/test-utils/test-dom.ts"',
      'export { d } from "../testDom"',
      "export const e = [a, b, c]",
    ].join("\n")
    const kit = [
      'import a from "./test-utils/test-dom.ts"',
      'import b from "./testDom"',
      "export const c = [a, b]",
    ].join("\n")
    const files = {
      "packages/app-renderer/src/plan/x.tsx": window,
      "packages/app-renderer/src/plan/x.test.tsx": window,
      "packages/app-renderer/src/testDom.ts": window,
      "packages/ui/src/x.tsx": kit,
      "packages/ui/src/x.test.tsx": kit,
    }
    expect(brief(reported("eslint(no-restricted-imports)", files))).toEqual([
      ...[1, 2, 3, 4].map(
        (line) => `eslint(no-restricted-imports) packages/app-renderer/src/plan/x.tsx:${line}`,
      ),
      ...[1, 2].map((line) => `eslint(no-restricted-imports) packages/ui/src/x.tsx:${line}`),
    ])
  })

  it("keeps the window and the blocks off execCommand's copy, cut and paste, and not another command, the kit's clipboard.ts, tests or the core", () => {
    const code = [
      'export const a = () => document.execCommand("copy")',
      'export const b = () => window.document.execCommand("cut")',
      'export const c = (doc: Document) => doc["execCommand"]("Paste")',
      "export const d = () => document.execCommand(`copy`)",
      'export const e = () => document.execCommand("bold")',
      "export const f = (command: string) => document.execCommand(command)",
    ].join("\n")
    const found = lint({
      "packages/app-renderer/src/exec.tsx": code,
      "blocks/command/View.tsx": code,
      "packages/ui/src/clipboard.ts": code,
      "packages/app-renderer/src/exec.test.tsx": code,
      "packages/core/src/exec.ts": code,
    }).filter((f) => f.rule === "clipboard-outside-owner")
    expect(brief(found)).toEqual(
      ["blocks/command/View.tsx", "packages/app-renderer/src/exec.tsx"].flatMap((file) =>
        [1, 2, 3, 4].map((line) => `clipboard-outside-owner ${file}:${line}`),
      ),
    )
  })
})

describe("the plugin", () => {
  it("has every rule on in .oxlintrc.json, as an error", () => {
    const config = JSON.parse(readFileSync(path.join(REPO, ".oxlintrc.json"), "utf8")) as {
      readonly rules: Record<string, unknown>
    }
    const rules = Object.keys(plugin.rules)
    expect(rules).toEqual(RULES)
    expect(rules.map((rule) => config.rules[`runbooks/${rule}`])).toEqual(rules.map(() => "error"))
  })
})

describe("git-provider-choice-names-every-provider", () => {
  const RULE = "git-provider-choice-names-every-provider"

  it("reports a comparison with each provider's id, however it is written, and a switch that leaves one out, and no switch that names all, record, other word or test", () => {
    const ids = [...GIT_PROVIDER_IDS]
    const [first] = ids
    const reported = [
      ...ids.map((id, i) => `export const a${i} = (p: string) => p === "${id}"`),
      ...ids.map((id, i) => `export const b${i} = (p: any) => "${id}" !== p?.provider`),
      `export const c = (p: string) => p == \`${first}\``,
      `export const d = (all: string[]) => all.includes("${first}")`,
      `export const e = (all: string[]) => all.indexOf("${first}")`,
      `export function f(p: string) { switch (p) { case "${first}": return 1; default: return 2 } }`,
    ]
    const every = ids.map((id) => `case "${id}":`).join(" ")
    const allowed = [
      `export function g(p: string) { switch (p) { ${every} return 1 } return 2 }`,
      `export const h = (p: "${first}") => ({ ${first}: 1 })[p]`,
      `export const i = (p: string) => p === "${first}.com" || p.startsWith("${first}")`,
      `export const j = () => normalize("${first}")`,
    ]
    const code = [...reported, ...allowed].join("\n")
    const found = lint({
      "blocks/git-clone/a.ts": code,
      "blocks/git-clone/a.test.ts": code,
      "scripts/a.ts": code,
    }).filter((finding) => finding.rule === RULE)
    expect(brief(found)).toEqual(reported.map((_, i) => `${RULE} blocks/git-clone/a.ts:${i + 1}`))
  })
})
