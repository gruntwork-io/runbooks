import { Duration, Effect, Exit, Fiber, Option } from "effect"
import type { Question, QuestionInput, UncommittedFile } from "@runbooks/blocks-core/contract"
import { markedOneLineWithin } from "@runbooks/core/document/invisible"
import { changeWord, stillUncommitted } from "@runbooks/core/domain/git/earlierChanges"
import { labelInside } from "@runbooks/core/relative-path"
import { GitClient } from "@runbooks/core/services/GitClient"

const GIT_ANSWERS_WITHIN = Duration.seconds(1)
const MAX_FILES_NAMED = 10
const MAX_PATH_SHOWN = 300

const messageOf = (files: ReadonlyArray<UncommittedFile>): string => {
  const first =
    files.length === 1
      ? "1 file was changed before this runbook used the repository. If you go on, it is committed and pushed with the runbook's own changes. To keep it out, choose Cancel and set it aside first."
      : `${files.length} files were changed before this runbook used the repository. If you go on, they are committed and pushed with the runbook's own changes. To keep them out, choose Cancel and set them aside first.`
  const named = files
    .slice(0, MAX_FILES_NAMED)
    .map(
      ({ path, change }) => `${markedOneLineWithin(path, MAX_PATH_SHOWN)} (${changeWord(change)})`,
    )
  const more = files.length - named.length
  return [first, "", ...named, ...(more > 0 ? [`and ${more} more`] : [])].join("\n")
}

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
  { earlierChanges = [], repository, roots }: QuestionInput<string>,
): Effect.Effect<Option.Option<Question<"include">>, never, GitClient> =>
  Effect.gen(function* () {
    if (Option.isNone(repository) || earlierChanges.length === 0) return Option.none()
    const folder = repository.value.path
    const git = yield* GitClient
    const entries = yield* answeredInTime(
      git.statusOf(
        folder,
        earlierChanges.map((file) => file.path),
      ),
    )
    const files = Option.match(entries, {
      onNone: () => earlierChanges,
      onSome: (now) => stillUncommitted(earlierChanges, now),
    })
    if (files.length === 0) return Option.none()
    const label = labelInside(roots.working, folder)
    return Option.some({
      subject: folder,
      ...(label === undefined ? {} : { subjectLabel: `session/${label}` }),
      heading: "This repository already had uncommitted changes",
      message: messageOf(files),
      choices: ["include"] as const,
    })
  })
