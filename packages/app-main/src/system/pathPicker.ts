/**
 * The OS's dialog a person picks a folder or a file in (`PickPath`), which
 * main shows over the app's window when the window asks, as a form's
 * Browse… does. It answers the path picked or that the person cancelled,
 * and checks the path as the protocol takes it: absolute, and at most
 * `LIMITS.maxPickedPathLength` characters, and with no control character
 * a field would drop or hide. One dialog shows at a time: a
 * pick asked while one shows is refused, saying so. A pick that is
 * interrupted leaves its dialog on screen until the person closes it, so
 * that dialog counts as showing until then.
 *
 * Only `import type` from electron, so bun tests it with stand-ins. Main
 * passes Electron's `dialog` itself, so a test launch that swaps its
 * `showOpenDialog` (e2e/main-process.ts `runInMain`) answers in its place.
 */
import type { BrowserWindow, Dialog, OpenDialogOptions } from "electron"
import { Effect, Schema, Semaphore } from "effect"
import { PathPicker } from "@runbooks/core/domain/system/pathPicker"
import { PickPathError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { LIMITS, markedOneLine, type PathKind, PickedPath } from "@runbooks/core/protocol"

/** The dialog's options for a pick of `kind`, starting in `startIn` when given. */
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

/**
 * A control character (C0, DEL and C1, a line break and a tab among them):
 * a field's box strips a line break and draws NUL, ESC and DEL as nothing,
 * so the box would show another path than the one it enters.
 */
const CONTROL_CHARACTER = /\p{Cc}/u

/** What the dialog's answer comes to as `PickPath` answers it, or why the window can't take its path. */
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

/** The PathPicker main provides the engine: Electron's dialog over `window`. */
export const dialogPathPicker = ({
  window,
  dialog,
}: {
  /** The app's window: the dialog's parent. */
  readonly window: BrowserWindow
  readonly dialog: Pick<Dialog, "showOpenDialog">
}): PathPicker["Service"] => {
  const oneAtATime = Semaphore.makeUnsafe(1)
  const couldntOpen = (error: unknown) =>
    new PickPathError({ message: `The dialog couldn't open: ${errorMessage(error)}` })
  return PathPicker.of({
    // The dialog holds the permit, not the fiber that asked: an interrupted pick leaves its
    // dialog on screen until the person closes it, and a pick asked meanwhile is refused.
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
          // Attached before the fiber awaits the dialog, so the permit is back by the time its
          // answer reaches the fiber, and a pick asked right after finds it.
          const giveBack = () => Effect.runSync(release)
          shown.then(giveBack, giveBack)
          const answer = yield* restore(Effect.tryPromise({ try: () => shown, catch: couldntOpen }))
          return yield* pickedOf(answer)
        }),
      ),
  })
}
