/**
 * IPC handlers for boilerplate operations.
 *
 * Provides config parsing, template rendering, inline template rendering, and
 * resolving template-valued inputs for display.
 */
import { Cause, Effect, Exit, Fiber, Semaphore } from "effect"
import { ipcMain } from "electron"
import { dirname, relative } from "node:path"
import { runtime, sessionManager, manifestStore, runbookConfig } from "./runtime.ts"
import {
  parseBoilerplateConfig,
  extractOutputDependencies,
  extractTemplateOutputDependencies,
} from "../../../src/domain/boilerplate/config.ts"
import {
  flattenVariables,
  resolveInputTemplates,
} from "../../../src/domain/boilerplate/flattenInputs.ts"
import {
  writeInlineRenderedFiles,
  type InlineWriteRecord,
} from "../../../src/domain/boilerplate/writeInlineRenderedFiles.ts"
import { BoilerplateRenderer } from "../../../src/services/BoilerplateRenderer.ts"
import { FileSystem } from "../../../src/services/FileSystem.ts"
import {
  WarmRenderDispatcher,
  type WarmPerFileError,
  warmDisabledResult,
} from "../../../src/services/WarmRenderDispatcher.ts"
import { buildFileTree } from "../../../src/domain/workspace/file-tree.ts"
import { hashTemplateDir } from "../../../src/domain/boilerplate/templateHash.ts"
import { readFormLookups } from "../../../src/domain/boilerplate/lookups.ts"
import { goFacingTemplateDir } from "../../../src/domain/boilerplate/boilerplateCompat.ts"
import {
  buildManifestFromDirectoryWithContent,
  computeDiff,
  applyDiffFromContent,
  findStaleManifestReason,
  hashFileContent,
} from "../../../src/domain/files/manifest.ts"
import { RenderError } from "../../../src/errors/index.ts"
import type { BoilerplateVarType, FileTreeMeta, ManifestEntry } from "../../../src/types.ts"
import type { RenderRequest, RenderInlineRequest, BoilerplateRequest } from "../../../src/types.ts"
import type { ResolveInputsRequest } from "../../shared/channels.ts"
import { resolveGeneratedDir, validateSessionPath } from "./path-guard.ts"

/**
 * Tracks in-flight render fibers per `templateId`. When a new render starts
 * for a templateId that's already rendering, we interrupt the old fiber.
 *
 * What "interrupt" actually does depends on which path the prior fiber took:
 *
 *  - **Cold path** (subprocess): `Effect.onInterrupt` in `runBoilerplateCli`
 *    kills the boilerplate child's process group (SIGTERM, then SIGKILL
 *    after 5s) and removes its tempdir, reclaiming real CPU. This was the
 *    original supersession design.
 *  - **Bundle build** (subprocess, first warm render of a template): the
 *    `inputs map --include-bundle` run lives in BundleProducer's own fiber,
 *    not the render's. The newer render needs the same bundle, so it joins
 *    that build instead of killing and restarting it.
 *  - **Warm path** (in-process WASM): the WASM bridge has no
 *    cancellation hook, so the in-flight `boilerplateRenderFiles` call
 *    continues on the Go runtime's goroutine until it returns. The
 *    `serialize()` chain in `NodeWasmRuntime` already queues the next
 *    WASM call behind it, so ordering is correct. The interrupted
 *    fiber's post-render work (manifest diff / write / file-tree walk)
 *    is skipped — that's the savings on this path, on the order of
 *    tens of ms per superseded render rather than the hundreds of ms
 *    a killed subprocess reclaims.
 *
 * Either way, the interrupted call resolves to a `superseded` sentinel that
 * the renderer-side `useApi` ignores, so the latest call drives the UI.
 */
const activeRenders = new Map<string, Fiber.Fiber<unknown, unknown>>()

/**
 * Per-templateId start times for renders currently in flight. Used to estimate
 * how much wall-clock work was thrown away when a render is superseded —
 * proxy for "wasted CPU" so we can tune the renderer debounce against it.
 */
const renderStartTimes = new Map<string, number>()

/**
 * Cumulative supersession stats per templateId, for the lifetime of this
 * main-process instance. Reported on every render so you can eyeball trends
 * (e.g. supersessions spike when debounce is lowered).
 */
