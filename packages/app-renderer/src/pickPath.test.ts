import { describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain } from "./fakeMain.ts"
import { type PathBrowse, pickPath } from "./pickPath.ts"

// A form's Browse…: the window asks main for the OS's dialog (`PickPath`),
// against a main that answers as a test says, and gives the text the field
// gets of what was picked. Each answer is the JSON main sends.

const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed")
const WORKING = "/work/sessions/1b9d6bcd"

/** Picks a path for a field that takes it as `browse` says, against a main whose dialog answers `answer`. */
const picking = (browse: PathBrowse, answer: unknown, folder: unknown = { folder: WORKING }) => {
  const main = fakeMain((tag) =>
    tag === "PickPath" ? answer : tag === "GetSessionFolder" ? folder : undefined,
  )
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const picked = yield* pickPath(engine, SESSION, browse)
        return { picked, asked: main.asked }
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )
}

const IN_WORKING = { kind: "folder", relativeTo: "working" } as const

describe("a form's Browse…", () => {
  it("starts the dialog in the working folder for a path relative to it, and gives a folder picked in it relative to it", async () => {
    const { picked, asked } = await picking(IN_WORKING, {
      _tag: "Picked",
      path: `${WORKING}/infra-live/modules`,
    })
    expect(picked).toEqual({ _tag: "Picked", text: "infra-live/modules" })
    expect(asked).toEqual([
      { tag: "GetSessionFolder", payload: { session: SESSION } },
      { tag: "PickPath", payload: { kind: "folder", startIn: WORKING } },
    ])
  })

  it("gives a path picked outside the working folder, or the working folder itself, whole, for the field's rule to say why it can't take it", async () => {
    for (const path of ["/Users/me/src/infra", WORKING, `${WORKING}-other/infra`])
      expect((await picking(IN_WORKING, { _tag: "Picked", path })).picked).toEqual({
        _tag: "Picked",
        text: path,
      })
  })

  it("places a Windows path in a Windows working folder", async () => {
    const working = "C:\\Users\\me\\AppData\\Roaming\\runbooks\\sessions\\1b9d6bcd"
    const { picked } = await picking(
      IN_WORKING,
      { _tag: "Picked", path: `${working}\\infra-live` },
      { folder: working },
    )
    expect(picked).toEqual({ _tag: "Picked", text: "infra-live" })
  })

  it("gives a path a field takes whole as it was picked, the dialog starting where the OS starts it, and asks for no folder", async () => {
    const { picked, asked } = await picking(
      { kind: "file" },
      { _tag: "Picked", path: "/Users/me/keys/sa.json" },
    )
    expect(picked).toEqual({ _tag: "Picked", text: "/Users/me/keys/sa.json" })
    expect(asked).toEqual([{ tag: "PickPath", payload: { kind: "file" } }])
  })

  it("gives that the person cancelled", async () => {
    expect((await picking(IN_WORKING, { _tag: "Cancelled" })).picked).toEqual({
      _tag: "Cancelled",
    })
  })

  it("says why no path came: main's words for the dialog, a closed session, a refusal, or a defect", async () => {
    const said = async (answer: unknown, folder?: unknown) =>
      (await picking(IN_WORKING, answer, folder)).picked
    expect(
      await said(
        fails({ _tag: "PickPathError", message: "The dialog couldn't open: the window is gone" }),
      ),
    ).toEqual({ _tag: "Failed", said: "The dialog couldn't open: the window is gone" })
    expect(
      await said({ _tag: "Cancelled" }, fails({ _tag: "UnknownSession", session: SESSION })),
    ).toEqual({
      _tag: "Failed",
      said: "This runbook's session closed, so no path was picked.",
    })
    expect(
      await said(
        fails({ _tag: "Forbidden", command: "PickPath", origin: "person", reason: "personOnly" }),
      ),
    ).toEqual({
      _tag: "Failed",
      said: "The engine doesn't take PickPath from this window, so no path was picked.",
    })
    expect(await said(dies({ name: "Error", message: "main fell over" }))).toEqual({
      _tag: "Failed",
      said: "The engine failed, so no path was picked: main fell over",
    })
  })
})
