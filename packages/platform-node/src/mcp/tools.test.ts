import { describe, expect, it } from "bun:test"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask, type TaskError, type TaskEvent } from "@runbooks/blocks-core/contract"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { type EngineClient, type SettingsChange } from "@runbooks/core/protocol"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { MCP_LIMITS, TOOLS, type ToolsServed, toolsFor } from "./contract.ts"
import { makeMcpServer } from "./tools.ts"

const RUNBOOK = "/rb/runbook.mdx"
const SECRET_FIELD = "s3cr3t-field-value"
const SECRET_OUTPUT = "s3cr3t-output-value"
const SECRET_TYPED = "s3cr3t-typed-in-a-wrong-place"
/** What `again`'s cancelled rerun writes, which no read shows. */
const SECRET_RERUN = "s3cr3t-of-a-cancelled-run"

type Script = () => Stream.Stream<TaskEvent<string>, TaskError>

/** 200 lines of 16,000 characters: a log page of all of them is over MCP_LIMITS.maxResultChars. */
const LOUD = Array.from({ length: 200 }, (_, i) => `${i} `.padEnd(16_000, "x"))

/** `again`'s runs so far. */
let againRuns = 0

const greeting: Script = () =>
  Stream.make(
    { _tag: "Log", stream: "stdout", line: "hello" },
    { _tag: "Output", key: "greeting", value: "hi" },
    { _tag: "Output", key: "secret_token", value: SECRET_OUTPUT },
  )

const SCRIPTS: Readonly<Record<string, Script>> = {
  greet: greeting,
  /** Greets, then on each later run writes other outputs and runs until it is cancelled. */
  again: () =>
    againRuns++ === 0
      ? greeting()
      : Stream.make(
          { _tag: "Output", key: "greeting", value: "bye" },
          { _tag: "Output", key: "secret_token", value: SECRET_RERUN },
        ).pipe(Stream.concat(Stream.never)),
  loud: () =>
    Stream.fromIterable(LOUD.map((line) => ({ _tag: "Log", stream: "stdout", line }) as const)),
  regions: () => Stream.make({ _tag: "Output", key: "names", value: '["us-east-1", "eu-west-1"]' }),
}

/** The toy registry, with `<Run>` running the script its `command` names; an output named `secret…` is sensitive. */
const REGISTRY = {
  ...TOY_REGISTRY,
  Run: defineTask({
    ...TOY_REGISTRY.Run,
    outputs: (p) =>
      Object.fromEntries(
        (p.outputs ?? []).map((key) => [key, { sensitive: key.startsWith("secret") }]),
      ),
    run: (p) => SCRIPTS[p.command ?? ""]?.() ?? Stream.empty,
  }),
  /** A toy `<Run>` whose clean success finishes the session (`TaskBlock.finishesSession`). */
  Wrap: defineTask({ ...TOY_REGISTRY.Run, name: "Wrap", finishesSession: true }),
}

const RUNBOOK_TEXT = [
  [
    '<Form id="config">',
    "```yaml",
    "- name: region",
    "  type: string",
    "  default: us-east-1",
    "- name: password",
    "  type: string",
    "  sensitive: true",
    `  default: ${SECRET_FIELD}-default`,
    "```",
    "</Form>",
  ].join("\n"),
  '<Run id="greet" command="greet" outputs={["greeting", "secret_token"]} />',
  '<Run id="loud" command="loud" />',
].join("\n\n")

/** A block that runs again until cancelled, one that names it in `dependsOn`, and one that reads its output. */
const AGAIN = "/rb/again.mdx"
const AGAIN_TEXT = [
  '<Run id="again" command="again" outputs={["greeting", "secret_token"]} />',
  '<Run id="after" command="greet" dependsOn={["again"]} />',
  '<Run id="reply" command="reply {{ .outputs.again.greeting }}" />',
].join("\n\n")

/** A runbook whose one block finishes the session. */
const FINISHING = "/rb/finishing.mdx"

/** A runbook whose one block is a form with a field only its view sets (`Field.setBy`). */
const ASKING = "/rb/asking.mdx"

