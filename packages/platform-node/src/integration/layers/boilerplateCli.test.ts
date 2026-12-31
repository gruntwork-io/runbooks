import { afterEach, describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, Result } from "effect"
import type { OutputFolderNotEmptyError, RenderError } from "@runbooks/core/errors"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { WasmRuntime, type WasmRuntimeShape } from "@runbooks/core/services/WasmRuntime"
import { ChildProcessSpawnerLive } from "../../layers/ChildProcessSpawner.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"
import { wasmBoilerplate } from "../../layers/WasmBoilerplate.ts"

const BINARY = path.resolve(
  import.meta.dir,
  "../../../../../resources/bin",
  process.platform === "win32" ? "boilerplate.exe" : "boilerplate",
)

const noWasm: WasmRuntimeShape = {
  renderTemplate: () => Effect.die("the cold render does not use WASM"),
  renderPreview: () => Effect.die("the cold render does not use WASM"),
}

const offlineSpawner = Layer.effect(
  ProcessSpawner,
  Effect.gen(function* () {
    const real = yield* ProcessSpawner
    const offline = {
      ...Object.fromEntries(
        ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "ALL_PROXY", "all_proxy"].map(
          (name) => [name, "http://127.0.0.1:9"],
        ),
      ),
      GIT_TERMINAL_PROMPT: "0",
      AWS_EC2_METADATA_DISABLED: "true",
      GCE_METADATA_HOST: "127.0.0.1:9",
    }
    return ProcessSpawner.of({
      spawn: (command, args, options) =>
        real.spawn(command, args, { ...options, env: { ...process.env, ...offline } }),
    })
  }),
).pipe(Layer.provide(ChildProcessSpawnerLive))

const renderer = wasmBoilerplate({
  path: BINARY,
  whenMissing: "Run `just fetch-boilerplate` before these tests.",
}).pipe(
  Layer.provide(
    Layer.mergeAll(NodeFileSystemLive, offlineSpawner, Layer.succeed(WasmRuntime, noWasm)),
  ),
)

/** The CLI is stopped past 256 MiB, so a runaway render stops in 0.1 s, not after the 4 GB it takes to finish. */
const lowLimitRenderer = wasmBoilerplate({
  path: BINARY,
  whenMissing: "Run `just fetch-boilerplate` before these tests.",
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeFileSystemLive,
      Layer.effect(
        ProcessSpawner,
        Effect.gen(function* () {
          const real = yield* ProcessSpawner
          return ProcessSpawner.of({
            spawn: (command, args, options) =>
              real.spawn(command, args, { ...options, maxMemoryBytes: 256 * 1024 ** 2 }),
          })
        }),
      ).pipe(Layer.provide(offlineSpawner)),
      Layer.succeed(WasmRuntime, noWasm),
    ),
  ),
)

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const filesIn = (folder: string): Record<string, string> =>
  existsSync(folder)
    ? Object.fromEntries(
        readdirSync(folder, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => {
            const file = path.join(entry.parentPath, entry.name)
            return [path.relative(folder, file), readFileSync(file, "utf8")]
          }),
      )
    : {}

interface Rendered {
  readonly root: string
  readonly out: string
  readonly result: Result.Result<void, RenderError | OutputFolderNotEmptyError>
}

async function render(
  files: Record<string, string> | ((root: string) => Record<string, string>),
  variables: Record<string, unknown> = {},
  prepare?: (root: string, out: string) => void,
  withReadRoot = false,
  using: typeof renderer = renderer,
): Promise<Rendered> {
  if (!existsSync(BINARY))
    throw new Error(`${BINARY} is missing: run \`just fetch-boilerplate\` before these tests.`)
  // A `.` in the folder's path, as a home folder's may hold: a template-url from templateFolder stays local.
  const root = mkdtempSync(path.join(os.tmpdir(), "boilerplate.cli-"))
  roots.push(root)
  const read = withReadRoot ? path.join(root, "read") : root
  const template = path.join(read, "template")
  for (const [file, text] of Object.entries(typeof files === "function" ? files(root) : files)) {
    mkdirSync(path.dirname(path.join(template, file)), { recursive: true })
    writeFileSync(path.join(template, file), text)
  }
  const out = path.join(root, "out")
  prepare?.(root, out)
  const result = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const r = yield* BoilerplateRenderer
        yield* r.renderTemplate(template, out, variables, withReadRoot ? read : undefined)
      }),
    ).pipe(Effect.provide(using)),
  )
  return { root, out, result }
}

