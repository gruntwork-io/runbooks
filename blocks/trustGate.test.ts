import { describe, expect, it } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { blocksOf, effectsOf, isAlias } from "@runbooks/blocks-core/registry"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type BlockSummary,
  type DocumentBlock,
  type SessionView,
  waitsForTrust,
} from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { shrinkOnly } from "@runbooks/core/test-utils/shrinkOnly"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import * as fakes from "./fakes.ts"
import * as inProcess from "./inProcess.ts"
import * as registry from "./index.ts"

const ROOT = "/rb"
const RUNBOOK = `${ROOT}/runbook.mdx`

const REPO = path.join(import.meta.dir, "..")

const runbookFoldersUnder = (folder: string): ReadonlyArray<string> =>
  readdirSync(path.join(REPO, folder), { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return []
    const inside = path.join(folder, entry.name)
    return [
      ...(existsSync(path.join(REPO, inside, "runbook.mdx")) ? [inside] : []),
      ...runbookFoldersUnder(inside),
    ]
  })

const FIXTURES = [
  ...readdirSync(import.meta.dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() && existsSync(path.join(import.meta.dir, entry.name, "testdata"))
      ? runbookFoldersUnder(path.join("blocks", entry.name, "testdata"))
      : [],
  ),
  ...runbookFoldersUnder("testdata"),
].sort()

const filesOf = (fixture: string) => {
  const files: Record<string, string> = {}
  const folders = [ROOT, "/state", "/work"]
  const walk = (relative: string) => {
    for (const entry of readdirSync(path.join(REPO, fixture, relative), {
      withFileTypes: true,
    })) {
      const inside = path.join(relative, entry.name)
      if (entry.isDirectory()) {
        folders.push(path.posix.join(ROOT, inside))
        walk(inside)
      } else
        files[path.posix.join(ROOT, inside)] = readFileSync(
          path.join(REPO, fixture, inside),
          "utf8",
        )
    }
  }
  walk("")
  return { files, folders }
}

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>

interface Opened {
  readonly blocks: ReadonlyArray<Configured>
  readonly before: SessionView
  readonly after: SessionView
}

const openedUntrustedThenTrusted = ({
  files,
  folders,
}: ReturnType<typeof filesOf>): Promise<Opened | undefined> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const open = yield* client.OpenSession({ path: RUNBOOK })
        if (open._tag !== "Opened") return undefined
        const { session } = open.session
        const document = yield* client.GetDocument({ session })
        const before = yield* client.GetSession({ session })
        yield* client.TrustSession({ session, hash: open.session.trust.hash })
        const after = yield* client.GetSession({ session })
        return {
          blocks: document.blocks.flatMap((block) => (block._tag === "Configured" ? [block] : [])),
          before,
          after,
        }
      }),
    ).pipe(
      Effect.provide(
        serveEngine({
          registry,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
        }),
      ),
      Effect.provide(
        withInProcess(
          Object.fromEntries(
            Object.entries(inProcess).map(([name, form]) => [name, form.faceValue]),
          ),
          fakeCredentialProviders(fakes),
        ),
      ),
      Effect.provide(testSettingsStore()),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(Layer.merge(makeTestGitHubClient(), makeTestGitLabClient())),
      Effect.provide(testSessionStore()),
      Effect.provide(makeTestSpawner()),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem(files, folders))),
    ),
  )

const summaryOf = (view: SessionView, block: Configured): BlockSummary | undefined =>
  block.id === undefined ? undefined : view.blocks.find((summary) => summary.block === block.id)

const viewDataOf = (view: SessionView, block: Configured) =>
  view.shown.find((shown) => shown.index === block.index)?.viewData

const readDataOf = (view: SessionView, block: Configured) => {
  const viewData = viewDataOf(view, block)
  return viewData?._tag === "Read" && viewData.passed === true ? undefined : viewData
}

const heldForTrust = (view: SessionView, block: Configured): boolean => {
  const summary = summaryOf(view, block)
  return (
    summary !== undefined &&
    summary.class !== "display" &&
    summary.status._tag === "Blocked" &&
    summary.status.by.some((blocker) => blocker._tag === "Untrusted")
  )
}

