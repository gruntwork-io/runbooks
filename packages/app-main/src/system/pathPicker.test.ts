import { describe, expect, it } from "bun:test"
import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron"
import { Effect, Exit, Fiber } from "effect"
import { PickPathError } from "@runbooks/core/errors"
import { LIMITS } from "@runbooks/core/protocol"
import { dialogPathPicker } from "./pathPicker.ts"

/** The app's window, as the dialog's parent: the picker only passes it on. */
const WINDOW = { title: "the app's window" } as unknown as BrowserWindow

/** A picker over a dialog that answers `answer`, and what it was shown, with which parent. */
const pickerAnswering = (answer: () => Promise<OpenDialogReturnValue>) => {
  const shown: Array<{ readonly parent: BrowserWindow; readonly options: OpenDialogOptions }> = []
  const picker = dialogPathPicker({
    window: WINDOW,
    dialog: {
      showOpenDialog: ((parent: BrowserWindow, options: OpenDialogOptions) => {
        shown.push({ parent, options })
        return answer()
      }) as never,
    },
  })
  return { picker, shown }
}

const picked =
  (...filePaths: ReadonlyArray<string>) =>
  () =>
    Promise.resolve({ canceled: false, filePaths: [...filePaths] })

describe("main's dialog to pick a path (PickPath)", () => {
  it("shows the OS's folder dialog, or its file dialog, over the app's window, starting where it is asked to", async () => {
    const { picker, shown } = pickerAnswering(picked("/Users/me/src/infra"))
    await Effect.runPromise(picker.pick({ kind: "folder", startIn: "/work/s1" }))
    await Effect.runPromise(picker.pick({ kind: "file" }))
    expect(shown).toEqual([
      {
        parent: WINDOW,
        options: {
          title: "Choose a Folder",
          properties: ["openDirectory"],
          defaultPath: "/work/s1",
        },
      },
      { parent: WINDOW, options: { title: "Choose a File", properties: ["openFile"] } },
    ])
  })

  it("answers the path picked, Windows' too, or that the person cancelled", async () => {
    for (const path of ["/Users/me/src/infra", "C:\\Users\\me\\infra", "\\\\host\\share\\infra"]) {
      const { picker } = pickerAnswering(picked(path))
      expect(await Effect.runPromise(picker.pick({ kind: "folder" }))).toEqual({
        _tag: "Picked",
        path,
      })
    }
    for (const answer of [
      { canceled: true, filePaths: [] },
      // A cancel wins over a path given with it.
      { canceled: true, filePaths: ["/Users/me"] },
      { canceled: false, filePaths: [] },
    ]) {
      const { picker } = pickerAnswering(() => Promise.resolve(answer))
      expect(await Effect.runPromise(picker.pick({ kind: "file" }))).toEqual({ _tag: "Cancelled" })
    }
  })

  it("refuses a path longer than the protocol takes, naming the limit, and one that isn't absolute, naming it", async () => {
    const longest = `/${"a".repeat(LIMITS.maxPickedPathLength - 1)}`
    const fits = pickerAnswering(picked(longest))
    expect(await Effect.runPromise(fits.picker.pick({ kind: "folder" }))).toEqual({
      _tag: "Picked",
      path: longest,
    })
    const long = pickerAnswering(picked(`${longest}a`))
    expect(await Effect.runPromise(Effect.flip(long.picker.pick({ kind: "folder" })))).toEqual(
      new PickPathError({
        message: "The path picked is 4,097 characters long; Runbooks takes one of at most 4,096.",
      }),
    )
    const relative = pickerAnswering(picked("src/infra"))
    expect(await Effect.runPromise(Effect.flip(relative.picker.pick({ kind: "folder" })))).toEqual(
      new PickPathError({
        message: `The dialog gave a path that isn't absolute, which Runbooks can't place: "src/infra".`,
      }),
    )
  })

  it("refuses a path with a control character in it, marking where, as a box would strip or hide it and show another path than the one entered, and takes the other characters a name may hold", async () => {
    // A line break, a tab, a carriage return, NUL, ESC, DEL and a C1 character.
    for (const [name, mark] of [
      ["\n", "[U+000A]"],
      ["\t", "[U+0009]"],
      ["\r", "[U+000D]"],
      ["\u0000", "[U+0000]"],
      ["\u001B", "[U+001B]"],
      ["\u007F", "[U+007F]"],
      ["\u0085", "[U+0085]"],
    ] as const) {
      const { picker } = pickerAnswering(picked(`/Users/me/in${name}fra`))
      expect(await Effect.runPromise(Effect.flip(picker.pick({ kind: "folder" })))).toEqual(
        new PickPathError({
          message: `The path picked has a control character in it, which a field can't hold: /Users/me/in${mark}fra. Rename it, or pick another.`,
        }),
      )
    }
    // Spaces, accents, a right-to-left name and a bidi override are no control characters: a name may hold them.
    for (const path of [
      "/Users/me/my infra",
      "/Users/me/caf\u00E9",
      "/Users/me/\u05E9\u05DC\u05D5\u05DD\u202Efra",
    ]) {
      const { picker } = pickerAnswering(picked(path))
      expect(await Effect.runPromise(picker.pick({ kind: "folder" }))).toEqual({
        _tag: "Picked",
        path,
      })
    }
  })

  it("says why when the dialog can't open", async () => {
    const { picker } = pickerAnswering(() => Promise.reject(new Error("the window is gone")))
    expect(await Effect.runPromise(Effect.flip(picker.pick({ kind: "folder" })))).toEqual(
      new PickPathError({ message: "The dialog couldn't open: the window is gone" }),
    )
  })

  it("shows one dialog at a time: a pick while one shows is refused, saying so, and the next after it shows", async () => {
    let close: (answer: OpenDialogReturnValue) => void = () => undefined
    const { picker, shown } = pickerAnswering(
      () =>
        new Promise((resolve) => {
          close = resolve
        }),
    )
    const first = Effect.runFork(picker.pick({ kind: "folder" }))
    await Effect.runPromise(Effect.yieldNow)
    expect(shown).toHaveLength(1)
    expect(await Effect.runPromise(Effect.flip(picker.pick({ kind: "file" })))).toEqual(
      new PickPathError({
        message: "A dialog to pick a path is already open: finish with it first.",
      }),
    )
    expect(shown).toHaveLength(1)
    close({ canceled: false, filePaths: ["/Users/me/src/infra"] })
    expect(await Effect.runPromise(Fiber.join(first))).toEqual({
      _tag: "Picked",
      path: "/Users/me/src/infra",
    })
    const next = Effect.runFork(picker.pick({ kind: "file" }))
    await Effect.runPromise(Effect.yieldNow)
    expect(shown).toHaveLength(2)
    close({ canceled: true, filePaths: [] })
    expect(Exit.isSuccess(await Effect.runPromise(Fiber.await(next)))).toBe(true)
  })

  it("gives the permit back once when a pick settles: the next pick shows, and a third asked while it shows is refused", async () => {
    const closers: Array<(answer: OpenDialogReturnValue) => void> = []
    const { picker, shown } = pickerAnswering(
      () =>
        new Promise((resolve) => {
          closers.push(resolve)
        }),
    )
    const first = Effect.runFork(picker.pick({ kind: "folder" }))
    await Effect.runPromise(Effect.yieldNow)
    closers[0]?.({ canceled: true, filePaths: [] })
    await Effect.runPromise(Fiber.await(first))
    const second = Effect.runFork(picker.pick({ kind: "folder" }))
    await Effect.runPromise(Effect.yieldNow)
    expect(shown).toHaveLength(2)
    // Forked, so a dialog it opens shows as a third in `shown` instead of hanging the test.
    const third = Effect.runFork(Effect.flip(picker.pick({ kind: "file" })))
    await Effect.runPromise(Effect.yieldNow)
    expect(shown).toHaveLength(2)
    expect(await Effect.runPromise(Fiber.join(third))).toEqual(
      new PickPathError({
        message: "A dialog to pick a path is already open: finish with it first.",
      }),
    )
    closers[1]?.({ canceled: true, filePaths: [] })
    expect(Exit.isSuccess(await Effect.runPromise(Fiber.await(second)))).toBe(true)
  })

  it("keeps one dialog at a time after a pick is interrupted: its dialog is still on screen, so the next pick is refused until the dialog closes, and the one after it shows", async () => {
    let close: (answer: OpenDialogReturnValue) => void = () => undefined
    const { picker, shown } = pickerAnswering(
      () =>
        new Promise((resolve) => {
          close = resolve
        }),
    )
    const first = Effect.runFork(picker.pick({ kind: "folder" }))
    await Effect.runPromise(Effect.yieldNow)
    expect(shown).toHaveLength(1)
    await Effect.runPromise(Fiber.interrupt(first))
    // The person has not closed the dialog: asking again must not stack another on it.
    const again = Effect.runFork(Effect.flip(picker.pick({ kind: "folder" })))
    await Effect.runPromise(Effect.yieldNow)
    expect(shown).toHaveLength(1)
    expect(await Effect.runPromise(Fiber.join(again))).toEqual(
      new PickPathError({
        message: "A dialog to pick a path is already open: finish with it first.",
      }),
    )
    close({ canceled: true, filePaths: [] })
    await Effect.runPromise(Effect.yieldNow)
    const next = Effect.runFork(picker.pick({ kind: "folder" }))
    await Effect.runPromise(Effect.yieldNow)
    expect(shown).toHaveLength(2)
    close({ canceled: true, filePaths: [] })
    expect(Exit.isSuccess(await Effect.runPromise(Fiber.await(next)))).toBe(true)
  })

  it("gives the permit back when the dialog can't open, whether it throws or rejects, so the next pick shows", async () => {
    for (const fails of [
      () => {
        throw new Error("the window is gone")
      },
      () => Promise.reject(new Error("the window is gone")),
    ]) {
      let broken = true
      const { picker, shown } = pickerAnswering(() => {
        if (broken) return fails()
        return Promise.resolve({ canceled: false, filePaths: ["/Users/me/src/infra"] })
      })
      expect(await Effect.runPromise(Effect.flip(picker.pick({ kind: "folder" })))).toEqual(
        new PickPathError({ message: "The dialog couldn't open: the window is gone" }),
      )
      broken = false
      expect(await Effect.runPromise(picker.pick({ kind: "folder" }))).toEqual({
        _tag: "Picked",
        path: "/Users/me/src/infra",
      })
      expect(shown).toHaveLength(2)
    }
  })
})
