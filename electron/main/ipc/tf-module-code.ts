/**
 * IPC handler for a <TfModule> block's code: the code the runbook's template
 * renders with the block's inputs to use the module, written to the
 * repository's checkout when the block generates it.
 */
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { ipcMain } from "electron"
import { runtime } from "./runtime.ts"
import { validateRunbookRepoPath, validateSessionPath } from "./path-guard.ts"
import { moduleDir } from "./tf-module-source.ts"
import { BoilerplateRenderer } from "../../../src/services/BoilerplateRenderer.ts"
import { TfModuleError } from "../../../src/errors/index.ts"
import { describeFailure } from "./ipc-error.ts"
import { isRemoteSource } from "../../../src/remote-source.ts"
import { filesAtBase } from "../../../src/domain/tf-module/repoFiles.ts"
import {
  localModuleSource,
  remoteModuleSource,
} from "../../../src/domain/tf-module/pinnedSource.ts"
import { alignAttributes, isHclFile } from "../../../src/domain/tf-module/hclFormat.ts"
import { inputsHcl, type InputDefault } from "../../../src/domain/tf-module/inputsHcl.ts"
import { loadModule } from "../../../src/domain/tf-module/load.ts"
import {
  ancestorsOf,
  hasRootHcl,
  placeUnit,
  repoFolder,
  ROOT_HCL,
  toolFor,
  unitFolder,
  type CodeTool,
  type UnitFile,
} from "../../../src/domain/tf-module/unit.ts"
import type {
  TfModuleCode,
  TfModuleCodeRef,
  TfModuleGenerated,
  TfModuleGenerateRequest,
  TfModuleRenderRequest,
  TfModuleRepo,
} from "../../shared/channels.ts"

export const fail = (message: string) => new TfModuleError({ message })

/**
 * What a template renders with: each input by its name, the same inputs as
 * one map in `Inputs`, `InputsHcl`, the inputs the code sets written as HCL,
 * so one template can write any module's inputs without encoding a value,
 * and `ModuleSource`, where the code finds the module.
 */
export const templateVariables = (
  values: Record<string, unknown>,
  inputs: readonly InputDefault[],
  moduleSource: string,
): Record<string, unknown> => ({
  ...values,
  Inputs: values,
  InputsHcl: inputsHcl(values, inputs),
  ModuleSource: moduleSource,
})

/**
 * The runbook's template rendered with templateVariables; its files by path
 * in the code's folder.
 */
export const renderTemplate = (
  template: string,
  values: Record<string, unknown>,
  inputs: readonly InputDefault[],
  moduleSource: string,
) =>
  Effect.gen(function* () {
    if (isRemoteSource(template)) {
      return yield* fail(
        "Reading a template from a URL isn't supported yet. Use a folder beside the runbook.",
      )
    }
    const templateDir = yield* validateRunbookRepoPath(template)
    const hasTemplate = yield* Effect.promise(() =>
      fs.stat(templateDir).then(
        (stat) => stat.isDirectory(),
        () => false,
      ),
    )
    if (!hasTemplate) {
      return yield* fail(
        `There's no template folder at "${template}". The template prop names a Boilerplate template beside the runbook, for the code that uses the module.`,
      )
    }
    const renderer = yield* BoilerplateRenderer
    return yield* Effect.acquireUseRelease(
      Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "runbooks-tf-module-"))),
      (tmp) =>
        Effect.gen(function* () {
          yield* renderer.renderTemplate(
            templateDir,
            tmp,
            templateVariables(values, inputs, moduleSource),
          )
          const files = yield* Effect.promise(() => readTree(tmp))
          return files.map((file) =>
            isHclFile(file.path) ? { ...file, content: alignAttributes(file.content) } : file,
          )
        }),
      (tmp) => Effect.promise(() => fs.rm(tmp, { recursive: true, force: true })),
    )
  })

/** The code in the block's workspace, in its folder there, beside a root.hcl for a Terragrunt unit. */
export const inWorkspaceTree = (blockId: string, files: readonly UnitFile[], tool: CodeTool) => {
  const unit = unitFolder(blockId)
  const placed = files.map((file) => ({ ...file, path: `${unit}/${file.path}` }))
  return tool === "terragrunt" ? [{ path: "root.hcl", content: ROOT_HCL }, ...placed] : placed
}

