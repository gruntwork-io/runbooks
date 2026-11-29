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
import type { RenderError } from "@runbooks/core/errors"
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
  renderFiles: () => Effect.die("the cold render does not use WASM"),
  prepareBundle: () => Effect.die("the cold render does not use WASM"),
  renderFilesWithHandle: () => Effect.die("the cold render does not use WASM"),
  releaseBundle: () => Effect.void,
  isReady: Effect.succeed(false),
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

const renderer = wasmBoilerplate(BINARY).pipe(
  Layer.provide(
    Layer.mergeAll(NodeFileSystemLive, offlineSpawner, Layer.succeed(WasmRuntime, noWasm)),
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
  readonly result: Result.Result<void, RenderError>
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
): Promise<Rendered> {
  if (!existsSync(BINARY))
    throw new Error(`${BINARY} is missing: run \`just fetch-boilerplate\` before these tests.`)
  // A `.` in the folder's path, as a home folder's may hold: a template-url
  // from `{{ templateFolder }}` is local whatever the folder is called.
  const root = mkdtempSync(path.join(os.tmpdir(), "boilerplate.cli-"))
  roots.push(root)
  const template = path.join(root, "template")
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
        yield* r.renderTemplate(template, out, variables)
      }),
    ).pipe(Effect.provide(renderer)),
  )
  return { root, out, result }
}

describe("the cold render, against the vendored boilerplate CLI", () => {
  it("renders a template's files with the values it is given", async () => {
    const { out, result } = await render(
      { "boilerplate.yml": "variables:\n  - name: Name\n", "hello.txt": "Hello, {{ .Name }}!\n" },
      { Name: "world" },
    )
    expect(Result.isSuccess(result)).toBe(true)
    expect(filesIn(out)).toEqual({ "hello.txt": "Hello, world!\n" })
  })

  // Audit 2026-11-19, finding "Generate runs the template's hooks": the cold
  // path passed --no-shell but not --no-hooks, so a `hooks:` command ran.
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

  describe("keeps every file a dependency writes inside the output folder", () => {
    // Audit 2026-11-19, finding "a dependency's `output-folder: ../x`
    // escapes the output folder": the CLI joins a dependency's output-folder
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

    it("refuses an output-folder that leaves through a symbolic link in the output folder", async () => {
      const { root, result } = await render(withDependency("link/inside"), {}, (temp, out) => {
        mkdirSync(path.join(temp, "elsewhere"))
        mkdirSync(out)
        symlinkSync(path.join(temp, "elsewhere"), path.join(out, "link"))
      })
      expect(Result.isFailure(result)).toBe(true)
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

    it("refuses an output-folder it cannot fill in exactly, as written", async () => {
      const { root, out, result } = await render(withDependency('{{ printf "../escaped" }}'))
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result))
        expect(result.failure.message).toContain("cannot check before rendering")
      expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
    })

    it("refuses a for_each item that leaves, whichever item it is", async () => {
      const files = withDependency("{{ .__each__ }}")
      files["boilerplate.yml"] += '\n    for_each: ["inside", "../escaped"]'
      const { root, out, result } = await render(files)
      expect(Result.isFailure(result)).toBe(true)
      expect([existsSync(out), existsSync(path.join(root, "escaped"))]).toEqual([false, false])
    })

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
    // dependencies cannot be read before it is fetched.
    it.each([
      ["git::https://example.invalid/templates.git//dep?ref=v1", "a forced getter"],
      ["git::parts/dep", "a forced getter, cloning a folder inside the template's"],
      ["github.com/gruntwork-io/no-such-template-xyz", "GitHub"],
      ["gitlab.com/x/y", "GitLab"],
      ["bitbucket.org/x/y", "Bitbucket"],
      ["x.s3.amazonaws.com/y", "S3"],
      ["../x.s3.amazonaws.com/y", "S3, after a `..`"],
      ["sub/www.googleapis.com/storage/v1/b/o", "GCS, after a plain folder name"],
      [
        "{{ templateFolder }}/../www.googleapis.com/storage/v1/b/o",
        "GCS, from the template's folder",
      ],
    ])("refuses %p, which the CLI fetches (%s), before fetching it", async (url) => {
      const { out, result } = await render(fromUrl(url))
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure.message).toContain(`renders "${url}"`)
        expect(result.failure.message).toContain('"{{ templateFolder }}/shared"')
      }
      expect(existsSync(out)).toBe(false)
    })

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
  })

  // Audit 2026-11-19, finding "a block output's value holding `{{ }}` is
  // evaluated": the CLI renders every var-file value and map key as a
  // template, and `outputs` reached it verbatim, so a value a script
  // published could call `env` or `include` any file.
  describe("gives a template every value as data, never as a template", () => {
    const VALUES = ['{{ env "HOME" "none" }}', "a {{- b", "c }} d", '{{ "{{" }}', "plain"]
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
  })
})
