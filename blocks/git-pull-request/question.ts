import { Duration, Effect, Exit, Fiber, Option } from "effect"
import type {
  EarlierChanges,
  Question,
  QuestionInput,
  UncommittedFile,
} from "@runbooks/blocks-core/contract"
import { markedOneLineWithin } from "@runbooks/core/document/invisible"
import {
  changeWord,
  earlierChangesNow,
  stillUncommitted,
} from "@runbooks/core/domain/git/earlierChanges"
import { labelInside } from "@runbooks/core/relative-path"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { GitClient } from "@runbooks/core/services/GitClient"

const GIT_ANSWERS_WITHIN = Duration.seconds(1)
const MAX_FILES_NAMED = 10
const MAX_PATH_SHOWN = 300

const THEY_STAY =
  "If you go on, they are committed and pushed with the runbook's own changes. To keep them out, choose Cancel and set them aside first."
const TOO_MANY = "This repository had more changed files than Runbooks can keep track of"

const firstSentence = (record: EarlierChanges, found: number, toldApart: boolean): string => {
  if (!toldApart)
    return `${TOO_MANY}, so it can't tell which of these are the runbook's own. ${THEY_STAY}`
  if (record.more)
    return `More than ${record.files.length.toLocaleString("en-US")} ${record.files.length === 1 ? "file was" : "files were"} changed before this runbook used the repository. ${THEY_STAY}`
  return found === 1
    ? "1 file was changed before this runbook used the repository. If you go on, it is committed and pushed with the runbook's own changes. To keep it out, choose Cancel and set it aside first."
    : `${found.toLocaleString("en-US")} files were changed before this runbook used the repository. ${THEY_STAY}`
}

const messageOf = (
  record: EarlierChanges,
  files: ReadonlyArray<UncommittedFile>,
  toldApart: boolean,
): string => {
  if (files.length === 0)
    return `${TOO_MANY}, so it can't tell which of its uncommitted changes are the runbook's own. ${THEY_STAY}`
  const named = files
    .slice(0, MAX_FILES_NAMED)
    .map(
      ({ path, change }) => `${markedOneLineWithin(path, MAX_PATH_SHOWN)} (${changeWord(change)})`,
    )
  const more = files.length - named.length
  return [
    firstSentence(record, files.length, toldApart),
    "",
    ...named,
    ...(more > 0 ? [`and ${more.toLocaleString("en-US")} more`] : []),
  ].join("\n")
}

const uncommittedNow = (folder: string, record: EarlierChanges) =>
  Effect.gen(function* () {
    const git = yield* GitClient
    if (record.more) return yield* earlierChangesNow(folder, record, yield* git.status(folder))
    const entries = yield* git.statusOf(
      folder,
      record.files.map((file) => file.path),
    )
    return { files: stillUncommitted(record.files, entries), toldApart: true }
  })

// The engine starts the run without a word when `ask` is late, and Effect's timeout waits for the git it interrupts to end.
const answeredInTime = <A, E, R>(git: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkDetach(git)
    const exit = yield* Fiber.await(running).pipe(
      Effect.timeoutOption(GIT_ANSWERS_WITHIN),
      Effect.ensuring(Effect.forkDetach(Fiber.interrupt(running))),
    )
    return Option.filter(exit, Exit.isSuccess).pipe(Option.map((success) => success.value))
  })

export const askAboutEarlierChanges = (
  _p: unknown,
  { earlierChanges: record, repository, roots }: QuestionInput<string>,
): Effect.Effect<Option.Option<Question<"include">>, never, FileSystem | GitClient> =>
  Effect.gen(function* () {
    if (Option.isNone(repository) || record === undefined) return Option.none()
    if (record.files.length === 0 && !record.more) return Option.none()
    const folder = repository.value.path
    const now = yield* answeredInTime(uncommittedNow(folder, record))
    if (Option.isSome(now) && now.value.files.length === 0) return Option.none()
    const { files, toldApart } = Option.getOrElse(now, () => ({
      files: record.files,
      toldApart: true,
    }))
    const label = labelInside(roots.working, folder)
    return Option.some({
      subject: folder,
      ...(label === undefined ? {} : { subjectLabel: `session/${label}` }),
      heading: "This repository already had uncommitted changes",
      message: messageOf(record, files, toldApart),
      choices: ["include"] as const,
    })
  })