/** The block's code for its workspace, pointing at the module's folder. */
export const renderUnit = (
  ref: TfModuleCodeRef,
  blockId: string,
  values: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const dir = yield* moduleDir(ref.source)
    const { variables } = yield* loadModule(dir)
    const files = yield* renderTemplate(ref.template, values, variables, dir)
    const tool = toolFor(files)
    return { files: inWorkspaceTree(blockId, files, tool), tool }
  })

/**
 * What the repository holds where the unit lands: the files the unit would
 * write, and the files in each folder above it. Read from the base branch's
 * commit, so the unit shows as added until it's merged even after a plan
 * writes it to the checkout. Without a checkout, there are none.
 */
const existingFiles = (repo: TfModuleRepo, folder: string, rendered: readonly UnitFile[]) =>
  Effect.gen(function* () {
    if (!repo.worktreePath) return new Map<string, string>()
    const worktree = yield* validateSessionPath(repo.worktreePath)
    return yield* filesAtBase(
      worktree,
      repo.baseBranch,
      ancestorsOf(folder),
      rendered.map((file) => `${folder}/${file.path}`),
    )
  })

/**
 * The block's code as it lands in the repository: in its folder there,
 * pointing at a release of the module, among the files the repository
 * already holds around it.
 */
export const renderInRepo = (
  ref: TfModuleCodeRef,
  values: Record<string, unknown>,
  repo: TfModuleRepo,
) =>
  Effect.gen(function* () {
    const dir = yield* moduleDir(ref.source)
    // Code in a repository fetches the module itself, so it needs a release of it.
    const source = isRemoteSource(ref.source)
      ? yield* remoteModuleSource(ref.source, dir)
      : yield* localModuleSource(dir)
    const folder = yield* Effect.try({
      try: () => repoFolder(repo.path),
      catch: (cause) => fail(describeFailure(cause)),
    })
    const { variables } = yield* loadModule(dir)
    const rendered = yield* renderTemplate(ref.template, values, variables, source)
    const tool = toolFor(rendered)
    const placed = placeUnit(folder, rendered, yield* existingFiles(repo, folder, rendered))
    // The .hcl files above are context only for a Terragrunt unit, which may include them.
    const files = tool === "terragrunt" ? placed : placed.filter((f) => f.status !== "context")
    return {
      kind: "repo",
      tool,
      folder,
      files,
      rootHcl: hasRootHcl(files),
      source,
    } satisfies TfModuleCode
  })

/** The block's code, in the repository when it has one, otherwise in its workspace. */
export const renderCode = (request: TfModuleRenderRequest) =>
  request.repo
    ? renderInRepo(request, request.values, request.repo)
    : Effect.map(renderUnit(request, request.blockId, request.values), (code): TfModuleCode => ({
        kind: "workspace",
        ...code,
      }))

/**
 * Writes the block's unit to its folder in the repository's checkout: the
 * code the Code tab shows there, pointing at the module's pinned source, in
 * place of what the last generate wrote (see replaceFiles). Returns the code
 * and the paths it wrote, relative to the checkout.
 */
export const writeUnit = (
  ref: TfModuleCodeRef,
  values: Record<string, unknown>,
  repo: TfModuleRepo,
  worktree: string,
  replaces: readonly string[] = [],
) =>
  Effect.gen(function* () {
    const code = yield* renderInRepo(ref, values, { ...repo, worktreePath: worktree })
    // A replaced file the base branch has was only overwritten, so it gets its
    // base content back rather than being deleted.
    const atBase = yield* filesAtBase(worktree, repo.baseBranch, [], replaces)
    const written = yield* replaceFiles(worktree, code.folder, unitFilesOf(code), replaces, atBase)
    return { code, written }
  })

/**
 * Writes `files` to `folder` in the checkout after removing the files in
 * `replaces`, the ones the last generate wrote, so the checkout holds only
 * the new code: an edit to a generated file is replaced too, and a rename
 * that changes only letter case takes effect on a case-insensitive disk,
 * where the old and new paths name the same file. A replaced file in
 * `atBase`, one the base branch has, gets that content back instead of being
 * removed. Returns the paths written, relative to the checkout.
 */
export const replaceFiles = (
  worktree: string,
  folder: string,
  files: readonly UnitFile[],
  replaces: readonly string[],
  atBase: ReadonlyMap<string, string> = new Map(),
) =>
  Effect.gen(function* () {
    const written = files.map((file) => `${folder}/${file.path}`)
    yield* Effect.tryPromise({
      try: () => removeWrittenFiles(worktree, replaces, foldersOf(written), atBase),
      catch: (cause) => fail(`Couldn't remove the old code: ${describeFailure(cause)}`),
    })
    yield* writeFiles(path.join(worktree, folder), files, worktree)
    return written
  })

