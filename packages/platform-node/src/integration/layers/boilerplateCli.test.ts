/**
 * The cold render against the vendored boilerplate CLI itself
 * (`just fetch-boilerplate`, resources/bin): what a template may do, and
 * what it may not, is the CLI's behaviour, so only the real CLI can show it.
 * Each test renders in a temp folder of its own and removes it.
 */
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

/** The cold render touches no WASM. */
const noWasm: WasmRuntimeShape = {
  renderTemplate: () => Effect.die("the cold render does not use WASM"),
  renderPreview: () => Effect.die("the cold render does not use WASM"),
}

/**
 * The real spawner, with every proxy at a closed port: a template the CLI
 * would fetch, were the check to let one through, fails without the network.
 */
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

/**
 * `renderer`, whose CLI is stopped past 256 MiB, so that a render the
 * template makes outgrow that is stopped in the first tenth of a second it
 * takes, not once it has the 4 GB it takes to finish.
 */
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

/** Each file under `folder`, by its path in it, with its text. */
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
  /** The temp folder that holds the template, the output folder and nothing else. */
  readonly root: string
  readonly out: string
  readonly result: Result.Result<void, RenderError | OutputFolderNotEmptyError>
}

/**
 * Renders a template of `files` (each by its path in the template's folder)
 * into an empty output folder, both in a temp folder of the test's own.
 */
async function render(
  files: Record<string, string> | ((root: string) => Record<string, string>),
  variables: Record<string, unknown> = {},
  /** Runs before the render, with the temp folder and the output folder's path. */
  prepare?: (root: string, out: string) => void,
  /**
   * Whether the render is given a folder it may read that holds the
   * template's, as the `<Template>` block gives its copy of the runbook's
   * files: `read/` in the temp folder, with the template at `read/template`.
   */
  withReadRoot = false,
  /** The renderer to render with. */
  using: typeof renderer = renderer,
): Promise<Rendered> {
  if (!existsSync(BINARY))
    throw new Error(`${BINARY} is missing: run \`just fetch-boilerplate\` before these tests.`)
  // A `.` in the folder's path, as a home folder's may hold: a template-url
  // from `{{ templateFolder }}` is local whatever the folder is called.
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
  // `repeat` builds a gigabyte in one call, and the CLI holds it whole
  // while it renders: the memory limit stops it, which no folder
  // measure or time limit can in time.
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

  // The cold path passed --no-shell but not --no-hooks, so a `hooks:`
  // command ran.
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
    // Each hook would make its marker: sub/dep-before and dep-after.
    expect(filesIn(out)).toEqual({ "a.txt": "a\n", "sub/d.txt": "d\n" })
  })

  // The check reads only the names that
  // hold `{{`, so a link already in the output folder led a plain name out.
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
    // A dependency's `output-folder: ../x` escapes the output folder: the
    // CLI joins a dependency's output-folder
    // to its parent's and writes there, wherever that is.
    /**
     * A template whose one dependency, `dep`, writes into `outputFolder`. It
     * is inside the template's folder, as the `<Template>` block's copy of
     * that folder holds it, and the template's own render skips it.
     */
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

    /** `withDependency`'s template, writing into `./sub`, whose dependency's own dependency writes into `{{ .Name }}`. */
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

    /**
     * `withDependency`'s template, its dependency writing into
     * `{{ .__each__ }}` once for each of `items`: listed in its `for_each`, or
     * the value of the list variable `Items` its `for_each_reference` names.
     * The template and the values to render it with.
     */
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
      "renders the dependency once for each item %s gives, in the folder it names",
      async (by) => {
        const { files, variables } = forEach(by, ["x", "y"])
        const { out, result } = await render(files, variables)
        if (Result.isFailure(result)) throw new Error(result.failure.message)
        expect(filesIn(out)).toEqual({ "a.txt": "a\n", "x/d.txt": "d\n", "y/d.txt": "d\n" })
      },
    )

    /** `withDependency`'s template, writing into `./src`, with its dependency rendered from `url`. */
    const fromUrl = (url: string) => {
      const files = withDependency("./src")
      files["boilerplate.yml"] = files["boilerplate.yml"].replace(
        '"{{ templateFolder }}/parts/dep"',
        JSON.stringify(url),
      )
      return files
    }

    // The CLI fetches each of these (probed offline through a closed proxy:
    // a clone, a Bitbucket API lookup, an S3 or a GCS request). Its own
    // dependencies cannot be read before it is fetched. The refusal quotes
    // each as written, but for a query value (see the redaction cases below).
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

    // A template-url may hold a token as its userinfo (`x-access-token:…@`),
    // and go-getter takes credentials in the query (`sshkey`,
    // `aws_access_key_secret`, a signed URL's signature).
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
      // The userinfo ends at the last `@`: a password may hold one.
      [
        "https://user:FAKESECRET1234@FAKESECRET5678@github.com/o/r",
        "a url whose password holds a `@`",
        'renders "https://<redacted>@github.com/o/r", which the boilerplate CLI may fetch',
      ],
      // A `@` after the first `?` is in the query: all after the `@` is query too.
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

    /**
     * `fromUrl`'s template, and another `dep` beside the template's folder:
     * outside it, where the `<Template>` block's copy of the folder has none.
     */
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
      // A folder name with no `.`, which the CLI reads as local.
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

    // The <Template> block gives the render its copy of the folders Runbooks
    // read, each at its path in the runbook's folder: a dependency beside the
    // template renders from there, and one outside it or not there doesn't.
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

  // A file's or folder's name is a template too: the CLI renders its path,
  // joins it to the output folder and writes there, `..` and all.
  describe("keeps every file and folder a name writes inside the output folder", () => {
    /**
     * Expects the render refused, with `says` in its message, before writing
     * anything: no output folder, and nothing beside it.
     */
    const expectRefused = ({ root, result }: Rendered, says: string) => {
      expect(readdirSync(root)).toEqual(["template"])
      const message = Result.isFailure(result) ? result.failure.message : "rendered"
      expect(message).toContain(says)
      // Each value here holds `escaped`; a refusal quotes the name as written, never a value.
      expect(message).not.toContain("escaped")
    }

    /** A template of one file, named `name`. */
    const named = (name: string, config = "variables: []\n") => ({
      "boilerplate.yml": config,
      [name]: "x\n",
    })

    /**
     * A template whose one dependency, `dep` in `parts`, which the template
     * skips, writes into `sub` and holds the file `name`. `entry` is more of
     * the dependency's entry, `config` its boilerplate.yml.
     */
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

    // Probed: the CLI skips every file under `parts/**` or `./parts/**`, at
    // any depth, and renders no name there. By `parts` or `parts/` it skips
    // the folder but not its files, and an `if` that is false skips nothing.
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
      // `..` leaves the dependency's own folder, `sub`, but not the output folder.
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

  // A block output's value holding `{{ }}` was evaluated: the CLI renders
  // every var-file value and map key as a
  // template, and `outputs` reached it verbatim, so a value a script
  // published could call `env` or `include` any file.
  describe("gives a template every value as data, never as a template", () => {
    /** The file a `shell` value would make, were it run. */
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

    // A name a value holding `{{` fills in is one the check can't know the
    // CLI's rendering of, so it is refused before the CLI runs.
    it.each([
      ["{{ .A }}.txt", SHELL],
      ["{{ .A }}.txt", INCLUDE],
      ["{{ .outputs.b.k }}.txt", SHELL],
      ["{{ .outputs.b.k }}.txt", INCLUDE],
    ])("refuses the name %p filled in with %p, running nothing", async (name, value) => {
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
