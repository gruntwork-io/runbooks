import { describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain, type FakeMain } from "./fakeMain.ts"
import { showRunbookFile } from "./runbookFile.ts"

const SESSION = "3fa85f64-5717-7562-b3fc-2c963f66afa6"
const OVERRIDE = String.fromCodePoint(0x202e)

const asked = (main: FakeMain) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(makeEngineClient(main.bridge), (engine) =>
        showRunbookFile(engine, Schema.decodeSync(SessionId)(SESSION)),
      ),
    ).pipe(Effect.timeout("2 seconds")),
  )

const goneAt = (file: string) =>
  asked(fakeMain(() => fails({ _tag: "RunbookFileGone", path: file })))

describe("the window asking the engine to show the runbook's file", () => {
  it("sends the session and nothing else, and says nothing when it worked", async () => {
    const main = fakeMain(() => null)
    expect(await asked(main)).toBeUndefined()
    expect(main.asked).toEqual([{ tag: "ShowRunbookFile", payload: { session: SESSION } }])
  })

  it.each([
    [
      "the session is gone",
      fails({ _tag: "UnknownSession", session: SESSION }),
      "This session is closed, so the folder was not opened. Open it again with Switch Session.",
    ],
    [
      "it takes this window for an agent",
      fails({
        _tag: "Forbidden",
        command: "ShowRunbookFile",
        origin: "agent",
        reason: "personOnly",
      }),
      "Runbooks can't do that from this window, so the folder was not opened. This is a fault in Runbooks: please report it. Details: ShowRunbookFile",
    ],
    [
      "the folder could not be opened",
      fails({ _tag: "OpenFolderError", message: "Runbooks could not open it." }),
      "Runbooks could not open it.",
    ],
    [
      "the call dies",
      dies({ name: "Error", message: "boom" }),
      "Something in Runbooks failed, so the folder was not opened. Quit and open it again; if it happens again, report an issue. Details: boom",
    ],
  ])("says why when %s", async (_, answer, line) => {
    expect(await asked(fakeMain(() => answer))).toBe(line)
  })

  it("says the engine did not answer when the message could not be sent", async () => {
    const main = fakeMain(() => undefined)
    const refusing: FakeMain = {
      ...main,
      bridge: {
        ...main.bridge,
        send: () => {
          throw new Error("over the bridge's cap")
        },
      },
    }
    expect(await asked(refusing)).toBe(
      "Runbooks stopped responding, so the folder was not opened. Quit and open it again. Details: The window couldn't send its request.",
    )
  })

  it.each([
    ["/work/demo/runbook.mdx", "runbook.mdx", "/work/demo"],
    ["/work/a\\b/runbook.mdx", "runbook.mdx", "/work/a\\b"],
    ["/runbook.mdx", "runbook.mdx", "/"],
    ["C:\\work\\demo\\runbook.mdx", "runbook.mdx", "C:\\work\\demo"],
    ["\\\\server\\share\\runbook.mdx", "runbook.mdx", "\\\\server\\share"],
  ])("names the file and its folder of %s when it isn't there", async (file, name, folder) => {
    expect(await goneAt(file)).toBe(
      `Runbooks can't find ${name} in ${folder}. It may have been moved or deleted.`,
    )
  })

  it("shows a hidden character in the folder and in the file's name as its code point", async () => {
    expect(await goneAt(`/work/in${OVERRIDE}fra/run${OVERRIDE}book.mdx`)).toBe(
      "Runbooks can't find run[U+202E]book.mdx in /work/in[U+202E]fra. It may have been moved or deleted.",
    )
  })
})