interface SupersessionStats {
  /** Times a newer render killed an in-flight render for this templateId. */
  count: number
  /** Total wall time of work thrown away (ms). */
  wastedMs: number
}
const supersessionStats = new Map<string, SupersessionStats>()

/**
 * What each `<TemplateInline generateFile>` block last wrote, so a render that
 * writes a different path (e.g. an outputPath that follows a DirPicker
 * selection) cleans up the file the block left at the old one. Keyed by
 * {@link inlineWriteKey}, so a block never picks up the record of a block
 * with the same id in another runbook.
 */
const inlineWrites = new Map<string, InlineWriteRecord>()

const inlineWriteKey = (blockId: string) =>
  `${sessionManager.getRunbookPath() ?? ""}\u0000${blockId}`

/**
 * Inline writes run one at a time, so two overlapping renders of a block
 * cannot both start from the same previous record and each leave a file.
 */
const inlineWriteLock = Semaphore.makeUnsafe(1)

/**
 * Resolve the directory a render writes into: the active git worktree for
 * `target: "worktree"`, otherwise the generated-files directory. Shared by
 * `boilerplate:render` and `boilerplate:render-inline` so both blocks resolve
 * each target the same way.
 */
const resolveRenderOutputDir = (target: RenderRequest["target"], outputPath?: string) =>
  Effect.gen(function* () {
    if (target === "worktree") {
      const workTreePath = sessionManager.getActiveWorkTreePath()
      if (!workTreePath) {
        throw new Error(
          'Target is "worktree" but no git worktree has been cloned. Use a <GitClone> block first',
        )
      }
      return workTreePath
    }
    return (yield* resolveGeneratedDir(outputPath)).absolutePath
  })

/** How many files' template errors a failed warm render's message lists. */
const MAX_LISTED_RENDER_ERRORS = 5

/**
 * One file's warm template error as `path:line:col: message`. The WASM bridge
 * prefixes the kind ("render: "), and Go's text/template names the file by its
 * base name ('template: vars.tf:1:17: executing "vars.tf" at <...>: ...'), so
 * both are dropped and the file is named once, by its path. A message in any
 * other shape is kept whole after the path.
 */
const describeRenderError = ({ path: filePath, message }: WarmPerFileError): string => {
  const text = message.startsWith("render: ") ? message.slice("render: ".length) : message
  const namePrefix = `template: ${filePath.slice(filePath.lastIndexOf("/") + 1)}:`
  if (!text.startsWith(namePrefix)) return `${filePath}: ${text}`
  const location = text
    .slice(namePrefix.length)
    .replace(/^(\d+(?::\d+)?): executing "[^"]*" at /, "$1: at ")
  return `${filePath}:${location}`
}

/** The first MAX_LISTED_RENDER_ERRORS files' errors, then how many more failed. */
const describeRenderErrors = (errors: ReadonlyArray<WarmPerFileError>): string => {
  const listed = errors.slice(0, MAX_LISTED_RENDER_ERRORS).map(describeRenderError).join("; ")
  const more = errors.length - MAX_LISTED_RENDER_ERRORS
  return more > 0 ? `${listed} (and ${more} more)` : listed
}