/** A form with a field only the person sets (`Field.setBy`), whose default reads another field. */
const PERSONS = "/rb/persons.mdx"
const PERSONS_TEXT = [
  '<Form id="pick">',
  "```yaml",
  "- name: project",
  "  type: string",
  "  default: acme",
  "- name: checkout",
  "  type: string",
  "  setBy: person",
  '  default: "/home/{{ .project }}"',
  "```",
  "</Form>",
].join("\n")

/** A form whose defaults read its other fields, a sensitive one too, and whose dropdown's options are an output. */
const LINKED = "/rb/linked.mdx"
const LINKED_TEXT = [
  '<Run id="regions" command="regions" outputs={["names"]} />',
  [
    '<Form id="config">',
    "```yaml",
    "- name: project",
    "  type: string",
    "  default: acme",
    "- name: bucket",
    "  type: string",
    '  default: "{{ .project }}-state"',
    "- name: password",
    "  type: string",
    "  sensitive: true",
    `  default: ${SECRET_FIELD}-default`,
    "- name: login",
    "  type: string",
    '  default: "admin:{{ .password }}"',
    "- name: region",
    "  type: enum",
    "  optionsFrom: { block: regions, output: names }",
    "  default: eu-west-1",
    "```",
    "</Form>",
  ].join("\n"),
].join("\n\n")

/** A runbook whose one block signs in to a git host, which a person may type. */
const SIGNIN = "/rb/signin.mdx"

/** `<GitLogin>`'s provider: a token sign-in, at a host it lists or one the person types. */
const gitProvider = (): ScriptedProvider => ({
  info: {
    methods: [
      {
        name: "token",
        label: "Token",
        fields: [{ name: "token", label: "Token", required: true, secret: true }],
      },
    ],
    levels: [
      {
        name: "host",
        label: "Host",
        chosen: "beforeSignIn",
        typed: { label: "Other instance…", placeholder: "git.example.com" },
      },
    ],
    sources: [],
    requirements: [],
    names: ["GITHUB_TOKEN"],
  },
  targets: (_level, _parent, typed) =>
    Option.match(typed, {
      onNone: () => Effect.succeed([{ id: "github.com", name: "github.com" }]),
      // Only the person types a host: an agent's never reaches the provider.
      onSome: (host) => Effect.die(new Error(`An agent's host ${host} reached the provider.`)),
    }),
  signIn: (_method, _fields, { pins }) =>
    Stream.make({
      _tag: "SignedIn",
      identity: {
        principal: "octocat",
        kind: "user",
        method: "token",
        targets: { host: { id: pins.host ?? "", name: pins.host ?? "" } },
      },
    }),
  env: Effect.succeed({ values: [], expiresAt: Option.none() }),
})

const served = (settings: SettingsChange) =>
  serveEngine({
    registry: REGISTRY,
    appVersion: "0.31.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provideMerge(testSettingsStore(settings)),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provide(testCredentialProviders({ git: gitProvider }, [])),
    Layer.provide(testSessionStore()),
    Layer.provide(
      makeTestFileSystem({
        [RUNBOOK]: RUNBOOK_TEXT,
        [FINISHING]: '<Wrap id="done" />',
        [ASKING]: '<Ask id="where" question="Region?" answers={["region"]} />',
        [PERSONS]: PERSONS_TEXT,
        [LINKED]: LINKED_TEXT,
        [AGAIN]: AGAIN_TEXT,
        [SIGNIN]: '<GitLogin id="git" />',
      }),
    ),
  )

/** Agents may drive the app; their runs wait for the person's approval, as the setting's default has it. */
const AGENTS: SettingsChange = { agentAccess: true }

interface Harness {
  readonly mcp: Client
  /** The person's own client, for what only a person does: open, trust, type a secret. */
  readonly person: <A, E>(command: (client: EngineClient) => Effect.Effect<A, E>) => Promise<A>
}

/**
 * Runs `use` with an MCP client of the tools over an agent's engine client,
 * served beside a window unless `where` says otherwise, and a person's client.
 */
const withTools = (
  settings: SettingsChange,
  use: (harness: Harness) => Promise<void>,
  where: ToolsServed = "window",
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const person = yield* makeInProcessClient("person")
      const agent = yield* makeInProcessClient("agent")
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      yield* Effect.promise(() => makeMcpServer(agent, "0.31.0", where).connect(serverSide))
      const mcp = new Client({ name: "test", version: "0.0.0" })
      yield* Effect.acquireRelease(
        Effect.promise(() => mcp.connect(clientSide)),
        () => Effect.promise(() => mcp.close()),
      )
      yield* Effect.tryPromise(() =>
        use({ mcp, person: (command) => Effect.runPromise(command(person)) }),
      )
    }).pipe(Effect.scoped, Effect.provide(served(settings))),
  )