describe("the cold render, against the vendored boilerplate CLI", () => {
  it("stops a render that holds more memory than it may, and fails saying so, with nothing written", async () => {
    const { out, result } = await render(
      { "boilerplate.yml": "variables: []\n", "big.txt": '{{ repeat 1000000 (repeat 1000 "x") }}' },
      {},
      undefined,
      false,
      lowLimitRenderer,
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.message).toEndWith(
        "of memory, so Runbooks stopped it. Make the template render less, or split its largest file into several: the CLI holds a file whole while it renders it.",
      )
    }
    expect(existsSync(path.join(out, "big.txt"))).toBe(false)
  }, 60_000)

  it("renders a template's files with the values it is given", async () => {
    const { out, result } = await render(
      { "boilerplate.yml": "variables:\n  - name: Name\n", "hello.txt": "Hello, {{ .Name }}!\n" },
      { Name: "world" },
    )
    expect(Result.isSuccess(result)).toBe(true)
    expect(filesIn(out)).toEqual({ "hello.txt": "Hello, world!\n" })
  })

  it("writes a file named by a variable called `__proto__`, by its default or the value it is given", async () => {
    const files = {
      "boilerplate.yml": "variables:\n  - name: __proto__\n    type: string\n    default: named\n",
      "{{ .__proto__ }}.txt": "{{ .__proto__ }}\n",
    }
    expect(filesIn((await render(files)).out)).toEqual({ "named.txt": "named\n" })
    const given = await render(files, { ["__proto__"]: "given" })
    expect(filesIn(given.out)).toEqual({ "given.txt": "given\n" })
  })

  it("never runs a template's hooks, before or after", async () => {
    const config = [
      "variables: []",
      "hooks:",
      "  before:",
      "    - command: touch",
      '      args: ["{{ outputFolder }}/../before-hook"]',
      "  after:",
      "    - command: touch",
      '      args: ["{{ outputFolder }}/after-hook"]',
    ].join("\n")
    const { root, out, result } = await render({ "boilerplate.yml": config, "a.txt": "a\n" })
    expect(Result.isSuccess(result)).toBe(true)
    expect(filesIn(out)).toEqual({ "a.txt": "a\n" })
    expect(readdirSync(root).sort()).toEqual(["out", "template"])
  })

  it("never runs a local dependency's hooks, before or after", async () => {
    const files = {
      "boilerplate.yml": [
        "variables: []",
        "skip_files:",
        '  - path: "parts/**"',
        "dependencies:",
        "  - name: dep",
        "    template-url: ./parts/dep",
        "    output-folder: sub",
      ].join("\n"),
      "a.txt": "a\n",
      "parts/dep/boilerplate.yml": [
        "variables: []",
        "hooks:",
        "  before:",
        "    - command: touch",
        '      args: ["{{ outputFolder }}/dep-before"]',
        "  after:",
        "    - command: touch",
        '      args: ["{{ outputFolder }}/../dep-after"]',
      ].join("\n"),
      "parts/dep/d.txt": "d\n",
    }
    const { out, result } = await render(files)
    if (Result.isFailure(result)) throw new Error(result.failure.message)
    expect(filesIn(out)).toEqual({ "a.txt": "a\n", "sub/d.txt": "d\n" })
  })

  describe("renders only into an output folder that is empty or not there yet", () => {
    it("refuses one that holds a link, naming it, before a plain name is written through the link", async () => {
      const { root, out, result } = await render(
        { "boilerplate.yml": "variables: []\n", "link/f.txt": "f\n", "file.txt": "written\n" },
        {},
        (temp, folder) => {
          mkdirSync(path.join(temp, "elsewhere"))
          writeFileSync(path.join(temp, "elsewhere", "victim.txt"), "kept\n")
          mkdirSync(folder)
          symlinkSync(path.join(temp, "elsewhere"), path.join(folder, "link"))
          symlinkSync(path.join(temp, "elsewhere", "victim.txt"), path.join(folder, "file.txt"))
        },
      )
      expect(Result.isFailure(result) ? result.failure : "rendered").toMatchObject({
        _tag: "OutputFolderNotEmptyError",
        path: out,
        message: expect.stringContaining(out),
      })
      expect(filesIn(path.join(root, "elsewhere"))).toEqual({ "victim.txt": "kept\n" })
    })

    it("renders into an empty folder that is there already", async () => {
      const { out, result } = await render(
        { "boilerplate.yml": "variables: []\n", "a.txt": "a\n" },
        {},
        (_, folder) => mkdirSync(folder),
      )
      if (Result.isFailure(result)) throw new Error(result.failure.message)
      expect(filesIn(out)).toEqual({ "a.txt": "a\n" })
    })
  })

  describe("keeps every file a dependency writes inside the output folder", () => {
    const withDependency = (outputFolder: string, more: Record<string, string> = {}) => ({
      "boilerplate.yml": [
        "variables:",
        "  - name: Folder",
        "    default: x",
        "skip_files:",
        '  - path: "parts/**"',
        "dependencies:",
        "  - name: dep",
        '    template-url: "{{ templateFolder }}/parts/dep"',
        `    output-folder: ${JSON.stringify(outputFolder)}`,
      ].join("\n"),
      "a.txt": "a\n",
      "parts/dep/boilerplate.yml": "variables: []\n",
      "parts/dep/d.txt": "d\n",
      ...more,
    })

    it.each([
      ["../escaped", "a `../` path"],
      ["{{ outputFolder }}/../escaped", "a `../` after `{{ outputFolder }}`"],
      ["{{ .Folder }}", "a value that is a `../` path"],
    ])("refuses %p, %s, before writing anything", async (outputFolder) => {
      const { root, out, result } = await render(withDependency(outputFolder), {
        Folder: "../escaped",
      })
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result))
        expect(result.failure.message).toContain("outside the output folder")
      expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
    })

    it("refuses an absolute output-folder outside the output folder", async () => {
      const { root, out, result } = await render((temp) =>
        withDependency(path.join(temp, "escaped")),
      )
      expect(Result.isFailure(result)).toBe(true)
      expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
    })

    const merging = (outputFolder: string) => {
      const files = withDependency(outputFolder)
      const [before = "", dependencies = ""] = files["boilerplate.yml"].split("\ndependencies:\n")
      const indented = dependencies.replace(/^/gm, "  ")
      files["boilerplate.yml"] = `${before}\nx: &b\n  dependencies:\n${indented}\n<<: *b\n`
      return files
    }

    it("renders a dependency a merge key gives", async () => {
      const { out, result } = await render(merging("./sub"))
      if (Result.isFailure(result)) throw new Error(result.failure.message)
      expect(filesIn(out)).toEqual({ "a.txt": "a\n", "sub/d.txt": "d\n" })
    })

    it("refuses a dependency a merge key gives that leaves, before writing anything", async () => {
      const { root, out, result } = await render(merging("../escaped"))
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        "outside the output folder",
      )
      expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
    })

    it.each([0x0d, 0x85, 0x2028, 0x2029])(
      "refuses a dependency after a line only Boilerplate ends, at the character %d, before writing anything",
      async (code) => {
        const files = withDependency("../escaped")
        files["boilerplate.yml"] = files["boilerplate.yml"].replace(
          "\ndependencies:",
          `\n# note${String.fromCodePoint(code)}dependencies:`,
        )
        const { root, out, result } = await render(files)
        expect(Result.isFailure(result) ? result.failure.message : "rendered").toMatch(
          /at line 6: It holds the character U\+[0-9A-F]{4}/,
        )
        expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
      },
    )

    it("refuses an output folder holding a link an output-folder could leave through, before rendering", async () => {
      const { root, result } = await render(withDependency("link/inside"), {}, (temp, out) => {
        mkdirSync(path.join(temp, "elsewhere"))
        mkdirSync(out)
        symlinkSync(path.join(temp, "elsewhere"), path.join(out, "link"))
      })
      expect(Result.isFailure(result) ? result.failure._tag : "rendered").toBe(
        "OutputFolderNotEmptyError",
      )
      expect(readdirSync(path.join(root, "elsewhere"))).toEqual([])
      expect(readdirSync(path.join(root, "out"))).toEqual(["link"])
    })

    it("refuses a dependency's own dependency that leaves", async () => {
      const files = withDependency("./sub", {
        "parts/dep/boilerplate.yml": [
          "variables: []",
          "dependencies:",
          "  - name: deeper",
          '    template-url: "{{ templateFolder }}/../deeper"',
          '    output-folder: "../../escaped"',
        ].join("\n"),
        "parts/deeper/boilerplate.yml": "variables: []\n",
        "parts/deeper/e.txt": "e\n",
      })
      const { root, out, result } = await render(files)
      expect(Result.isFailure(result)).toBe(true)
      expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
    })

    const withDeeper = () =>
      withDependency("./sub", {
        "parts/dep/boilerplate.yml": [
          "variables: []",
          "dependencies:",
          "  - name: deeper",
          '    template-url: "{{ templateFolder }}/../deeper"',
          '    output-folder: "{{ .Name }}"',
        ].join("\n"),
        "parts/deeper/boilerplate.yml": "variables: []\n",
        "parts/deeper/e.txt": "e\n",
      })

    it("refuses a dependency's own dependency that leaves by a value it inherits", async () => {
      const { root, result } = await render(withDeeper(), { Name: "../../escaped" })
      expect(readdirSync(root)).toEqual(["template"])
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        "outside the output folder",
      )
    })

    it("renders a dependency's own dependency where a value it inherits says", async () => {
      const { out, result } = await render(withDeeper(), { Name: "x" })
      if (Result.isFailure(result)) throw new Error(result.failure.message)
      expect(filesIn(out)).toEqual({ "a.txt": "a\n", "sub/d.txt": "d\n", "sub/x/e.txt": "e\n" })
    })

    it("refuses a dependency that names itself, by how deep it goes, before rendering", async () => {
      const config = [
        "variables: []",
        "dependencies:",
        "  - name: self",
        '    template-url: "{{ templateFolder }}"',
        "    output-folder: sub",
      ].join("\n")
      const { root, result } = await render({ "boilerplate.yml": config, "a.txt": "a\n" })
      expect(readdirSync(root)).toEqual(["template"])
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        "16 dependencies deep",
      )
    })

    it("names an output-folder that leaves as written, never the value it is filled in with", async () => {
      const { result } = await render(withDependency("{{ .Folder }}"), { Folder: "../s3cr3t" })
      const message = Result.isFailure(result) ? result.failure.message : "rendered"
      expect(message).toContain('writes to "{{ .Folder }}", outside the output folder')
      expect(message).not.toContain("s3cr3t")
    })

    it("refuses an output-folder it cannot fill in exactly, as written", async () => {
      const { root, out, result } = await render(withDependency('{{ printf "../escaped" }}'))
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result))
        expect(result.failure.message).toContain("cannot check before rendering")
      expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
    })

    const forEach = (by: "for_each" | "for_each_reference", items: ReadonlyArray<string>) => {
      const files = withDependency("{{ .__each__ }}")
      if (by === "for_each") {
        files["boilerplate.yml"] += `\n    for_each: ${JSON.stringify(items)}`
        return { files, variables: {} }
      }
      files["boilerplate.yml"] =
        files["boilerplate.yml"].replace(
          "variables:\n",
          "variables:\n  - name: Items\n    type: list\n    default: []\n",
        ) + "\n    for_each_reference: Items"
      return { files, variables: { Items: items } }
    }

    it.each(["for_each", "for_each_reference"] as const)(
      "refuses an item %s gives that leaves, whichever item it is",
      async (by) => {
        const { files, variables } = forEach(by, ["inside", "../escaped"])
        const { root, out, result } = await render(files, variables)
        expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
          "outside the output folder",
        )
        expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
      },
    )

    it.each(["for_each", "for_each_reference"] as const)(
      "refuses an output-folder outside, of a dependency whose %s list is empty: Boilerplate renders it once",
      async (by) => {
        const { files, variables } = forEach(by, [])
        files["boilerplate.yml"] = files["boilerplate.yml"].replace(
          '"{{ .__each__ }}"',
          '"../escaped"',
        )
        const { root, out, result } = await render(files, variables)
        expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
          "outside the output folder",
        )
        expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
      },
    )

    it("refuses a template-url outside, of a dependency whose for_each list is empty", async () => {
      const files = fromUrl("{{ .Folder }}")
      files["boilerplate.yml"] += "\n    for_each: []"
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), "elsewhere-"))
      roots.push(elsewhere)
      writeFileSync(path.join(elsewhere, "boilerplate.yml"), "variables: []\n")
      writeFileSync(path.join(elsewhere, "e.txt"), "e\n")
      const { out, result } = await render(files, { Folder: elsewhere })
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        'renders "{{ .Folder }}"',
      )
      expect(existsSync(out)).toBe(false)
    })

    it.each([
      ["an empty for_each", "for_each: []"],
      ["an empty for_each_reference", 'for_each_reference: ""'],
      ["an empty list its for_each_reference names", "for_each_reference: Items"],
      [
        "an empty list its for_each_reference names, beside a for_each with items",
        "for_each_reference: Items\n    for_each: [ignored]",
      ],
    ])(
      "fills in {{ .__each__ }} from the dependency around it, for one with %s",
      async (_name, repeats) => {
        const { files } = forEach("for_each_reference", [])
        files["boilerplate.yml"] = files["boilerplate.yml"]
          .replace('"{{ .__each__ }}"', "./sub")
          .replace("for_each_reference: Items", "for_each: [outer]")
        files["parts/dep/boilerplate.yml"] = [
          "variables: []",
          "dependencies:",
          "  - name: deeper",
          '    template-url: "{{ templateFolder }}/../deeper"',
          '    output-folder: "{{ .__each__ }}"',
          `    ${repeats}`,
        ].join("\n")
        const more = {
          "parts/deeper/boilerplate.yml": "variables: []\n",
          "parts/deeper/e.txt": "e\n",
        }
        const { out, result } = await render({ ...files, ...more }, { Items: [] })
        if (Result.isFailure(result)) throw new Error(result.failure.message)
        expect(filesIn(out)).toEqual({
          "a.txt": "a\n",
          "sub/d.txt": "d\n",
          "sub/outer/e.txt": "e\n",
        })
      },
    )

    it("checks the items of for_each_reference when a dependency has both, as Boilerplate renders them", async () => {
      const { files, variables } = forEach("for_each_reference", ["../escaped"])
      files["boilerplate.yml"] += '\n    for_each: ["inside"]'
      const { root, out, result } = await render(files, variables)
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        "outside the output folder",
      )
      expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
    })

    it.each(["for_each", "for_each_reference"] as const)(
      "renders the dependency once for each item %s gives, in the folder it names",
      async (by) => {
        const { files, variables } = forEach(by, ["x", "y"])
        const { out, result } = await render(files, variables)
        if (Result.isFailure(result)) throw new Error(result.failure.message)
        expect(filesIn(out)).toEqual({ "a.txt": "a\n", "x/d.txt": "d\n", "y/d.txt": "d\n" })
      },
    )

    const fromUrl = (url: string) => {
      const files = withDependency("./src")
      files["boilerplate.yml"] = files["boilerplate.yml"].replace(
        '"{{ templateFolder }}/parts/dep"',
        JSON.stringify(url),
      )
      return files
    }

    it("says how to name a dependency whose template-url it cannot fill in", async () => {
      const { out, result } = await render(fromUrl("./{{ lower .Name }}"), { Name: "SRC" })
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        'renders "./{{ lower .Name }}", which Runbooks cannot check before rendering. Keep the dependency in the runbook\'s folder, and name it by its path, as "../shared" or "{{ templateFolder }}/../shared".',
      )
      expect(existsSync(out)).toBe(false)
    })

    it.each([
      [
        "git::https://example.invalid/templates.git//dep?ref=v1",
        "a forced getter",
        "git::https://example.invalid/templates.git//dep?ref=<redacted>",
      ],
      [
        "git::parts/dep",
        "a forced getter, cloning a folder inside the template's",
        "git::parts/dep",
      ],
      [
        "github.com/gruntwork-io/no-such-template-xyz",
        "GitHub",
        "github.com/gruntwork-io/no-such-template-xyz",
      ],
      ["gitlab.com/x/y", "GitLab", "gitlab.com/x/y"],
      ["bitbucket.org/x/y", "Bitbucket", "bitbucket.org/x/y"],
      ["x.s3.amazonaws.com/y", "S3", "x.s3.amazonaws.com/y"],
      ["../x.s3.amazonaws.com/y", "S3, after a `..`", "../x.s3.amazonaws.com/y"],
      [
        "sub/www.googleapis.com/storage/v1/b/o",
        "GCS, after a plain folder name",
        "sub/www.googleapis.com/storage/v1/b/o",
      ],
      [
        "{{ templateFolder }}/../www.googleapis.com/storage/v1/b/o",
        "GCS, from the template's folder",
        "{{ templateFolder }}/../www.googleapis.com/storage/v1/b/o",
      ],
    ])("refuses %p, which the CLI fetches (%s), before fetching it", async (url, _, shown) => {
      const { out, result } = await render(fromUrl(url))
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure.message).toContain(`renders "${shown}"`)
        expect(result.failure.message).toContain('"{{ templateFolder }}/shared"')
      }
      expect(existsSync(out)).toBe(false)
    })

    it.each([
      [
        "https://user:FAKESECRET1234@github.com/o/r?sshkey=FAKESECRET5678",
        "a url with a scheme",
        'renders "https://<redacted>@github.com/o/r?sshkey=<redacted>", which the boilerplate CLI may fetch',
      ],
      [
        "x-access-token:FAKESECRET1234@github.com/o/r?aws_access_key_secret=FAKESECRET5678",
        "a url with no scheme",
        'renders "<redacted>@github.com/o/r?aws_access_key_secret=<redacted>", which the boilerplate CLI may fetch',
      ],
      [
        "git::https://x-access-token:FAKESECRET1234@github.com/o/r.git//dep?ref=v1&sshkey=FAKESECRET5678",
        "a forced getter's url",
        'renders "git::https://<redacted>@github.com/o/r.git//dep?ref=<redacted>&sshkey=<redacted>", which the boilerplate CLI may fetch',
      ],
      [
        "https://user:FAKESECRET1234@{{ .Host }}/o/r?sshkey=FAKESECRET5678",
        "a url it cannot fill in",
        'renders "https://<redacted>@{{ .Host }}/o/r?sshkey=<redacted>", which Runbooks cannot check',
      ],
      [
        "https://user:FAKESECRET1234@FAKESECRET5678@github.com/o/r",
        "a url whose password holds a `@`",
        'renders "https://<redacted>@github.com/o/r", which the boilerplate CLI may fetch',
      ],
      [
        "https://github.com/o/r?sshkey=FAKESECRET1234@FAKESECRET5678",
        "a url whose query holds a `@`",
        'renders "https://<redacted>@<redacted>", which the boilerplate CLI may fetch',
      ],
    ])(
      "refuses %p, %s, quoting it with its userinfo and each query value redacted",
      async (url, _, says) => {
        const { out, result } = await render(fromUrl(url))
        const message = Result.isFailure(result) ? result.failure.message : "rendered"
        expect(message).toContain(says)
        expect(message).not.toContain("FAKESECRET1234")
        expect(message).not.toContain("FAKESECRET5678")
        expect(existsSync(out)).toBe(false)
      },
    )

    it("refuses an absolute template-url outside the template's folder that the CLI fetches", async () => {
      const { out, result } = await render((root) =>
        fromUrl(`${root}/www.googleapis.com/storage/v1/b/o`),
      )
      expect(Result.isFailure(result)).toBe(true)
      expect(existsSync(out)).toBe(false)
    })

    const besideIt = (url: string) => ({
      ...fromUrl(url),
      "../dep/boilerplate.yml": "variables: []\n",
      "../dep/d.txt": "outside\n",
    })

    it.each([
      ["{{ templateFolder }}/../dep", "beside the template's folder, from `{{ templateFolder }}`"],
      ["../dep", "beside it, relative"],
      ["parts/../../dep", "beside it, by a `..` after a folder inside"],
    ])("refuses %p, a folder %s, before rendering", async (url) => {
      const { out, result } = await render(besideIt(url))
      expect(filesIn(out)).toEqual({})
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        `renders "${url}", a folder outside the template's folder`,
      )
    })

    it("refuses an absolute template-url outside the template's folder", async () => {
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), "boilerplate-outside-"))
      roots.push(elsewhere)
      writeFileSync(path.join(elsewhere, "boilerplate.yml"), "variables: []\n")
      writeFileSync(path.join(elsewhere, "d.txt"), "outside\n")
      const { out, result } = await render(fromUrl(elsewhere))
      expect(filesIn(out)).toEqual({})
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        "a folder outside the template's folder",
      )
    })

    it("refuses a template-url that leaves the template's folder through a symbolic link in it", async () => {
      const files = {
        ...fromUrl("parts/link/inner"),
        "../dep/inner/boilerplate.yml": "variables: []\n",
        "../dep/inner/d.txt": "outside\n",
      }
      const { out, result } = await render(files, {}, (root) =>
        symlinkSync(path.join(root, "dep"), path.join(root, "template", "parts", "link")),
      )
      expect(filesIn(out)).toEqual({})
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        'renders "parts/link/inner", a folder outside the template\'s folder',
      )
    })

    it("renders a dependency's own dependency, its template-url read from that dependency's folder", async () => {
      const files = withDependency("./src", {
        "parts/dep/boilerplate.yml": [
          "variables: []",
          "dependencies:",
          "  - name: deeper",
          "    template-url: ../deeper",
          "    output-folder: deeper",
        ].join("\n"),
        "parts/deeper/boilerplate.yml": "variables: []\n",
        "parts/deeper/e.txt": "e\n",
      })
      const { out, result } = await render(files)
      if (Result.isFailure(result)) throw new Error(result.failure.message)
      expect(filesIn(out)).toEqual({
        "a.txt": "a\n",
        "src/d.txt": "d\n",
        "src/deeper/e.txt": "e\n",
      })
    })

    it.each(["{{ templateFolder }}/parts/dep", "./parts/dep", "parts/dep", "parts/../parts/dep"])(
      "renders a local dependency written %p",
      async (url) => {
        const { out, result } = await render(fromUrl(url))
        if (Result.isFailure(result)) throw new Error(result.failure.message)
        expect(filesIn(out)["src/d.txt"]).toBe("d\n")
      },
    )

    it.each([
      ["./src", "src/d.txt"],
      ["{{ outputFolder }}", "d.txt"],
      ["{{ outputFolder }}/sub", "sub/d.txt"],
      ["{{ .Folder }}", "x/d.txt"],
    ])("writes %p's files where it says, inside the output folder", async (outputFolder, at) => {
      const { out, result } = await render(withDependency(outputFolder), { Folder: "x" })
      expect(Result.isSuccess(result)).toBe(true)
      expect(filesIn(out)).toEqual({ "a.txt": "a\n", [at]: "d\n" })
    })

    describe("given the folder Runbooks read", () => {
      it.each(["../dep", "{{ templateFolder }}/../dep", "parts/../../dep"])(
        "renders %p, a dependency beside the template in it",
        async (url) => {
          const { out, result } = await render(besideIt(url), {}, undefined, true)
          if (Result.isFailure(result)) throw new Error(result.failure.message)
          expect(filesIn(out)).toEqual({ "a.txt": "a\n", "src/d.txt": "outside\n" })
        },
      )

      it("refuses a dependency outside it, before rendering", async () => {
        const { out, result } = await render(
          { ...fromUrl("../../away"), "../../away/boilerplate.yml": "variables: []\n" },
          {},
          undefined,
          true,
        )
        expect(filesIn(out)).toEqual({})
        expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
          `renders "../../away", a folder outside the runbook's folder, which Runbooks didn't read`,
        )
      })

      it("refuses a dependency that leaves it through a symbolic link in it", async () => {
        const files = { ...fromUrl("../dep"), "../../away/boilerplate.yml": "variables: []\n" }
        const { out, result } = await render(
          files,
          {},
          (root) => symlinkSync(path.join(root, "away"), path.join(root, "read", "dep")),
          true,
        )
        expect(filesIn(out)).toEqual({})
        expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
          `renders "../dep", a folder outside the runbook's folder`,
        )
      })

      it("refuses a dependency it doesn't hold, which Runbooks didn't read", async () => {
        const { out, result } = await render(fromUrl("../missing"), {}, undefined, true)
        expect(filesIn(out)).toEqual({})
        expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
          `renders "../missing", a folder Runbooks didn't read`,
        )
      })
    })
  })

  describe("keeps every file and folder a name writes inside the output folder", () => {
    const expectRefused = ({ root, result }: Rendered, says: string) => {
      expect(readdirSync(root)).toEqual(["template"])
      const message = Result.isFailure(result) ? result.failure.message : "rendered"
      expect(message).toContain(says)
      // Each value here holds `escaped`; a refusal quotes the name as written, never a value.
      expect(message).not.toContain("escaped")
    }

    const named = (name: string, config = "variables: []\n") => ({
      "boilerplate.yml": config,
      [name]: "x\n",
    })

    const withNamed = (name: string, { entry = "", config = "variables: []\n" } = {}) => ({
      "boilerplate.yml": `variables: []\nskip_files:\n  - path: "parts/**"\ndependencies:\n  - name: dep\n    template-url: ./parts/dep\n    output-folder: sub\n${entry}`,
      "parts/dep/boilerplate.yml": config,
      [`parts/dep/${name}`]: "d\n",
    })

    it.each([
      ["{{ .Name }}.txt", { Name: "../escaped" }, "a value that is a `../` path"],
      ["{{ .Name }}/f.txt", { Name: ".." }, "a folder's name that is `..`"],
      ["{{ .inputs.Name }}.txt", { inputs: { Name: "../escaped" } }, "a form's value under inputs"],
      ["{{ .outputs.b.k }}.txt", { outputs: { b: { k: "../escaped" } } }, "another block's output"],
    ])("refuses %p filled in with %j, %s, before writing anything", async (name, variables) => {
      expectRefused(await render(named(name), variables), "outside the output folder")
    })

    it("refuses a name its default fills in, when the render is given no value for it", async () => {
      const config = "variables:\n  - name: Name\n    default: ../escaped\n"
      expectRefused(await render(named("{{ .Name }}.txt", config)), "outside the output folder")
    })

    it("refuses a name a value fills in to an absolute path", async () => {
      expectRefused(await render(named("{{ .Name }}.txt"), { Name: "/escaped" }), "absolute path")
    })

    it("refuses an output folder holding a link a name could leave through, before rendering", async () => {
      const { root, result } = await render(
        named("{{ .Name }}/f.txt"),
        { Name: "link" },
        (temp, out) => {
          mkdirSync(path.join(temp, "elsewhere"))
          mkdirSync(out)
          symlinkSync(path.join(temp, "elsewhere"), path.join(out, "link"))
        },
      )
      expect(readdirSync(path.join(root, "elsewhere"))).toEqual([])
      expect(Result.isFailure(result) ? result.failure._tag : "rendered").toBe(
        "OutputFolderNotEmptyError",
      )
    })

    it.each([
      [".. {{- .Name }}/f.txt", { Name: "" }, "a trim marker, which makes the folder `..`"],
      ["{{ print .Name }}.txt", { Name: "../escaped" }, "an action other than a value by name"],
      ["{{{ .Name }}.txt", { Name: "escaped" }, "a third brace, which boilerplate can't render"],
      [
        "{{ .Name|print }}.txt",
        { Name: "../escaped", "Name|print": "inside" },
        "a pipeline, though a value's name is its text",
      ],
      // To the CLI's JSON reader `\/` is `/`, so the list prints as `[/../../escaped]`.
      ["{{ .L }}.txt", { L: '["\\/..\\/..\\/escaped"]' }, "a text its list type converts"],
    ])("refuses %p filled in with %j, %s, as one it cannot check", async (name, variables) => {
      const config = "variables:\n  - name: L\n    type: list\n    default: []\n"
      expectRefused(await render(named(name, config), variables), "cannot check before rendering")
    })

    it.each([
      ['  - path: "parts"', "a bare folder"],
      ['  - path: "parts/"', "a folder and a slash"],
      ['  - path: "parts/**"\n    if: "false"', "an `if` that is false"],
    ])("checks a name under a folder skip_files `%s` does not skip (%s)", async (entry) => {
      const config = `variables: []\nskip_files:\n${entry}\n`
      const files = named("parts/{{ .Name }}.txt", config)
      expectRefused(await render(files, { Name: "../../escaped" }), "outside the output folder")
    })

    it("checks a name in a folder whose name only starts like the one skip_files skips", async () => {
      const config = 'variables: []\nskip_files:\n  - path: "parts/**"\n'
      // The CLI fails on a skip_files folder that does not exist, so `parts` does.
      const files = { ...named("parts-more/{{ .Name }}.txt", config), "parts/p.txt": "p\n" }
      expectRefused(await render(files, { Name: "../../escaped" }), "outside the output folder")
    })

    it.each(['"parts/**"', '"./parts/**"'])(
      "renders a template whose name it cannot fill under a folder skip_files %s skips, as the CLI does",
      async (folder) => {
        const config = `variables: []\nskip_files:\n  - path: ${folder}\n`
        const { out, result } = await render({
          ...named("a.txt", config),
          "parts/sub/{{ .Unknown }}.txt": "u\n",
        })
        if (Result.isFailure(result)) throw new Error(result.failure.message)
        expect(filesIn(out)).toEqual({ "a.txt": "x\n" })
      },
    )

    it.each([
      [
        "a value it inherits, over its own default",
        withNamed("{{ .Name }}.txt", {
          config: "variables:\n  - name: Name\n    default: inside\n",
        }),
        { Name: "../../escaped" },
      ],
      [
        "its entry's default, over its own",
        withNamed("{{ .Q }}.txt", {
          entry: "    variables:\n      - name: Q\n        default: ../../escaped\n",
          config: "variables:\n  - name: Q\n    default: inside\n",
        }),
        {},
      ],
      [
        "its own default, with dont-inherit-variables, over the value the render was given",
        withNamed("{{ .Q }}.txt", {
          entry: "    dont-inherit-variables: true\n",
          config: "variables:\n  - name: Q\n    default: ../../escaped\n",
        }),
        { Q: "inside" },
      ],
      [
        "a for_each item, whichever item it is",
        withNamed("{{ .__each__ }}.txt", { entry: '    for_each: ["inside", "../../escaped"]\n' }),
        {},
      ],
    ])("refuses a dependency's name filled in with %s", async (_, files, variables) => {
      expectRefused(await render(files, variables), "outside the output folder")
    })

    it.each([
      [
        "a variable the var file sets for it by its name, `dep.Q`",
        withNamed("{{ .Q }}.txt", { config: "variables:\n  - name: Q\n    default: inside\n" }),
        { "dep.Q": "../../escaped" },
      ],
      [
        "a variable its var_files may set",
        {
          ...withNamed("{{ .Q }}.txt", {
            entry: '    var_files: ["{{ templateFolder }}/dep-vars.yml"]\n',
            config: "variables:\n  - name: Q\n    default: inside\n",
          }),
          "dep-vars.yml": "Q: ../../escaped\n",
        },
        {},
      ],
    ])(
      "refuses a dependency's name that reads %s, as one it cannot check",
      async (_, files, variables) => {
        expectRefused(await render(files, variables), "cannot check before rendering")
      },
    )

    it("writes each name as the CLI fills it in, inside the output folder", async () => {
      const files = withNamed("{{ .Up }}/{{ .__each__ }}.txt", {
        entry: '    for_each: ["i1", "i2"]\n',
      })
      files["{{ .Name }}/{{ .inputs.Name }}-{{ .outputs.b.k }}.txt"] = "t\n"
      const { out, result } = await render(files, {
        Name: "x",
        Up: "..",
        inputs: { Name: "y" },
        outputs: { b: { k: "z" } },
      })
      if (Result.isFailure(result)) throw new Error(result.failure.message)
      expect(filesIn(out)).toEqual({ "x/y-z.txt": "t\n", "i1.txt": "d\n", "i2.txt": "d\n" })
    })

    it("writes the names an int and a bool fill in, given or by default", async () => {
      const { out, result } = await render(
        {
          "boilerplate.yml":
            'variables:\n  - name: N\n    type: int\n  - name: On\n    type: bool\nskip_files:\n  - path: "parts/**"\ndependencies:\n  - name: dep\n    template-url: ./parts/dep\n    output-folder: "dep-{{ .N }}-{{ .On }}"\n',
          "node-{{ .N }}.txt": "t\n",
          "{{ .On }}.txt": "t\n",
          "n-{{ .N }}/{{ .inputs.N }}-{{ .M.k }}.txt": "t\n",
          "parts/dep/boilerplate.yml":
            "variables:\n  - name: D\n    type: int\n    default: 1000000\n  - name: Off\n    type: bool\n    default: false\n",
          "parts/dep/{{ .D }}-{{ .Off }}.txt": "d\n",
        },
        { N: 3, On: true, M: { k: -5 }, inputs: { N: 1_000_000 } },
      )
      if (Result.isFailure(result)) throw new Error(result.failure.message)
      expect(filesIn(out)).toEqual({
        "node-3.txt": "t\n",
        "true.txt": "t\n",
        "n-3/1000000--5.txt": "t\n",
        "dep-3-true/1000000-false.txt": "d\n",
      })
    })

    it("refuses a template of more than 10000 files and folders, before rendering it", async () => {
      const files: Record<string, string> = { "boilerplate.yml": "variables: []\n" }
      for (let i = 0; i < 10_000; i++) files[`f/${i}`] = ""
      expectRefused(await render(files), "more than 10000 files and folders")
    }, 60_000)

    it("refuses a template that renders more than 1000 templates, before rendering it", async () => {
      const items = JSON.stringify(Array.from({ length: 1_000 }, (_, i) => `i${i}`))
      const files = withNamed("d.txt", { entry: `    for_each: ${items}\n` })
      expectRefused(await render(files), "more than 1000 templates")
    }, 60_000)
  })

  describe("gives a template every value as data, never as a template", () => {
    const MARKER = path.join(os.tmpdir(), `runbooks-shell-marker-${process.pid}`)
    const SHELL = `{{ shell "touch" "${MARKER}" }}`
    const INCLUDE = '{{ include "/etc/hosts" }}'
    afterEach(() => rmSync(MARKER, { force: true }))

    const VALUES = [
      '{{ env "HOME" "none" }}',
      SHELL,
      INCLUDE,
      "a {{- b",
      "c }} d",
      '{{ "{{" }}',
      "plain",
    ]
    const TEMPLATE = {
      "boilerplate.yml": "variables: []\n",
      "v.txt": [
        '{{ range $i, $v := .L }}top={{ index $ (printf "A%d" $i) }}|{{ end }}',
        '{{ range $i, $v := .L }}nested={{ index $.outputs.b (printf "k%d" $i) }}|{{ end }}',
        "{{ range .L }}list={{ . }}|{{ end }}",
        "{{ range $k, $v := .M }}key={{ $k }} value={{ $v }}|{{ end }}",
        "",
      ].join("\n"),
    }
    const variables = {
      ...Object.fromEntries(VALUES.map((value, i) => [`A${i}`, value])),
      outputs: { b: Object.fromEntries(VALUES.map((value, i) => [`k${i}`, value])) },
      L: VALUES,
      M: Object.fromEntries(VALUES.map((value) => [value, value])),
    }

    it("renders each value as written: at the top level, under outputs, in a list, and as a map's key and value", async () => {
      const { out, result } = await render(TEMPLATE, variables)
      if (Result.isFailure(result)) throw new Error(result.failure.message)
      expect(existsSync(MARKER)).toBe(false)
      const sorted = [...VALUES].sort()
      expect(filesIn(out)["v.txt"]).toBe(
        [
          VALUES.map((value) => `top=${value}|`).join(""),
          VALUES.map((value) => `nested=${value}|`).join(""),
          VALUES.map((value) => `list=${value}|`).join(""),
          sorted.map((value) => `key=${value} value=${value}|`).join(""),
          "",
        ].join("\n"),
      )
    })

    it.each([
      ["{{ .A }}.txt", "a shell call", SHELL],
      ["{{ .A }}.txt", "an include", INCLUDE],
      ["{{ .outputs.b.k }}.txt", "a shell call", SHELL],
      ["{{ .outputs.b.k }}.txt", "an include", INCLUDE],
    ])("refuses the name %p filled in with %s, running nothing", async (name, _, value) => {
      const { root, result } = await render(
        { "boilerplate.yml": "variables: []\n", [name]: "x\n" },
        { A: value, outputs: { b: { k: value } } },
      )
      expect(Result.isFailure(result) ? result.failure.message : "rendered").toContain(
        "cannot check before rendering",
      )
      expect(readdirSync(root)).toEqual(["template"])
      expect(existsSync(MARKER)).toBe(false)
    })
  })
})