const engineWaitsForTrust = ({ before, after }: Opened, block: Configured): boolean =>
  block.class === "display"
    ? readDataOf(before, block) === undefined && readDataOf(after, block) !== undefined
    : heldForTrust(before, block) && !heldForTrust(after, block)

const disagreements = (fixture: string, opened: Opened): ReadonlyArray<string> =>
  opened.blocks.flatMap((block) => {
    const named = `${fixture} <${block.tag}> #${block.index} (${block.class})`
    const says = waitsForTrust(block)
    const waits = engineWaitsForTrust(opened, block)
    const givenBefore = viewDataOf(opened.before, block) !== undefined
    const readAfter = readDataOf(opened.after, block) !== undefined
    const does = "viewDataDoes" in block ? block.viewDataDoes : undefined
    return [
      ...(says === waits
        ? []
        : [`${named}: waitsForTrust says ${says}, the engine ${waits ? "waits" : "doesn't wait"}`]),
      ...(givenBefore ? [`${named}: the engine gave it view data before trust`] : []),
      ...(readAfter === (does !== undefined)
        ? []
        : [`${named}: viewDataDoes is ${does}, and after trust it read ${readAfter}`]),
    ]
  })

const PASSED_BUT_NOT_IN_THE_PROMPT = {
  [registry.Iframe.name]:
    "its page, a file of the runbook's own, loads only at a click on a card that says to load it only if you trust the runbook",
}

const opening = new Map<string, Promise<Opened | undefined>>()
const openedOf = (fixture: string) => {
  const known = opening.get(fixture)
  if (known !== undefined) return known
  const opened = openedUntrustedThenTrusted(filesOf(fixture))
  opening.set(fixture, opened)
  return opened
}

describe("the blocks the trust prompt lists as waiting for trust (waitsForTrust)", () => {
  for (const fixture of FIXTURES)
    it(`are those the engine holds until trust, in ${fixture}`, async () => {
      const opened = await openedOf(fixture)
      expect(opened).toBeDefined()
      if (opened !== undefined) expect(disagreements(fixture, opened)).toEqual([])
    })

  it("are held to every block in the registry, each opened in a fixture, and to each class's answers", async () => {
    const blocks = (await Promise.all(FIXTURES.map(openedOf))).flatMap(
      (opened) => opened?.blocks ?? [],
    )
    const registered = new Set(
      Object.entries(registry).flatMap(([tag, entry]) =>
        isAlias(entry) ? [] : blocksOf(registry, tag).map(({ name }) => name),
      ),
    )
    expect([...registered].filter((name) => !blocks.some(({ block }) => block === name))).toEqual(
      [],
    )
    expect(new Set(blocks.map((block) => `${block.class} ${waitsForTrust(block)}`))).toEqual(
      new Set(["display true", "display false", "form true", "task true", "credential true"]),
    )
  }, 120_000)

  it("say every effect their block declares, but for a block that names those it can't have", async () => {
    const defined = Object.keys(registry).flatMap((tag) => blocksOf(registry, tag))
    const opened = (await Promise.all(FIXTURES.map(openedOf))).flatMap((each) => each?.blocks ?? [])
    for (const shown of opened) {
      if (shown.class !== "task" && shown.class !== "credential") continue
      const block = defined.find((each) => each.name === shown.block && each.class === shown.class)
      const declared = block === undefined ? [] : effectsOf(block)
      const narrows =
        block !== undefined && "unusedEffects" in block && block.unusedEffects !== undefined
      const said = narrows
        ? declared.filter((effect) => shown.effects.some((each) => each === effect))
        : declared
      expect([shown.tag, shown.effects]).toEqual([shown.tag, said])
    }
  })

  it("leave out the displays that are passed a form's values, each named here with its reason", () => {
    const passed = Object.keys(registry)
      .flatMap((tag) => blocksOf(registry, tag))
      .filter(
        (block) =>
          block.class === "display" && block.viewData !== undefined && "passes" in block.viewData,
      )
      .map(({ name }) => name)
    expect(new Set(passed)).toEqual(
      new Set(shrinkOnly(Object.keys(PASSED_BUT_NOT_IN_THE_PROMPT), 1)),
    )
    for (const reason of Object.values(PASSED_BUT_NOT_IN_THE_PROMPT))
      expect(reason.trim()).not.toBe("")
  })
})

