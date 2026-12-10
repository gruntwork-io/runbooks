import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { FileSystem } from "../services/FileSystem.ts"
import { type EnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../test-utils/TestSpawner.ts"
import { asTask } from "../test-utils/views.ts"
import { Caller, type EventEnvelope, type FileChange } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const SECRET = "S3CRET-tok"
const done: BlockStatus = { _tag: "Done", outcome: "success" }

const form = (fields: ReadonlyArray<string>) =>
  ['<Form id="cfg">', "```yaml", ...fields, "```", "</Form>"].join("\n")

const field = (name: string, ...more: ReadonlyArray<string>) => [
  `- name: ${name}`,
  ...(more.some((line) => line.startsWith("type:")) ? [] : ["  type: string"]),
  ...more.map((line) => `  ${line}`),
]

const writing = (names: ReadonlyArray<string>, props = 'inputsId="cfg"') =>
  `<Script id="s" label="s" ${props} writesGenerated={${JSON.stringify(names.map((name) => [name, name]))}} />`

interface Ran {
  readonly generated: string
  readonly views: ReadonlyArray<ReadonlyArray<FileChange>>
  readonly agent: ReadonlyArray<FileChange>
  readonly told: ReadonlyArray<ReadonlyArray<FileChange>>
  readonly disk: Record<string, string>
}

const shown = (rb: EnvSession) => Effect.map(rb.view("s"), (view) => asTask(view).files ?? [])

const ran = (
  runbook: string,
  values: Record<string, string>,
  between: (rb: EnvSession) => Effect.Effect<unknown, unknown, Caller> = () => Effect.void,
): Promise<Ran> => {
  const disk: Record<string, string> = { [RUNBOOK]: runbook }
  return withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: {},
      fileSystem: Layer.succeed(FileSystem, testFileSystem(disk)),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
    },
    (rb) =>
      Effect.gen(function* () {
        if (runbook.includes('<Form id="cfg">')) {
          if (Object.keys(values).length > 0) yield* rb.set("cfg", values)
          expect(yield* rb.submit("cfg")).toMatchObject({ _tag: "Submitted" })
        }
        for (const id of ["o", "p"])
          if (runbook.includes(`<Script id="${id}"`)) expect(yield* rb.run(id)).toEqual(done)
        expect(yield* rb.run("s")).toEqual(done)
        const first = yield* shown(rb)
        yield* between(rb)
        const later = yield* shown(rb)
        const agent = yield* shown(rb).pipe(Effect.provideService(Caller, { origin: "agent" }))
        const events: ReadonlyArray<EventEnvelope> = yield* rb.close
        return {
          generated: rb.inputOf("s")?.roots.generated ?? "",
          views: [first, later],
          agent,
          told: events.flatMap(({ event }) => (event._tag === "FilesChanged" ? [event.files] : [])),
          disk,
        }
      }),
  )
}

const created = (generated: string, ...names: ReadonlyArray<string>): ReadonlyArray<FileChange> =>
  names.map((name) => ({ path: `${generated}/${name}`, change: "created" }))

describe("the files a task's view shows, named with a sensitive value it reads", () => {
  it("show each occurrence of a sensitive field's value as <redacted>, a plain one's as it is, to the person, the agent and in FilesChanged, with the real names on disk", async () => {
    const names = [`${SECRET}.txt`, "plain-visible.txt", `${SECRET}/x-${SECRET}${SECRET}.txt`]
    const { generated, views, agent, told, disk } = await ran(
      [form([...field("Token", "sensitive: true"), ...field("Plain")]), writing(names)].join(
        "\n\n",
      ),
      { Token: SECRET, Plain: "visible" },
    )
    const masked = created(
      generated,
      "<redacted>.txt",
      "plain-visible.txt",
      "<redacted>/x-<redacted>.txt",
    )
    expect({ views, agent, told }).toEqual({
      views: [masked, masked],
      agent: masked,
      told: [masked],
    })
    expect(names.map((name) => disk[`${generated}/${name}`])).toEqual(names)
  })

  it("hide a sensitive output the task reads, and a field's value a default derives from another block's sensitive output", async () => {
    const names = ["hunter2-OUT.txt", "hunter3-DER.txt", "derived-plain.txt"]
    const output = (id: string, value: string) =>
      `<Script id="${id}" label="${id}" writesOutput={["secret_token=${value}"]} declares={["secret_token"]} />`
    const { generated, views, told } = await ran(
      [
        output("o", "hunter2-OUT"),
        output("p", "hunter3-DER"),
        form([
          ...field("Derived", 'default: "{{ .outputs.p.secret_token }}"'),
          ...field("Plain", 'default: "derived-plain"'),
        ]),
        writing(names, 'inputsId="cfg" env={{ AUTH: "{{ .outputs.o.secret_token }}" }}'),
      ].join("\n\n"),
      {},
    )
    const masked = created(generated, "<redacted>.txt", "<redacted>.txt", "derived-plain.txt")
    expect({ views, told }).toEqual({ views: [masked, masked], told: [masked] })
  })

  it("hide each text of a sensitive list and of a sensitive map, its keys too", async () => {
    const names = ["alpha-ITEM.txt", "beta-ITEM.txt", "key-MAPPED.txt", "value-MAPPED.txt"]
    const { generated, views } = await ran(
      [
        form([
          ...field(
            "Items",
            "type: list",
            "sensitive: true",
            'default: ["alpha-ITEM", "beta-ITEM"]',
          ),
          ...field(
            "Pairs",
            "type: map",
            "sensitive: true",
            "default: { key-MAPPED: value-MAPPED }",
          ),
        ]),
        writing(names),
      ].join("\n\n"),
      {},
    )
    const masked = created(generated, ...names.map(() => "<redacted>.txt"))
    expect(views).toEqual([masked, masked])
  })

  it("keep the path's root, so it stays absolute, when a sensitive value is the root's own text", async () => {
    const { generated, views, told } = await ran(
      [form(field("Token", "sensitive: true")), writing(["a.txt"])].join("\n\n"),
      { Token: "/" },
    )
    const [shownPath] = views[0]?.map(({ path }) => path) ?? []
    expect({ shownPath, told: told.map((files) => files.map(({ path }) => path)) }).toEqual({
      shownPath: `${generated.replaceAll("/", "<redacted>").replace(/^<redacted>/u, "/")}<redacted>a.txt`,
      told: [[shownPath ?? ""]],
    })
  })

  it("still hide the value the run read once the field holds another, and the new one too", async () => {
    const names = [`${SECRET}.txt`, "NEXT-tok.txt"]
    const { generated, views } = await ran(
      [form(field("Token", "sensitive: true")), writing(names)].join("\n\n"),
      { Token: SECRET },
      (rb) => rb.set("cfg", { Token: "NEXT-tok" }),
    )
    expect(views).toEqual([
      created(generated, "<redacted>.txt", "NEXT-tok.txt"),
      created(generated, "<redacted>.txt", "<redacted>.txt"),
    ])
  })
})
