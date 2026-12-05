import { describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain } from "./fakeMain.ts"
import { makeSessionFolderStore, readSessionFolder, shortenedIn } from "./sessionFolder.ts"

// The session's working folder, as the window shows paths in it: a value
// in it starts with `session`, as today's output values do.

const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed")
const FOLDER = "/Users/me/Library/Application Support/runbooks/v1/sessions/dirs/1b9d6bcd"

describe("a path in the session's folder, as the window shows it", () => {
  it("starts with `session`, the folder itself is `session`, and a path anywhere else stays whole", () => {
    expect(shortenedIn(FOLDER, `${FOLDER}/infra`)).toBe("session/infra")
    expect(shortenedIn(FOLDER, `${FOLDER}/generated/vpc/main.tf`)).toBe(
      "session/generated/vpc/main.tf",
    )
    expect(shortenedIn(FOLDER, FOLDER)).toBe("session")
    expect(shortenedIn(FOLDER, "/Users/me/src/infra")).toBe("/Users/me/src/infra")
    expect(shortenedIn(FOLDER, "acme")).toBe("acme")
    expect(shortenedIn(FOLDER, "")).toBe("")
  })

  it("shortens only the whole folder: a sibling that shares its start, or a folder that holds it, stays whole", () => {
    for (const other of [`${FOLDER}-old/infra`, `${FOLDER}.bak`, `x${FOLDER}/infra`, `/Users/me`])
      expect(shortenedIn(FOLDER, other)).toBe(other)
  })

  it("leaves whole a folder that a name runs into before it, such as after a hyphen, a dot or a slash", () => {
    for (const other of [`pre-${FOLDER}/infra`, `a.${FOLDER}/infra`, `b/${FOLDER}/infra`])
      expect(shortenedIn(FOLDER, other)).toBe(other)
  })

  it("shortens the folder when the text goes on with a character no path name has, such as a space, a colon, a quote or a bracket", () => {
    for (const [text, shown] of [
      [`${FOLDER} is the folder`, "session is the folder"],
      [`folder: ${FOLDER}: gone`, "folder: session: gone"],
      [`"${FOLDER}"`, '"session"'],
      [`(${FOLDER})`, "(session)"],
      [`${FOLDER},${FOLDER}/b`, "session,session/b"],
    ] as const)
      expect(shortenedIn(FOLDER, text)).toBe(shown)
  })

  it("shortens each path in a value of several, as today's, and a folder written with a slash at its end", () => {
    expect(shortenedIn(FOLDER, `cloned ${FOLDER}/a and ${FOLDER}/b`)).toBe(
      "cloned session/a and session/b",
    )
    expect(shortenedIn(`${FOLDER}/`, `${FOLDER}/infra`)).toBe("session/infra")
  })

  it("shortens a Windows path in a Windows folder", () => {
    const windows = "C:\\Users\\me\\AppData\\Roaming\\runbooks\\v1\\sessions\\dirs\\1b9d6bcd"
    expect(shortenedIn(windows, `${windows}\\infra`)).toBe("session\\infra")
  })

  it("leaves a value whole while the window hasn't read the folder, or for a folder that is the root", () => {
    expect(shortenedIn(undefined, `${FOLDER}/infra`)).toBe(`${FOLDER}/infra`)
    expect(shortenedIn("/", "/etc/hosts")).toBe("/etc/hosts")
    expect(shortenedIn("", "/etc/hosts")).toBe("/etc/hosts")
  })
})

describe("the window reading the session's folder", () => {
  const reading = (answer: unknown) => {
    const main = fakeMain((tag) => (tag === "GetSessionFolder" ? answer : undefined))
    const folder = makeSessionFolderStore()
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          yield* readSessionFolder(engine, SESSION, folder.set)
          return { folder: folder.get(), asked: main.asked }
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  }

  it("keeps the folder the engine gives, asked once", async () => {
    expect(await reading({ folder: FOLDER })).toEqual({
      folder: FOLDER,
      asked: [{ tag: "GetSessionFolder", payload: { session: SESSION } }],
    })
  })

  it("keeps none when the engine gives none, so values show whole", async () => {
    for (const answer of [
      fails({ _tag: "UnknownSession", session: SESSION }),
      fails({
        _tag: "Forbidden",
        command: "GetSessionFolder",
        origin: "person",
        reason: "personOnly",
      }),
      dies({ name: "Error", message: "main fell over" }),
    ])
      expect((await reading(answer)).folder).toBeUndefined()
  })
})
