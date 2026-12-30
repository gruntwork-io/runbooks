import { Effect, Predicate, Stream } from "effect"
import {
  PathOutsideRoot,
  type RenderedOutput,
  type TaskError,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import { pathParts, windowsNameProblem } from "../../relative-path.ts"
import { joinedPath } from "../boilerplate/formSpec.ts"
import { separatorOf } from "./folderInside.ts"
import { gitFolderPartReal } from "../git/git-folder.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { sameAsWritten } from "./sameFile.ts"

export interface Naming {
  readonly root: "generated" | "repository"
  readonly noun: string
  readonly renderer: string
  readonly shown: (path: string) => string
}

const failed = (message: string) => new TaskFailed({ message })

const parentOf = (file: string): string => file.slice(0, file.lastIndexOf("/")) || "/"

const checkNames = (files: ReadonlyArray<string>, naming: Naming): Effect.Effect<void, TaskError> =>
  Effect.gen(function* () {
    for (const file of files) {
      const problem = pathParts(file)
        .map((part) => windowsNameProblem(part))
        .find((found) => found !== undefined)
      if (problem !== undefined)
        return yield* failed(
          `Runbooks wrote no file ${naming.renderer} rendered: a name in the path of the ${naming.noun} ${naming.shown(file)} ${problem}, so Windows reads it as something else.`,
        )
    }
  })

const checkPlace = (
  fs: FileSystemShape,
  to: string,
  into: string,
  name: string,
  naming: Naming,
): Effect.Effect<void, TaskError> =>
  Effect.gen(function* () {
    const { root, noun } = naming
    if (!(yield* fs.isContainedInReal(to, into)))
      return yield* new PathOutsideRoot({
        root,
        path: name,
        message: `The ${noun} ${name} would be written outside the ${root} folder, through a symbolic link.`,
      })
    const intoGit = yield* gitFolderPartReal(fs, to, into).pipe(
      Effect.catchTag("FileReadError", () =>
        Effect.fail(
          new PathOutsideRoot({
            root,
            path: name,
            message: `Runbooks could not follow the symbolic links in the place of the ${noun} ${name}.`,
          }),
        ),
      ),
    )
    if (intoGit !== undefined)
      return yield* new PathOutsideRoot({
        root,
        path: name,
        message: `The ${noun} ${name} would be written into ${naming.shown(intoGit)}, which git reads as a repository's own folder.`,
      })
  })

/** Windows refuses a write over a read-only file with EPERM, where POSIX gives EACCES. */
export const isPermissionDenied = (cause: unknown): boolean =>
  Predicate.isObject(cause) && (cause["code"] === "EACCES" || cause["code"] === "EPERM")

const copyOver = (fs: FileSystemShape, from: string, to: string) =>
  fs
    .copyFile(from, to)
    .pipe(
      Effect.catchTag("FileWriteError", (error) =>
        isPermissionDenied(error.cause)
          ? Effect.andThen(fs.rm(to), fs.copyFile(from, to))
          : Effect.fail(error),
      ),
    )

const writeFiles = (
  fs: FileSystemShape,
  folder: string,
  files: ReadonlySet<string>,
  into: string,
  naming: Naming,
): Stream.Stream<TaskEvent<never>, TaskError> =>
  fs.walk(folder).pipe(
    Stream.mapError(() => failed(`Runbooks could not read the files ${naming.renderer} rendered.`)),
    Stream.filter(
      (entry) =>
        !entry.isDirectory &&
        (!entry.isFile || files.has(entry.relativePath.split(separatorOf(folder)).join("/"))),
    ),
    Stream.mapEffect(
      Effect.fnUntraced(function* (entry): Effect.fn.Return<TaskEvent<never>, TaskError> {
        const name = naming.shown(entry.relativePath)
        if (!entry.isFile)
          return {
            _tag: "Log",
            stream: "stderr",
            line: `Runbooks did not write ${name}: ${naming.renderer} rendered a symbolic link.`,
          }
        const to = joinedPath(into, entry.relativePath)
        yield* checkPlace(fs, to, into, name, naming)
        const existed = yield* fs.exists(to)
        yield* Effect.andThen(
          fs.mkdir(parentOf(to), { recursive: true }),
          copyOver(fs, entry.path, to),
        ).pipe(Effect.mapError(() => failed(`Runbooks could not write ${name}.`)))
        return { _tag: "File", path: to, change: existed ? "modified" : "created" }
      }),
    ),
  )

const removeFiles = (
  fs: FileSystemShape,
  removed: ReadonlyArray<string>,
  written: ReadonlyArray<string>,
  into: string,
  naming: Naming,
): Stream.Stream<TaskEvent<never>, TaskError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const kept = yield* sameAsWritten(
        fs,
        removed.map((relative) => joinedPath(into, relative)),
        written,
      )
      return Stream.fromIterable(removed).pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* (relative): Effect.fn.Return<
            ReadonlyArray<TaskEvent<never>>,
            TaskError
          > {
            const name = naming.shown(relative)
            const at = joinedPath(into, relative)
            if (kept.has(at) || !(yield* fs.exists(at))) return []
            yield* checkPlace(fs, at, into, name, naming)
            yield* fs
              .rm(at)
              .pipe(Effect.mapError(() => failed(`Runbooks could not remove ${name}.`)))
            return [{ _tag: "File", path: at, change: "deleted" }]
          }),
        ),
        Stream.flattenIterable,
      )
    }),
  )

export const writeRendered = (
  rendered: RenderedOutput,
  into: string,
  naming: Naming,
): Stream.Stream<TaskEvent<never>, TaskError, FileSystem> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem
      yield* checkNames(rendered.files, naming)
      const written: string[] = []
      return Stream.concat(
        writeFiles(fs, rendered.folder, new Set(rendered.files), into, naming).pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event._tag === "File") written.push(event.path)
            }),
          ),
        ),
        removeFiles(fs, rendered.removed, written, into, naming),
      )
    }),
  )
