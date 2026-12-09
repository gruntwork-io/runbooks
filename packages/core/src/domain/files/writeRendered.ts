/**
 * What the run of a task that renders its output (`TaskBlock.renderOutput`
 * in the block contract) does with the render the engine gives it
 * (`TaskInput.rendered`): writes each file it lists into the output folder,
 * and removes each file it names as removed, each as a `File` event.
 * Template's and TemplateInline's Generate, and their runs that accept
 * what they show pending.
 *
 * A file written or removed outside the folder through a symbolic link, or
 * in a folder git reads as `.git`, fails the run there. A file to remove
 * that is one of the files the run wrote, under other letters on a file
 * system that ignores case (`sameAsWritten`), stays: it is the file just
 * written.
 */
import { Effect, Predicate, Stream } from "effect"
import {
  PathOutsideRoot,
  type RenderedOutput,
  type TaskError,
  type TaskEvent,
  TaskFailed,
} from "@runbooks/blocks-core/contract"
import { joinedPath } from "../boilerplate/formSpec.ts"
import { separatorOf } from "./folderInside.ts"
import { gitFolderPartReal } from "../git/git-folder.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { sameAsWritten } from "./sameFile.ts"

/** How a run's messages name the files it writes. */
export interface Naming {
  /** The root the output folder is in, as a refusal names it. */
  readonly root: "generated" | "repository"
  /** What a file is, before its name: "file", or "template's file". */
  readonly noun: string
  /** What renders the files, as a log line names it: "the template". */
  readonly renderer: string
  /** A file's path as a message may show it: a value that filled it redacted. */
  readonly shown: (path: string) => string
}

const failed = (message: string) => new TaskFailed({ message })

/** The folder `file`, an absolute path written with `/`, is in. */
const parentOf = (file: string): string => file.slice(0, file.lastIndexOf("/")) || "/"

/**
 * Refuses `to`, the place of the file `name` in `into`, when it leads out
 * of `into` through a symbolic link, or into a folder git reads as `.git`,
 * as written or through a link a cloned repository holds into its own.
 */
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

/** Whether a write failed for want of permission: EACCES, or EPERM where a read-only attribute is one. */
const isPermissionDenied = (cause: unknown): boolean =>
  Predicate.isObject(cause) && (cause["code"] === "EACCES" || cause["code"] === "EPERM")

/**
 * Copies `from` over `to`. A file its owner may only read, as a template's
 * 0444 file is kept, can't be opened for writing, so one there that the OS
 * refuses is replaced: removed, then copied.
 */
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

/**
 * Writes each file of the render `files` lists into `into`, as a `File`
 * event with its change. A file it doesn't list stays as it is there.
 */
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

/**
 * Removes each of `removed`, by its path in `into`, as a `File` event
 * `deleted`: one gone already is skipped, and so is one that is the same
 * file as one of `written`, the paths the run wrote, as the file system
 * counts files.
 */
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

/**
 * Writes `rendered` into `into`, the task's output folder: each file it
 * lists, then removes each it names as removed.
 */
export const writeRendered = (
  rendered: RenderedOutput,
  into: string,
  naming: Naming,
): Stream.Stream<TaskEvent<never>, TaskError, FileSystem> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem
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