/** Every folder that holds one of `files`, by its path relative to the checkout, ancestors included. */
const foldersOf = (files: readonly string[]) =>
  new Set(
    files.flatMap((file) => {
      const parts = file.split("/").slice(0, -1)
      return parts.map((_, i) => parts.slice(0, i + 1).join("/"))
    }),
  )

/**
 * Fails when any folder or file from `base` down to `target` is a symbolic
 * link: a clone can carry one, and writing or removing through it would
 * reach a file outside the unit's folder, or outside the clone.
 */
async function refuseSymlinks(base: string, target: string): Promise<void> {
  const parts = path.relative(base, target).split(path.sep)
  let at = base
  for (const part of parts) {
    at = path.join(at, part)
    const stat = await fs.lstat(at).catch(() => undefined)
    if (stat === undefined) return
    if (stat.isSymbolicLink()) {
      throw new Error(
        `${path.relative(base, at)} is a symbolic link, so Runbooks won't write through it.`,
      )
    }
  }
}

/** What a plan leaves in a unit's folder, removed with the unit when it moves. */
const PLAN_LEFTOVERS = new Set([".terraform.lock.hcl", ".terraform", ".terragrunt-cache"])

/**
 * Removes files under `root`, by their paths relative to it, then each folder
 * they leave holding nothing but what a plan leaves there. A folder in
 * `keep`, one the new code goes to, stays with what's in it. A file in
 * `restore` is written back with that content instead.
 */
export async function removeWrittenFiles(
  root: string,
  files: readonly string[],
  keep: ReadonlySet<string> = new Set(),
  restore: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const base = path.resolve(root)
  for (const file of files) {
    const target = path.resolve(base, file)
    if (!target.startsWith(base + path.sep)) continue
    await refuseSymlinks(base, target)
    const original = restore.get(file)
    if (original !== undefined) {
      await fs.writeFile(target, original)
      continue
    }
    await fs.rm(target, { force: true })
    let dir = path.dirname(target)
    while (dir !== base && !keep.has(path.relative(base, dir).split(path.sep).join("/"))) {
      const left = await fs.readdir(dir).catch(() => undefined)
      if (left === undefined || !left.every((name) => PLAN_LEFTOVERS.has(name))) break
      await fs.rm(dir, { recursive: true, force: true })
      dir = path.dirname(dir)
    }
  }
}

/**
 * The block's code, written to its folder in the repository's checkout when
 * there is one. Without a checkout, nothing is written.
 */
const generateCode = (request: TfModuleGenerateRequest) =>
  Effect.gen(function* () {
    if (!request.repo?.worktreePath) {
      return {
        code: yield* renderCode(request),
        written: [],
      } satisfies TfModuleGenerated
    }
    const worktree = yield* validateSessionPath(request.repo.worktreePath)
    return (yield* writeUnit(
      request,
      request.values,
      request.repo,
      worktree,
      request.replaces,
    )) satisfies TfModuleGenerated
  })

/** The unit's own files in the repository's code, by path in the unit's folder. */
export function unitFilesOf(code: Extract<TfModuleCode, { kind: "repo" }>): UnitFile[] {
  return code.files
    .filter((file) => file.status !== "context")
    .map((file) => ({ path: file.path.slice(code.folder.length + 1), content: file.content }))
}

/** Every file under `dir`, by its path relative to it, sorted. */
async function readTree(dir: string, prefix = ""): Promise<UnitFile[]> {
  const files: UnitFile[] = []
  for (const entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...(await readTree(dir, rel)))
    else files.push({ path: rel, content: await fs.readFile(path.join(dir, rel), "utf8") })
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

/** Writes files under `dir`, by their paths relative to it. */
export const writeFiles = (dir: string, files: readonly UnitFile[], root: string = dir) =>
  Effect.tryPromise({
    try: async () => {
      for (const file of files) {
        const target = path.join(dir, file.path)
        await refuseSymlinks(path.resolve(root), path.resolve(target))
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, file.content)
      }
    },
    catch: (cause) => fail(`Couldn't write the code: ${describeFailure(cause)}`),
  })

export function registerTfModuleCodeHandlers(): void {
  ipcMain.handle("tf-module:generate", async (_event, params: TfModuleGenerateRequest) =>
    runtime.runPromise(generateCode(params)),
  )
}