describe("the sign-in blocks said to look for sign-ins on this computer (findsSignIns)", () => {
  const TAGS = Object.keys(registry).filter((tag) =>
    blocksOf(registry, tag).some((block) => block.class === "credential"),
  )
  const TAKES_SOURCES = TAGS.filter((tag) =>
    blocksOf(registry, tag).some(
      ({ props }: { props: object }) =>
        "fields" in props && Object.hasOwn(Object(props.fields), "detectCredentials"),
    ),
  )
  const looksByDefault = (tag: string, name: string) =>
    blocksOf(registry, tag).some(
      (block) =>
        block.class === "credential" &&
        block
          .request(Schema.decodeUnknownSync(block.props)({ id: "auth", title: "Sign in" }))
          .detect.some((source) => source.kind === "named" && source.name === name),
    )
  const alwaysFinds = (tag: string) =>
    blocksOf(registry, tag).some(
      (block) => block.class === "credential" && block.alwaysFindsSignIns === true,
    )
  const loginOutputs = (tag: string) =>
    blocksOf(registry, tag).flatMap((block) => {
      if (block.class !== "credential") return []
      const props = Schema.decodeUnknownSync(block.props)({ id: "auth", title: "Sign in" })
      const { detectCredentials } = block.references ?? {}
      return typeof detectCredentials === "object"
        ? (detectCredentials.needsOneOf?.(props) ?? []).flat()
        : []
    })
  const signInsFound = async (tag: string, detect: string) => {
    const opened = await openedUntrustedThenTrusted({
      files: {
        [RUNBOOK]: `<${registry.Command.name} id="login" command="true" outputs={${JSON.stringify(loginOutputs(tag))}} />\n\n<${tag} id="auth" title="Sign in" ${detect} />`,
      },
      folders: [ROOT, "/state", "/work"],
    })
    const found = opened?.blocks.find(({ id }) => id === "auth")
    return found?.class === "credential" ? found.findsSignIns === true : undefined
  }

  it("are asked with each source of every tag whose frozen props list detectCredentials, not only of a toy", () => {
    const frozen = JSON.parse(
      readFileSync(path.join(REPO, "baseline/props.json"), "utf8"),
    ) as Record<string, ReadonlyArray<string>>
    const tags = Object.keys(frozen).filter((tag) => frozen[tag]?.includes("detectCredentials"))
    expect(tags).not.toEqual([])
    expect(tags.filter((tag) => !TAKES_SOURCES.includes(tag))).toEqual([])
  })

  it.each(TAGS)("say so of <%s> with the sources it has by default", async (tag) => {
    expect(await signInsFound(tag, "")).toBe(true)
  })

  for (const tag of TAKES_SOURCES)
    it.each([
      ["with the environment", 'detectCredentials={["env"]}', true],
      [
        "with a prefix in the environment",
        'detectCredentials={[{ env: { prefix: "CI_" } }]}',
        true,
      ],
      [
        "with a block's outputs before the environment",
        'detectCredentials={[{ block: "login" }, "env"]}',
        true,
      ],
      ["with only a block's outputs", 'detectCredentials={[{ block: "login" }]}', alwaysFinds(tag)],
      ["with none", "detectCredentials={false}", alwaysFinds(tag)],
    ])(`say so of <${tag}> %s: %s`, async (_, detect, finds) => {
      expect(await signInsFound(tag, detect)).toBe(finds)
    })

  it("have a block that always looks for sign-ins and one that doesn't, so both answers are asked", () => {
    expect(new Set(TAKES_SOURCES.map(alwaysFinds))).toEqual(new Set([true, false]))
  })

  it.each(["cli", "adc", "gcloud"])(
    "say so of the login a tool keeps on this computer, in each block that takes it: %s",
    async (source) => {
      const found = await Promise.all(
        TAKES_SOURCES.map((tag) => signInsFound(tag, `detectCredentials={["${source}"]}`)),
      )
      const saying = (finds: boolean) => TAKES_SOURCES.filter((_, at) => found[at] === finds)
      expect(saying(true)).not.toEqual([])
      expect(saying(false)).toEqual([])
      expect(
        TAKES_SOURCES.filter((tag) => looksByDefault(tag, source) && !saying(true).includes(tag)),
      ).toEqual([])
    },
  )
})
