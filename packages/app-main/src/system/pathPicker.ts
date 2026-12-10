/**
 * Only `import type` from electron, so bun tests it with stand-ins.
 * A picked path is absolute, at most LIMITS.maxPickedPathLength long, with no control character.
 */
import type { BrowserWindow, Dialog, OpenDialogOptions } from "electron"
import { Effect, Schema, Semaphore } from "effect"
import { PathPicker } from "@runbooks/core/domain/system/pathPicker"
import { PickPathError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { LIMITS, markedOneLine, type PathKind, PickedPath } from "@runbooks/core/protocol"

export const pickDialogOptions = (
  kind: PathKind,
  startIn: string | undefined,
): OpenDialogOptions => {
  const start = startIn === undefined ? {} : { defaultPath: startIn }
  switch (kind) {
    case "folder":
      return { title: "Choose a Folder", properties: ["openDirectory"], ...start }
    case "file":
      return { title: "Choose a File", properties: ["openFile"], ...start }
    default: {
      const unhandled: never = kind
      throw new Error(`Main has no dialog to pick a ${String(unhandled)}.`)
    }
  }
}

const isPickedPath = Schema.is(PickedPath)

const CONTROL_CHARACTER = /\p{Cc}/u

export const pickedOf = (answer: {
  readonly canceled: boolean
  readonly filePaths: ReadonlyArray<string>
}): Effect.Effect<PickedPath, PickPathError> => {
  const picked = answer.filePaths[0]
  if (answer.canceled || picked === undefined) return Effect.succeed({ _tag: "Cancelled" })
  if (picked.length > LIMITS.maxPickedPathLength)
    return Effect.fail(
      new PickPathError({
        message: `The path picked is ${picked.length.toLocaleString("en-US")} characters long; Runbooks takes one of at most ${LIMITS.maxPickedPathLength.toLocaleString("en-US")}.`,
      }),
    )
  if (CONTROL_CHARACTER.test(picked))
    return Effect.fail(
      new PickPathError({
        message: `The path picked has a control character in it, which a field can't hold: ${markedOneLine(picked)}. Rename it, or pick another.`,
      }),
    )
  const given = { _tag: "Picked", path: picked } as const
  return isPickedPath(given)
    ? Effect.succeed(given)
    : Effect.fail(
        new PickPathError({
          message: `The dialog gave a path that isn't absolute, which Runbooks can't place: ${JSON.stringify(picked)}.`,
        }),
      )
}

export const dialogPathPicker = ({
  window,
  dialog,
}: {
  readonly window: BrowserWindow
  readonly dialog: Pick<Dialog, "showOpenDialog">
}): PathPicker["Service"] => {
  const oneAtATime = Semaphore.makeUnsafe(1)
  const couldntOpen = (error: unknown) =>
    new PickPathError({ message: `The dialog couldn't open: ${errorMessage(error)}` })
  return PathPicker.of({
    pick: ({ kind, startIn }) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!(yield* oneAtATime.takeIfAvailable(1)))
            return yield* new PickPathError({
              message: "A dialog to pick a path is already open: finish with it first.",
            })
          const release = oneAtATime.release(1)
          const shown = yield* Effect.try({
            try: () => dialog.showOpenDialog(window, pickDialogOptions(kind, startIn)),
            catch: couldntOpen,
          }).pipe(Effect.onError(() => release))
          const giveBack = () => Effect.runSync(release)
          shown.then(giveBack, giveBack)
          const answer = yield* restore(Effect.tryPromise({ try: () => shown, catch: couldntOpen }))
          return yield* pickedOf(answer)
        }),
      ),
  })
}