/** Opens the runbook as the person and trusts it: what the CLI does with the runbooks it is given. */
const openTrusted = (client: EngineClient, path = RUNBOOK) =>
  Effect.gen(function* () {
    const result = yield* client.OpenSession({ path })
    if (result._tag !== "Opened") throw new Error("the runbook did not open")
    const { session } = result.session
    yield* client.TrustSession({ session, hash: result.session.trust.hash })
    return session
  })

const call = async (mcp: Client, name: string, args: Record<string, unknown>) => {
  const result = await mcp.callTool({ name, arguments: args })
  const content = result.content as ReadonlyArray<{ readonly type: string; readonly text: string }>
  return {
    isError: result.isError === true,
    text: content.map((part) => part.text).join("\n"),
    structured: result.structuredContent as Record<string, any> | undefined,
  }
}

const blockId = Schema.decodeSync(BlockId)

describe("the MCP tools", () => {
  it("lists one tool per agent command, each taking no key its payload lacks and answering a result", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const described = Object.values(TOOLS)
      expect(tools.map((tool) => tool.name).sort()).toEqual(described.map((t) => t.name).sort())
      for (const tool of tools) {
        const descriptor = described.find((t) => t.name === tool.name)
        expect(tool.title).toBe(descriptor?.title)
        expect(tool.description).toBe(descriptor?.description)
        expect(tool.inputSchema.additionalProperties).toBe(false)
        // No struct, however deep, takes a key it does not name.
        expect(JSON.stringify(tool.inputSchema)).not.toContain('"additionalProperties":true')
        expect(tool.outputSchema?.required).toEqual(["result"])
        expect(tool.annotations?.readOnlyHint).toBe(descriptor?.hints.readOnlyHint)
        expect(tool.annotations?.destructiveHint).toBe(descriptor?.hints.destructiveHint)
      }
      // A command that answers nothing answers null.
      const reset = tools.find((tool) => tool.name === "reset_block")
      expect(reset?.outputSchema?.properties).toEqual({ result: { type: "null" } })
    })
  })

  // The human's ruling 13 (2026-12-02), verbatim: "Your answer to GitClone's folder question approves an agent's run A. Keep: one answer approves | Note: If run in headless mode- there doesn't need to be a confirmation here. Does it make sense to simplify the contract to skip the approval?"
  it("says where no window is open that nothing awaits approval and the agent answers a folder's question itself, and beside the window that the person answers there, with the same tools either way", async () => {
    const listed = async (where: ToolsServed) => {
      let said = {
        tools: [] as Awaited<ReturnType<Client["listTools"]>>["tools"],
        instructions: "",
      }
      await withTools(
        AGENTS,
        async ({ mcp }) => {
          said = { tools: (await mcp.listTools()).tools, instructions: mcp.getInstructions() ?? "" }
        },
        where,
      )
      const of = (name: string) => said.tools.find((tool) => tool.name === name)?.description ?? ""
      return { ...said, of }
    }
    const [headless, window] = [await listed("headless"), await listed("window")]
    // The same tools and schemas, each tool's words as toolsFor gives them.
    expect(headless.tools.map((tool) => [tool.name, tool.inputSchema, tool.outputSchema])).toEqual(
      window.tools.map((tool) => [tool.name, tool.inputSchema, tool.outputSchema]),
    )
    for (const [where, said] of [
      ["headless", headless],
      ["window", window],
    ] as const)
      expect(Object.fromEntries(said.tools.map((tool) => [tool.name, tool.description]))).toEqual(
        Object.fromEntries(
          Object.values(toolsFor(where)).map((tool) => [tool.name, tool.description]),
        ),
      )

    // No window: nothing sends the agent to one, or to wait for an answer from one.
    expect(headless.of("run_block")).toContain(
      "No window is open, so nothing awaits the person's approval: `confirmAgentRuns` is off, and what you ask starts at once.",
    )
    expect(headless.of("run_block")).toContain(
      'No window is open to answer; send `existingFolder: { choice: "use", ahead: true }` or choose another local path, and run it again, or withdraw the question with cancel_block.',
    )
    expect(headless.of("act_on_block")).toContain("use or forget a login. At a ChoosingTarget")
    expect(headless.of("act_on_block")).toContain(
      "No window is open, so nothing awaits the person's approval: `confirmAgentRuns` is off, and what you ask starts at once.",
    )
    expect(headless.of("open_session")).toContain(
      "and no window is open to trust one in: only the runbooks `runbooks mcp` was started with are trusted, and one you open stays untrusted.",
    )
    expect(headless.instructions).toContain(
      "No window is open: nothing awaits the person's approval, and you answer a block's question yourself.",
    )
    for (const text of [
      headless.of("run_block"),
      headless.of("act_on_block"),
      headless.of("open_session"),
      headless.instructions,
    ]) {
      expect(text).not.toContain("wait_for_block")
      expect(text).not.toContain("may await")
      expect(text).not.toContain("now, in the window")
    }

    // Beside the window, the person answers there.
    expect(window.of("run_block")).toContain(
      "AwaitingApproval means the person approves or denies it in the window: follow with wait_for_block",
    )
    expect(window.of("run_block")).toContain(
      'The person may answer in the window: follow with wait_for_block. Or answer it yourself: run it again with `existingFolder: { choice: "use", path }`',
    )
    expect(window.of("act_on_block")).toContain("so an agent's may await the person's approval.")
    expect(window.of("open_session")).toContain(
      "as it is now, in the window: one you open is untrusted",
    )
    expect(window.instructions).toContain(
      "tell them to answer in the Runbooks window, then wait_for_block.",
    )
    // Wherever served, an agent never deletes a folder.
    for (const said of [headless, window])
      expect(said.of("run_block")).toContain(
        "Only the person deletes a folder: an agent's `delete` is Forbidden.",
      )
  })

  it("answers a success as { result }, its text the same JSON, and a typed error as { error }", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const { name } = await person((client) => client.GetSession({ session }))
      const listed = await call(mcp, "list_sessions", {})
      expect(listed.isError).toBe(false)
      expect(name).toMatch(/^[a-z]+-[a-z]+$/)
      expect(listed.structured).toEqual({
        result: [{ session, name, path: RUNBOOK, blocks: 3, openedBy: "person" }],
      })
      expect(JSON.parse(listed.text)).toEqual(listed.structured)
      expect(await call(mcp, "get_session", { session: "nope" })).toMatchObject({
        isError: true,
        structured: { error: { _tag: "UnknownSession", session: "nope" } },
      })
      expect(await call(mcp, "close_session", { session })).toMatchObject({
        isError: true,
        structured: {
          error: { _tag: "Forbidden", command: "CloseSession", reason: "openedByPerson" },
        },
      })
      expect((await call(mcp, "reset_block", { session, block: "greet" })).structured).toEqual({
        result: null,
      })
    })
  })

  it("sends every call as an agent: with confirmAgentRuns on, a run waits for the person's approval", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const run = await call(mcp, "run_block", { session, block: "greet" })
      expect(run.structured?.result._tag).toBe("AwaitingApproval")
      const view = await call(mcp, "get_session", { session })
      const greet = view.structured?.result.blocks.find(
        (b: { block: string }) => b.block === "greet",
      )
      expect(greet?.approval).toEqual({
        approval: run.structured?.result.approval,
        block: "greet",
        action: "run",
      })
      // No argument chooses who calls.
      const claimed = await call(mcp, "run_block", { session, block: "greet", origin: "person" })
      expect(claimed.isError).toBe(true)
      expect(claimed.text).toContain("origin")
    })
  })

  it("describes what to do with an existing folder, saying an agent's delete is Forbidden, the folder a reply names, and what an answer ahead skips", async () => {
    await withTools(AGENTS, async ({ mcp }) => {
      const { tools } = await mcp.listTools()
      const run = tools.find((tool) => tool.name === "run_block")
      type Described = { readonly description?: string }
      const answer = run?.inputSchema.properties?.["existingFolder"] as
        | (Described & {
            readonly anyOf?: ReadonlyArray<{
              readonly properties?: Record<string, Described>
              readonly required?: ReadonlyArray<string>
            }>
          })
        | undefined
      expect(answer?.description).toContain("an agent's delete is Forbidden")
      // A reply, with the folder's path, or an answer ahead, saying so: each needs its key.
      const [reply, ahead] = answer?.anyOf ?? []
      expect([reply?.required, ahead?.required]).toEqual([
        ["choice", "path"],
        ["choice", "ahead"],
      ])
      for (const variant of [reply, ahead])
        expect(variant?.properties?.["choice"]?.description).toContain(
          "an agent's is Forbidden, deletesFolder",
        )
      expect(reply?.properties?.["path"]?.description).toContain("existingFolder.path")
      expect(ahead?.properties?.["ahead"]?.description).toContain(
        "It skips the question and its checks",
      )
      expect(run?.description).toContain("`ahead: true` in place of `path`")
    })
  })

  it("refuses an agent's delete of an existing folder as Forbidden, whatever the block", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const run = await call(mcp, "run_block", {
        session,
        block: "greet",
        existingFolder: { choice: "delete", ahead: true },
      })
      expect(run).toMatchObject({
        isError: true,
        structured: {
          error: { _tag: "Forbidden", command: "RunBlock", reason: "deletesFolder" },
        },
      })
      // An answer that left out its folder's path is no answer ahead: it doesn't decode.
      const pathless = await call(mcp, "run_block", {
        session,
        block: "greet",
        existingFolder: { choice: "use" },
      })
      expect(pathless.isError).toBe(true)
      expect(pathless.text).toContain("Input validation error")
      expect(pathless.text).toContain("existingFolder")
      const view = await call(mcp, "get_block", { session, block: "greet" })
      expect(view.structured?.result.approval).toBeUndefined()
      expect(view.structured?.result.log).toBeUndefined()
    })
  })

  it("refuses arguments that do not decode before the engine sees them, naming each path and quoting no value", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      const before = await person((client) => client.GetSession({ session }))
      const malformed = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: SECRET_TYPED,
        token: SECRET_TYPED,
      })
      expect(malformed.isError).toBe(true)
      expect(malformed.text).toContain("Input validation error")
      expect(malformed.text).toContain("values")
      expect(malformed.text).toContain("token")
      const nested = await call(mcp, "act_on_block", {
        session,
        block: "config",
        action: { _tag: "Cancel", password: SECRET_TYPED },
      })
      expect(nested.isError).toBe(true)
      expect(nested.text).toContain("password")
      const tooMany = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`f${i}`, SECRET_TYPED])),
      })
      expect(tooMany.isError).toBe(true)
      expect(tooMany.text).toContain("Expected at most 256 values, got 257.")
      // A value of more elements than MCP_LIMITS.maxArgumentElements is refused before it is decoded.
      const wide = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: {
          region: Array.from({ length: MCP_LIMITS.maxArgumentElements }, () => SECRET_TYPED),
        },
      })
      expect(wide.isError).toBe(true)
      expect(wide.text).toContain(
        `more than the maximum of ${MCP_LIMITS.maxArgumentElements} elements`,
      )
      for (const refused of [malformed, nested, tooMany, wide]) {
        expect(refused.text).not.toContain(SECRET_TYPED)
        expect(JSON.stringify(refused.structured ?? {})).not.toContain(SECRET_TYPED)
      }
      expect(await person((client) => client.GetSession({ session }))).toEqual(before)
    })
  })

  it("rejects an agent's value for a field the block's view sets, and says so in the field", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, ASKING))
      const set = await call(mcp, "set_inputs", {
        session,
        block: "where",
        values: { region: "us-east-1" },
      })
      expect(set.structured?.result.rejected).toEqual({
        region: '"region" is set by the block\'s view in the window, not by an agent.',
      })
      const block = await call(mcp, "get_block", { session, block: "where" })
      expect(block.structured?.result.fields).toEqual([
        expect.objectContaining({ name: "region", readOnly: "view" }),
      ])
      expect(block.structured?.result.fields[0]).not.toHaveProperty("value")
    })
  })

  it("rejects an agent's value and its parts for a field only the person sets, and enters neither", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, PERSONS))
      const set = await call(mcp, "set_inputs", {
        session,
        block: "pick",
        values: { checkout: "/tmp/elsewhere" },
      })
      const parts = await call(mcp, "set_inputs", {
        session,
        block: "pick",
        values: {},
        parts: { checkout: [{ key: "inputs.project", value: "elsewhere" }] },
      })
      const refused = {
        checkout: '"checkout" is set by the person, in the window, not by an agent.',
      }
      expect(set.structured?.result.rejected).toEqual(refused)
      expect(parts.structured?.result.rejected).toEqual(refused)
      const block = await call(mcp, "get_block", { session, block: "pick" })
      const checkout = block.structured?.result.fields.find(
        (field: Record<string, unknown>) => field["name"] === "checkout",
      )
      expect(checkout).toMatchObject({
        setBy: "person",
        resolvedValue: { _tag: "Shown", value: "/home/acme" },
      })
      expect(checkout?.parts?.[0]?.value[1]).toMatchObject({
        _tag: "Part",
        key: "inputs.project",
        state: { _tag: "Ready", value: { _tag: "Shown", value: "acme" } },
      })
    })
  })

  it("says, through each tool's schema, which run finished the session: get_session's `finished` and read_events' SessionFinished", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, FINISHING))
      expect((await call(mcp, "get_session", { session })).structured?.result).not.toHaveProperty(
        "finished",
      )
      await person((client) =>
        Effect.andThen(client.RunBlock({ session, block: blockId("done") }), () =>
          client.WaitForBlock({ session, block: blockId("done"), timeoutMillis: 10_000 }),
        ),
      )
      const view = await call(mcp, "get_session", { session })
      expect(view.isError).toBe(false)
      const finished = view.structured?.result.finished
      expect(finished).toEqual({ at: expect.any(String), block: "done" })
      const read = await call(mcp, "read_events", { session, limit: 1000 })
      const ended = read.structured?.result.events.filter(
        (envelope: { event: { _tag: string } }) => envelope.event._tag === "SessionFinished",
      )
      expect(ended).toEqual([
        expect.objectContaining({
          at: finished.at,
          event: { _tag: "SessionFinished", block: "done" },
        }),
      ])
    })
  })

  it("shows an agent a level that takes a typed target, in get_block and act_on_block's description, and takes only an id it lists from it", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const { tools } = await mcp.listTools()
      expect(tools.find((tool) => tool.name === "act_on_block")?.description).toContain(
        "At a ChoosingTarget `level` with `typed`, an agent chooses only an `id` in `options`",
      )
      expect(
        JSON.stringify(tools.find((tool) => tool.name === "get_block")?.outputSchema),
      ).toContain('"typed"')
      const session = await person((client) => openTrusted(client, SIGNIN))
      const git = blockId("git")
      const stateOf = async () =>
        (await call(mcp, "get_block", { session, block: "git" })).structured?.result.credential
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "SignedOut"; i++) await Bun.sleep(10)
      // A secret is typed by a person.
      await person((client) =>
        client.ActOnCredential({
          session,
          block: git,
          action: { _tag: "SignIn", method: "token", fields: { token: Redacted.make("tok") } },
        }),
      )
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "ChoosingTarget"; i++)
        await Bun.sleep(10)
      expect(await stateOf()).toEqual({
        _tag: "ChoosingTarget",
        level: {
          name: "host",
          label: "Host",
          chosen: "beforeSignIn",
          typed: { label: "Other instance…", placeholder: "git.example.com" },
        },
        options: [{ id: "github.com", name: "github.com" }],
        chosen: {},
      })
      const choose = (id: string) =>
        call(mcp, "act_on_block", {
          session,
          block: "git",
          action: { _tag: "ChooseTarget", level: "host", id },
        })
      expect((await choose("git.example.com")).structured).toEqual({
        result: {
          _tag: "NotOffered",
          field: "id",
          value: null,
          offered: ["github.com"],
          message:
            "Host: only the person types one the block does not list, in the window. Choose one it lists.",
        },
      })
      expect((await choose("github.com")).structured).toEqual({ result: { _tag: "Accepted" } })
      for (let i = 0; i < 100 && (await stateOf())?._tag !== "Ready"; i++) await Bun.sleep(10)
      expect(await stateOf()).toMatchObject({
        _tag: "Ready",
        identity: { targets: { host: { id: "github.com" } } },
      })
    })
  })

  it("answers a result over MCP_LIMITS.maxResultChars as ResultTooLarge, naming its size", async () => {
    await withTools(AGENTS, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      await person((client) =>
        Effect.andThen(client.RunBlock({ session, block: blockId("loud") }), () =>
          client.WaitForBlock({ session, block: blockId("loud"), timeoutMillis: 10_000 }),
        ),
      )
      const whole = await call(mcp, "get_block", { session, block: "loud", logLimit: 200 })
      expect(whole.isError).toBe(true)
      expect(whole.structured?.error).toMatchObject({
        _tag: "ResultTooLarge",
        limit: MCP_LIMITS.maxResultChars,
      })
      expect(whole.structured?.error.chars).toBeGreaterThan(MCP_LIMITS.maxResultChars)
      const page = await call(mcp, "get_block", { session, block: "loud", logLimit: 10 })
      expect(page.structured?.result.log.lines).toHaveLength(10)
    })
  })

  it("holds no sensitive value in any result: a field's value and default, and an output, read through every tool", async () => {
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
      const session = await person(openTrusted)
      await person((client) =>
        Effect.gen(function* () {
          yield* client.SetValues({
            session,
            block: blockId("config"),
            values: { password: SECRET_FIELD },
          })
          yield* client.RunBlock({ session, block: blockId("config") })
        }),
      )
      expect(
        (await call(mcp, "run_block", { session, block: "greet" })).structured?.result,
      ).toMatchObject({ _tag: "Started" })
      const reads: Array<[string, Record<string, unknown>]> = [
        ["list_sessions", {}],
        ["get_session", { session }],
        ["get_document", { session }],
        ["get_outputs", { session }],
        ["read_events", { session, limit: 1000 }],
        ["get_settings", {}],
        ["wait_for_block", { session, block: "greet", timeoutMillis: 10_000 }],
        ...["config", "greet", "loud"].flatMap(
          (block): Array<[string, Record<string, unknown>]> => [
            ["get_block", { session, block, logLimit: 10 }],
            ["get_script_files", { session, block }],
          ],
        ),
        ["confirm_inputs", { session, block: "config" }],
      ]
      const seen: Array<string> = []
      for (const [name, args] of reads) {
        const { text, structured } = await call(mcp, name, args)
        seen.push(text, JSON.stringify(structured ?? {}))
      }
      const all = seen.join("\n")
      expect(all).toContain("greeting")
      expect(all).toContain('"hi"')
      for (const secret of [SECRET_FIELD, SECRET_OUTPUT]) expect(all).not.toContain(secret)
    })
  })

  // The human's ruling on #1571 (2026-12-01): a cancelled rerun of a done
  // block is no longer done, but a block that reads its outputs still can.
  it("shows a cancelled rerun as Cancelled, with the outputs of the done run before it, a sensitive one Hidden, which only a block that reads them runs with", async () => {
    againRuns = 0
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, AGAIN))
      await call(mcp, "run_block", { session, block: "again" })
      await call(mcp, "wait_for_block", { session, block: "again", timeoutMillis: 10_000 })
      expect(
        (await call(mcp, "run_block", { session, block: "again" })).structured?.result,
      ).toMatchObject({ _tag: "Started" })
      expect(
        (await call(mcp, "cancel_block", { session, block: "again" })).structured?.result,
      ).toBe("cancelled")

      const kept = { greeting: { _tag: "Shown", value: "hi" }, secret_token: { _tag: "Hidden" } }
      const again = await call(mcp, "get_block", { session, block: "again" })
      expect(again.structured?.result.status).toEqual({
        _tag: "Failed",
        error: { _tag: "TaskCancelled" },
      })
      expect(again.structured?.result.outputs).toEqual(kept)
      expect(again.structured?.result.keptOutputs).toBe(true)
      const outputs = await call(mcp, "get_outputs", { session })
      expect(outputs.structured?.result).toEqual({ again: kept })
      const statusOf = async (block: string) =>
        (await call(mcp, "get_block", { session, block })).structured?.result.status
      expect(await statusOf("after")).toEqual({
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: "again", capability: "run" }],
      })
      expect(await statusOf("reply")).toEqual({ _tag: "Idle" })
      const events = await call(mcp, "read_events", { session, limit: 1000 })
      const published = events.structured?.result.events.flatMap(
        ({ event }: { event: { _tag: string; outputs?: unknown } }) =>
          event._tag === "OutputsPublished" ? [event.outputs] : [],
      )
      expect(published).toEqual([kept, kept])
      const seen = [again, outputs, events].map(({ text }) => text).join("\n")
      for (const secret of [SECRET_OUTPUT, SECRET_RERUN]) expect(seen).not.toContain(secret)
      expect(seen).not.toContain("bye")
    })
  })

  it("shows what a linked default, or a value typed with `{{ }}`, comes to, and its parts, a sensitive one Hidden, and options from an output once its block runs; takes a value in place of a part", async () => {
    await withTools({ agentAccess: true, confirmAgentRuns: false }, async ({ mcp, person }) => {
      const session = await person((client) => openTrusted(client, LINKED))
      const seen: Array<string> = []
      const fields = async () => {
        const { text, structured } = await call(mcp, "get_block", { session, block: "config" })
        seen.push(text)
        const listed: Array<Record<string, any>> = structured?.result.fields ?? []
        return Object.fromEntries(listed.map((field) => [field["name"], field]))
      }
      const before = await fields()
      expect(before["bucket"]?.resolvedValue).toEqual({ _tag: "Shown", value: "acme-state" })
      expect(before["login"]?.resolvedValue).toEqual({ _tag: "Hidden" })
      expect(before["region"]).not.toHaveProperty("options")
      expect(before["region"]?.unresolved).toEqual([
        "Waits for regions to run: the options are its output names.",
      ])

      await call(mcp, "set_inputs", { session, block: "config", values: { project: "shop" } })
      expect((await call(mcp, "run_block", { session, block: "regions" })).isError).toBe(false)
      await call(mcp, "wait_for_block", { session, block: "regions", timeoutMillis: 10_000 })
      const after = await fields()
      expect(after["bucket"]?.resolvedValue).toEqual({ _tag: "Shown", value: "shop-state" })
      expect(after["region"]?.options).toEqual(["us-east-1", "eu-west-1"])
      expect(after["region"]?.unresolved).toEqual([])

      // A value it types with `{{ }}` in it renders as a default does: it sees both.
      const typed = "{{ .project }}-logs"
      await call(mcp, "set_inputs", { session, block: "config", values: { bucket: typed } })
      const own = await fields()
      expect(own["bucket"]?.value).toEqual({ _tag: "Shown", value: typed })
      expect(own["bucket"]?.resolvedValue).toEqual({ _tag: "Shown", value: "shop-logs" })
      // It sees the template's parts, and enters a value in place of one.
      expect(own["bucket"]?.parts?.[0]?.value[0]).toMatchObject({
        _tag: "Part",
        key: "inputs.project",
        written: "{{ .project }}",
        state: { _tag: "Ready", value: { _tag: "Shown", value: "shop" } },
      })
      const part = await call(mcp, "set_inputs", {
        session,
        block: "config",
        values: {},
        parts: { bucket: [{ key: "inputs.project", value: "web" }] },
      })
      expect(part.structured?.result.rejected).toEqual({})
      const entered = await fields()
      expect(entered["bucket"]?.resolvedValue).toEqual({ _tag: "Shown", value: "web-logs" })
      expect(seen.join("\n")).not.toContain(SECRET_FIELD)
    })
  })

  it("stops a command when the agent cancels its call, and answers a defect as a tool error", async () => {
    let stopped = false
    // Only the two commands this test sends; the tools reach no other.
    const client = {
      WaitForBlock: () =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (stopped = true)))),
      GetSettings: () => Effect.die(new Error("the settings store broke")),
    } as unknown as EngineClient
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await makeMcpServer(client, "0.31.0", "window").connect(serverSide)
    const mcp = new Client({ name: "test", version: "0.0.0" })
    await mcp.connect(clientSide)
    try {
      const cancel = new AbortController()
      const waiting = mcp.callTool(
        { name: "wait_for_block", arguments: { session: "s", block: "b" } },
        { signal: cancel.signal },
      )
      await Bun.sleep(50)
      cancel.abort()
      expect(
        await waiting.then(
          () => "answered",
          () => "cancelled",
        ),
      ).toBe("cancelled")
      for (let i = 0; i < 100 && !stopped; i++) await Bun.sleep(10)
      expect(stopped).toBe(true)
      const broke = await call(mcp, "get_settings", {})
      expect(broke.isError).toBe(true)
      expect(broke.text).toContain("the settings store broke")
    } finally {
      await mcp.close()
    }
  })
})