export function registerBoilerplateHandlers(): void {
  ipcMain.handle("boilerplate:variables", async (_event, params: BoilerplateRequest) => {
    return runtime.runPromise(
      Effect.gen(function* () {
        let yamlContent: string

        let resolvedTemplatePath: string | undefined

        if (params.boilerplateContent) {
          yamlContent = params.boilerplateContent
        } else if (params.templatePath) {
          resolvedTemplatePath = yield* validateSessionPath(params.templatePath)
          const fs = yield* FileSystem

          // If the path is a directory, look for boilerplate.yml inside it
          const stat = yield* fs.stat(resolvedTemplatePath)
          if (stat.isDirectory) {
            // Try boilerplate.yml, then boilerplate.yaml
            const ymlPath = `${resolvedTemplatePath}/boilerplate.yml`
            const yamlPath = `${resolvedTemplatePath}/boilerplate.yaml`
            const ymlExists = yield* Effect.result(fs.stat(ymlPath))
            if (ymlExists._tag === "Success") {
              resolvedTemplatePath = ymlPath
            } else {
              resolvedTemplatePath = yamlPath
            }
          }

          yamlContent = yield* fs.readFile(resolvedTemplatePath)
        } else {
          throw new Error("Either templatePath or boilerplateContent is required")
        }

        const config = yield* parseBoilerplateConfig(yamlContent)

        // Inline content's includes resolve against the runbook it's written in.
        const lookups = yield* readFormLookups(
          yamlContent,
          resolvedTemplatePath ?? runbookConfig.localPath ?? "boilerplate.yml",
          resolvedTemplatePath
            ? runbookConfig.localPath
              ? relative(dirname(runbookConfig.localPath), resolvedTemplatePath)
              : resolvedTemplatePath
            : "The inline boilerplate.yml",
        )
        if (lookups) config.lookups = lookups

        // Output references gate the Generate button. Inline content has
        // only the boilerplate.yml to scan; a template on disk has its files too.
        if (resolvedTemplatePath) {
          const templateDir = resolvedTemplatePath.replace(/\/[^/]+$/, "")
          config.outputDependencies = yield* extractTemplateOutputDependencies(
            templateDir,
            yamlContent,
          )
          config.contentHash = yield* hashTemplateDir(templateDir)
        } else {
          config.outputDependencies = extractOutputDependencies(yamlContent)
        }

        return config
      }),
    )
  })

  ipcMain.handle("boilerplate:render", async (_event, params: RenderRequest) => {
    const templateId = params.templateId ?? params.templatePath
    // runbook:get clears the manifests and warm-render state when a
    // different runbook opens. Captured before the first await, so a render
    // still in flight from the old runbook can tell (see runbookChanged).
    const generation = sessionManager.getGeneration()
    const t0 = Date.now()
    const perf = params.perf
    const perfTag = perf ? `[perf seq=${perf.seq}]` : ""
    const ipcTransit = perf ? t0 - perf.sentAt : undefined
    const sinceKeystroke = perf ? t0 - perf.keystrokeAt : undefined
    console.log("[ipc boilerplate:render] invoked", {
      templatePath: params.templatePath,
      templateId,
      target: params.target,
      varKeys: params.variables ? Object.keys(params.variables) : [],
      ...(perf
        ? { perfSeq: perf.seq, ipcTransitMs: ipcTransit, sinceKeystrokeMs: sinceKeystroke }
        : {}),
    })

    // Interrupt any in-flight render for this same templateId. See the
    // `activeRenders` doc-comment above for what "interrupt" means on
    // warm vs cold paths.
    const prior = activeRenders.get(templateId)
    if (prior) {
      const priorStartedAt = renderStartTimes.get(templateId)
      const wastedMs = priorStartedAt ? t0 - priorStartedAt : 0
      const stats = supersessionStats.get(templateId) ?? { count: 0, wastedMs: 0 }
      stats.count += 1
      stats.wastedMs += wastedMs
      supersessionStats.set(templateId, stats)
      console.log("[ipc boilerplate:render] superseding in-flight render", {
        templateId,
        killedAfterMs: wastedMs,
        totalSupersedeCount: stats.count,
        totalWastedMs: stats.wastedMs,
      })
      await Effect.runPromise(Fiber.interrupt(prior).pipe(Effect.ignore))
    }
    renderStartTimes.set(templateId, t0)

    // Tracked at this scope so the Effect.ensuring finalizer below can
    // clean it up even when the fiber is interrupted mid-render.
    const tempDirRef: { path: string | null } = { path: null }

    const program = Effect.gen(function* () {
      const renderer = yield* BoilerplateRenderer
      const fs = yield* FileSystem
      const warmDispatcher = yield* WarmRenderDispatcher

      const resolvedTemplatePath = yield* validateSessionPath(params.templatePath)
      // What Boilerplate renders: the template, or a copy whose config it
      // accepts when the template uses options only Runbooks reads.
      const boilerplateTemplatePath = yield* goFacingTemplateDir(resolvedTemplatePath)

      // Resolve output directory
      const outputDir = yield* resolveRenderOutputDir(params.target, params.outputPath)
      yield* validateSessionPath(outputDir)

      // Detect a previous manifest that no longer describes the output dir:
      // an external wipe of the worktree (e.g., a `GitClone` block that
      // re-clones over the worktree, `git reset --hard`, or `rm -rf`), or
      // output that now goes to a different directory (the active worktree
      // changed). Without this check, the warm dispatcher's dirty-set +
      // manifest diff assume any "unchanged" file is still on disk from the
      // prior render, so they're not re-emitted — leaving the tree partially
      // populated. Drop the manifest + dispatcher cache so this render is
      // treated as a first-render and rebuilds everything from scratch.
      const stale = yield* findStaleManifestReason(manifestStore.get(templateId), outputDir)
      if (stale) {
        console.log(
          "[ipc boilerplate:render] previous manifest is stale; treating as first-render",
          { templateId, outputDir, ...stale },
        )
        manifestStore.delete(templateId)
        yield* warmDispatcher.invalidate(templateId)
      }

      const tFlatten = Date.now()
      const declaredTypes = yield* declaredVariableTypes(resolvedTemplatePath)
      const flattenedVariables = yield* flattenVariables(params.variables, declaredTypes)
      const dFlatten = Date.now() - tFlatten

      // ---------- Warm attempt ----------
      // If WASM is configured + loaded AND the bundle's analyzer
      // produced output paths, we render entirely in-process. The
      // dispatcher returns a per-file partition: warm-success, paths
      // that must fall back to cold, paths excluded by skip_files, and
      // template-execution errors to surface to the user.
      const tWarm = Date.now()
      const warmResult = yield* warmDispatcher
        .render(templateId, boilerplateTemplatePath, flattenedVariables)
        .pipe(
          // Any warm-path failure (loader/bundle producer/structural) is
          // recoverable — fall through to the cold path. We don't want a
          // WASM init bug to break renders.
          Effect.catch((err) =>
            Effect.sync(() => {
              console.log("[ipc boilerplate:render] warm path errored, falling back to cold", {
                templateId,
                error: (err as { message?: string }).message ?? String(err),
              })
              return warmDisabledResult("warm-error-fallback")
            }),
          ),
        )
      const dWarm = Date.now() - tWarm

      // Template-execution errors (kind "render", which never routes to
      // cold: the subprocess would hit the same bug). Fail the render the
      // way the cold path does when boilerplate exits non-zero: write
      // nothing, store no manifest and commit no vars baseline, so a retry
      // with the same values renders again instead of taking the no-change
      // shortcut below.
      if (warmResult.renderErrors.length > 0) {
        console.log("[ipc boilerplate:render] template render errors", {
          templateId,
          errors: warmResult.renderErrors,
        })
        return yield* new RenderError({
          message: `Template render failed: ${describeRenderErrors(warmResult.renderErrors)}`,
        })
      }

      const needsCold = warmResult.warmDisabled || warmResult.coldNeeded.length > 0

      // Short-circuit when the dirty-set computation found no changes
      // (e.g., the user pressed a non-mutating key, or a downstream
      // re-render fired with identical vars). Reuse the previous
      // manifest, skip every subprocess, return immediately. No
      // `fileTree` here: nothing was written, and the renderer would
      // take an empty list as the new Generated tree and clear it.
      if (warmResult.noChanges && !warmResult.warmDisabled) {
        const prevManifestEntries = manifestStore.get(templateId)?.files ?? []
        const dTotal = Date.now() - t0
        console.log("[ipc boilerplate:render] timing(ms)", {
          templateId,
          path: "noop",
          total: dTotal,
          files: prevManifestEntries.length,
          ...(perf
            ? {
                perfSeq: perf.seq,
                ipcTransitMs: ipcTransit,
                sinceKeystrokeMs: Date.now() - perf.keystrokeAt,
              }
            : {}),
        })
        return {
          message: `Template up-to-date (no var changes)`,
          outputDir,
          templatePath: params.templatePath,
          deletedFiles: [] as string[],
          createdFiles: [] as string[],
          modifiedFiles: [] as string[],
          skippedFiles: prevManifestEntries.map((e) => e.path),
        }
      }

      // Build the in-memory content map. Warm-success files seed it;
      // cold renders (when needed) fill in the rest by reading from a
      // tempdir.
      const contentMap = new Map<string, string>()
      for (const file of warmResult.files) {
        contentMap.set(file.path, file.content)
      }

      let dCold = 0
      let dRender = 0

      if (needsCold) {
        // ---------- Cold fallback ----------
        // Run the full subprocess render into a tempdir. We then merge
        // its output into the content map for every path the warm
        // attempt did NOT successfully render — that's coldNeeded plus
        // (in the warm-disabled case) every path the subprocess produced.
        const tMkdtemp = Date.now()
        const createdTempDir = yield* fs.mkdtemp("boilerplate-render-")
        tempDirRef.path = createdTempDir
        const dMkdtemp = Date.now() - tMkdtemp

        const tRenderInner = Date.now()
        yield* renderer.renderTemplate(boilerplateTemplatePath, createdTempDir, flattenedVariables)
        dRender = Date.now() - tRenderInner

        // Merge subprocess output into our content map, but only for
        // paths warm didn't successfully render — we deliberately
        // preserve warm content where it succeeded so a future build
        // of boilerplate-fast that fixes more analyzer edge cases
        // keeps the warm win. buildManifestFromDirectoryWithContent
        // returns the content alongside the hash so we avoid a second
        // read pass over the tempdir.
        const coldEntries = yield* buildManifestFromDirectoryWithContent(createdTempDir)
        for (const entry of coldEntries) {
          if (!contentMap.has(entry.path)) {
            contentMap.set(entry.path, entry.content)
          }
        }
        dCold = dMkdtemp + dRender
      }

      // ---------- Manifest + diff + apply ----------
      // We only re-rendered the dirty subset (plus, when needed, the
      // full cold tree). The manifest must cover the FULL set of files
      // this template produces, not just what we touched this call —
      // otherwise unchanged files appear as orphaned and we delete
      // them from disk.
      //
      // Universe of paths = (rendered this time) ∪ (previous manifest)
      //                   ∪ (analyzer's known set).
      // For each path:
      //   - In contentMap → use the freshly-computed hash
      //   - Else in prev manifest and not rendered this call → carry
      //     forward the prev hash (no relevant var changed)
      //   - Else → drop it, so a file the previous render wrote becomes
      //     an orphan and is deleted. That is a path this call rendered
      //     without producing it (skip_files now excludes it), or any
      //     path missing from a cold render, which covers the whole
      //     template. Also covers analyzer ghosts (in `files` but never
      //     produced).
      const tManifest = Date.now()
      const oldManifest = manifestStore.get(templateId)
      const oldEntries = oldManifest?.files ?? []
      const prevByPath = new Map<string, string>()
      for (const e of oldEntries) prevByPath.set(e.path, e.contentHash)

      const universe = new Set<string>()
      for (const p of warmResult.allKnownPaths) universe.add(p)
      for (const p of contentMap.keys()) universe.add(p)
      for (const p of prevByPath.keys()) universe.add(p)

      const renderedThisCall = new Set(warmResult.attemptedPaths)
      const wasRendered = (path: string) => needsCold || renderedThisCall.has(path)

      const newEntries: ManifestEntry[] = []
      for (const path of universe) {
        const content = contentMap.get(path)
        const prevHash = prevByPath.get(path)
        if (content !== undefined) {
          newEntries.push({ path, contentHash: hashFileContent(content) })
        } else if (prevHash !== undefined && !wasRendered(path)) {
          newEntries.push({ path, contentHash: prevHash })
        }
      }
      newEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      const dManifest = Date.now() - tManifest

      const diff = computeDiff(oldEntries, newEntries)

      // A different runbook opened while this render ran. End as superseded
      // instead of writing the old runbook's output or putting its manifest
      // back after runbook:get cleared them. Checked in the same synchronous
      // step as the write and as the manifest update, since the write yields.
      const runbookChanged = () => !sessionManager.isCurrentGeneration(generation)

      const tApply = Date.now()
      // Pure warm: write content directly. Cold-fallback: same — we
      // already merged everything into contentMap above. Either way we
      // write from the in-memory content map rather than copying from a
      // tempdir for the write step. (Cleanup of the tempdir, if we made
      // one, happens below.)
      if (runbookChanged()) return yield* Effect.interrupt
      const applied = yield* applyDiffFromContent(diff, contentMap, outputDir)
      const dApply = Date.now() - tApply

      if (runbookChanged()) return yield* Effect.interrupt
      manifestStore.set(templateId, { templateId, outputDir, files: newEntries })
      // The output for these vars is now on disk, so the next render can
      // diff against them. A render superseded or failed before this point
      // never commits, and the next dirty set still covers its change.
      yield* warmDispatcher.commit(templateId, flattenedVariables)

      // For worktree target the UI discards fileTree and just refreshes
      // via invalidateGitFileTree, so skip the expensive walk.
      let treeNodes: unknown[] = []
      let treeMeta: FileTreeMeta = { totalFiles: 0, truncatedTree: false, heavyDirs: [] }
      const tTree = Date.now()
      if (params.target !== "worktree") {
        const built = yield* buildFileTree(outputDir)
        treeNodes = built.tree as unknown[]
        treeMeta = built.meta
      }
      const dTree = Date.now() - tTree

      const dTotal = Date.now() - t0
      const cumStats = supersessionStats.get(templateId) ?? { count: 0, wastedMs: 0 }
      console.log("[ipc boilerplate:render] timing(ms)", {
        templateId,
        flatten: dFlatten,
        warm: dWarm,
        cold: dCold,
        render: dRender,
        manifest: dManifest,
        apply: dApply,
        tree: dTree,
        total: dTotal,
        path: warmResult.warmDisabled
          ? `cold (${warmResult.disabledReason ?? "unknown"})`
          : warmResult.coldNeeded.length > 0
            ? `hybrid (warm=${warmResult.files.length}, cold=${warmResult.coldNeeded.length})`
            : "warm",
        files: newEntries.length,
        created: diff.created.length,
        modified: diff.modified.length,
        orphaned: diff.orphaned.length,
        unchanged: diff.unchanged.length,
        applied,
        warmFiles: warmResult.files.length,
        warmColdNeeded: warmResult.coldNeeded.length,
        warmSkipped: warmResult.skipped.length,
        // Dirty-set sizing — useful for spotting cases where we
        // accidentally render the world (attempted ≈ known) and
        // cases where the savings actually land (attempted << known).
        warmAttempted: warmResult.attemptedPaths.length,
        warmKnown: warmResult.allKnownPaths.length,
        // Cumulative since main-process start. Useful for tuning the
        // renderer-side debounce: rising wasted_ms means typists are
        // outrunning the binary and we're paying for killed work.
        supersedeCount: cumStats.count,
        supersedeWastedMs: cumStats.wastedMs,
        ...(perf
          ? {
              perfSeq: perf.seq,
              ipcTransitMs: ipcTransit,
              sinceKeystrokeMs: Date.now() - perf.keystrokeAt,
            }
          : {}),
      })
      if (perf) {
        console.log(`${perfTag} [perf main] boilerplate:render done`, {
          totalSinceKeystrokeMs: Date.now() - perf.keystrokeAt,
          handlerMs: dTotal,
          warmMs: dWarm,
          coldMs: dCold,
        })
      }
      return {
        message: `Template rendered to ${outputDir}`,
        outputDir,
        templatePath: params.templatePath,
        fileTree: treeNodes,
        // Top level, where the renderer's updateGeneratedFileTree reads
        // the truncation fields.
        ...treeMeta,
        deletedFiles: diff.orphaned,
        createdFiles: diff.created,
        modifiedFiles: diff.modified,
        skippedFiles: diff.unchanged,
      }
    }).pipe(
      // Tempdir cleanup. Runs on success, failure, and interruption (a
      // superseding render). Returns void either way so failures don't
      // mask a real render error.
      Effect.ensuring(
        Effect.gen(function* () {
          if (tempDirRef.path) {
            const fs = yield* FileSystem
            yield* fs.rm(tempDirRef.path, { recursive: true, force: true }).pipe(Effect.ignore)
            tempDirRef.path = null
          }
        }).pipe(Effect.ignore),
      ),
    )

    const fiber = runtime.runFork(program)
    activeRenders.set(templateId, fiber as Fiber.Fiber<unknown, unknown>)

    try {
      // Use Fiber.await (returns an Exit) instead of Fiber.join so we can
      // distinguish interruption (= superseded by a newer request) from a
      // real failure. Superseded calls resolve to a sentinel that the
      // client's useApi treats as "ignore, the newer call will update UI".
      const exit = await runtime.runPromise(Fiber.await(fiber))
      if (Exit.isSuccess(exit)) {
        return exit.value
      }
      if (Cause.hasInterruptsOnly(exit.cause)) {
        console.log("[ipc boilerplate:render] superseded, discarding result", {
          templateId,
          elapsed: Date.now() - t0,
        })
        return { superseded: true } as const
      }
      throw Cause.squash(exit.cause)
    } finally {
      // Only clear if *our* fiber is still the registered one — a superseding
      // call may have already registered a newer fiber under this templateId.
      if (activeRenders.get(templateId) === (fiber as Fiber.Fiber<unknown, unknown>)) {
        activeRenders.delete(templateId)
        renderStartTimes.delete(templateId)
      }
    }
  })

  ipcMain.handle("boilerplate:render-inline", async (_event, params: RenderInlineRequest) => {
    return runtime.runPromise(
      Effect.gen(function* () {
        const renderer = yield* BoilerplateRenderer

        // Build variables record from inputs
        const variables: Record<string, unknown> = {}
        for (const input of params.inputs) {
          variables[input.name] = input.value
        }

        // Resolve nested input templates before rendering. An input value can
        // itself be a template — e.g. a Template block exposes
        //   LogsAccountEmail = "{{ .inputs.EmailUsername }}+logs@{{ .inputs.EmailDomainName }}"
        // via inputsId. Without this, a single renderFile pass substitutes that
        // value verbatim and leaves the inner `{{ .inputs.* }}` unrendered, so
        // the "View Source" preview diverges from what exec actually runs. This
        // mirrors the exec path and flattenVariables.
        const rawInputs =
          variables.inputs &&
          typeof variables.inputs === "object" &&
          !Array.isArray(variables.inputs)
            ? (variables.inputs as Record<string, unknown>)
            : {}
        variables.inputs = yield* resolveInputTemplates(rawInputs, variables.outputs)

        // Render each template file
        const renderedFiles: Record<string, any> = {}
        const contents: Record<string, string> = {}
        for (const [name, templateContent] of Object.entries(params.templateFiles)) {
          const rendered = yield* renderer.renderFile(templateContent, variables)
          contents[name] = rendered
          renderedFiles[name] = {
            name,
            path: name,
            content: rendered,
            language: "",
            size: rendered.length,
            isTruncated: false,
          }
        }

        // Preview only: nothing was written, so send no `fileTree`. The
        // renderer would take an empty list as the new Generated tree.
        if (!params.generateFile) {
          return { message: "Inline template rendered", renderedFiles }
        }

        // generateFile: write each rendered file under the target's output
        // dir. The templateFiles keys are the block's outputPath, i.e. file
        // paths relative to that dir.
        const outputDir = yield* resolveRenderOutputDir(params.target)
        yield* validateSessionPath(outputDir)
        const key = params.blockId ? inlineWriteKey(params.blockId) : undefined
        yield* inlineWriteLock.withPermits(1)(
          Effect.gen(function* () {
            // The helper cleans up after the previous render only when it
            // wrote into this same outputDir (already validated above), so
            // a file left in an earlier worktree is never touched.
            const previous = key ? inlineWrites.get(key) : undefined
            const written = yield* writeInlineRenderedFiles(contents, outputDir, previous)
            if (key) inlineWrites.set(key, written)
          }),
        )

        // Same tree contract as boilerplate:render: for the worktree target
        // the UI ignores the tree and only refreshes the git tree, so skip
        // the walk and send an empty list.
        if (params.target === "worktree") {
          return {
            message: `Inline template rendered to ${outputDir}`,
            renderedFiles,
            fileTree: [],
          }
        }
        const built = yield* buildFileTree(outputDir)
        return {
          message: `Inline template rendered to ${outputDir}`,
          renderedFiles,
          fileTree: built.tree,
          ...built.meta,
        }
      }),
    )
  })

  // Display only: a form shows a linked value as what it comes to. The same
  // resolution the renders above run, so the form shows what a render uses.
  ipcMain.handle("boilerplate:resolve-inputs", async (_event, params: ResolveInputsRequest) => {
    return runtime.runPromise(
      resolveInputTemplates(params.inputs ?? {}, params.outputs).pipe(
        Effect.map((inputs) => ({ inputs })),
      ),
    )
  })
}

/**
 * The declared type of each variable in the template's boilerplate.yml, so
 * flattenVariables can turn a resolved reference into a list, map, number or
 * bool. A template whose config can't be read gets no coercion.
 */
function declaredVariableTypes(templateDir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem
    const yamlContent = yield* fs.readFile(`${templateDir}/boilerplate.yml`)
    const config = yield* parseBoilerplateConfig(yamlContent)
    return Object.fromEntries(config.variables.map((v) => [v.name, v.type])) as Record<
      string,
      BoilerplateVarType
    >
  }).pipe(Effect.orElseSucceed(() => ({}) as Record<string, BoilerplateVarType>))
}
