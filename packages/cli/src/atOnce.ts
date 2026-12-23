import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { FileWriteError } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import type { CommandName } from "./contract.ts"

// No finalizer outlives a second Ctrl-C or SIGTERM, so the entry point removes these folders itself.
export interface AtOnce {
  command: CommandName | undefined
  readonly folders: Set<string>
  mcpFolder: string | undefined
}

/** Gives each folder of the tree its owner's permissions, following no link, until `by`. */
function openToOwner(folder: string, by: number): void {
  const waiting = [folder]
  for (let at = waiting.pop(); at !== undefined && Date.now() < by; at = waiting.pop())
    try {
      const stat = lstatSync(at)
      if (!stat.isDirectory()) continue
      chmodSync(at, (stat.mode & 0o7777) | 0o700)
      for (const name of readdirSync(at)) waiting.push(path.join(at, name))
    } catch {}
}

// Bun's rmSync can return with no error and the folder still there, when something else deletes in it too, such as a stop under way.
export function removeAtOnce(folders: Iterable<string>, withinMillis: number): void {
  const by = Date.now() + withinMillis
  let left = [...folders]
  do {
    for (const folder of left)
      try {
        rmSync(folder, { recursive: true, force: true })
      } catch {}
    left = left.filter((folder) => existsSync(folder))
    // A script can make its copy of the runbook's folder read-only.
    for (const folder of left) openToOwner(folder, by)
  } while (left.length > 0 && Date.now() < by)
}

// Never a recursive removal: what is written after the look makes rmdirSync fail, and stays.
export function removeIfUnused(folder: string): void {
  try {
    const working = path.join(folder, "working")
    const found = lstatSync(working, { throwIfNoEntry: false })
    if (found !== undefined) {
      if (!found.isDirectory()) return
      const entries = readdirSync(working, { withFileTypes: true })
      const sessions = entries.map((entry) => path.join(working, entry.name))
      if (entries.some((entry) => !entry.isDirectory())) return
      if (sessions.some((session) => readdirSync(session).length > 0)) return
      for (const session of sessions) rmdirSync(session)
      rmdirSync(working)
    }
    rmdirSync(folder)
  } catch {}
}

/** The file system, each temporary folder it makes in `folders` until it is gone. */
export const recordingFolders = (folders: Set<string>) =>
  Layer.effect(
    FileSystem,
    Effect.map(FileSystem, (files) =>
      FileSystem.of({
        ...files,
        // Made and recorded in one step, so no signal comes between.
        mkdtemp: (prefix) =>
          Effect.try({
            try: () => {
              const folder = mkdtempSync(path.join(tmpdir(), prefix))
              folders.add(folder)
              return folder
            },
            catch: (cause) => new FileWriteError({ path: prefix, cause }),
          }),
        rm: (target, options) =>
          Effect.tap(files.rm(target, options), () =>
            Effect.sync(() => {
              if (!existsSync(target)) folders.delete(target)
            }),
          ),
      }),
    ),
  )

export const recordingNodeFiles = (folders: Set<string>): Layer.Layer<FileSystem> =>
  recordingFolders(folders).pipe(Layer.provide(NodeFileSystemLive))
