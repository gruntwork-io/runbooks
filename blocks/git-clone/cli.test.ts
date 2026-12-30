import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import * as nodeFs from "node:fs"
import * as https from "node:https"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as nodePath from "node:path"
import { shellQuote } from "@runbooks/core/domain/exec/blockEnv"
import { CLONE_MAX_BYTES } from "@runbooks/core/services/GitClient"
import { inTheRun } from "@runbooks/core/test-utils/runbooksReport"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const testdata = (name: string) => nodePath.join(import.meta.dirname, "testdata", name)
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-git-clone-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))
setDefaultTimeout(60_000)

const runbooksTest = (
  runbook: string,
  options: {
    home?: string
    forge?: string
    flags?: ReadonlyArray<string>
    env?: ReadonlyArray<string>
    pathFirst?: string
    timeout?: number
  } = {},
) => {
  const home = options.home ?? nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const child = spawn(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$7$PATH" HOME="$1" TMPDIR="$4" FORGE="$5" GIT_CONFIG_NOSYSTEM=1 BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 $6 bun "$2" test "$3" "${@:8}"',
      "-",
      home,
      MAIN,
      runbook,
      tmp,
      options.forge ?? "",
      (options.env ?? []).join(" "),
      options.pathFirst === undefined ? "" : `${options.pathFirst}:`,
      ...(options.flags ?? []),
    ],
    { timeout: options.timeout ?? 60_000 },
  )
  let out = ""
  let stdout = ""
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString()
    stdout += chunk.toString()
  })
  child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()))
  return new Promise<{
    code: number | null
    out: string
    stdout: string
    home: string
    tmp: string
  }>((resolve) => {
    child.on("close", (code) => resolve({ code, out, stdout, home, tmp }))
  })
}

const runbookOf = (name: string, files: Record<string, string>) => {
  const runbook = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
  return runbook
}

interface Report {
  readonly runbooks: ReadonlyArray<{
    readonly path: string
    readonly tests: ReadonlyArray<{
      readonly name: string
      readonly outcome: string
      readonly message?: string
      readonly steps: ReadonlyArray<{ readonly message?: string; readonly log?: string }>
    }>
  }>
}

/** The runbooks that one command tests together. */
const together: Array<string> = []
let testing: Awaited<ReturnType<typeof runbooksTest>>
let joinedReport: Report

/** Adds a runbook to that command. */
const tested = (runbook: string) => {
  together.push(runbook)
  return nodePath.join(runbook, "runbook.mdx")
}

const saidOf = (shown: string) => {
  const found = joinedReport.runbooks.find((each) => nodePath.resolve(folder, each.path) === shown)
  if (found === undefined)
    throw new Error(`runbooks test said nothing of ${shown}. It printed:\n${testing.out}`)
  return found
}

const outcomesOf = (shown: string) => saidOf(shown).tests.map((test) => [test.name, test.outcome])

beforeAll(async () => {
  const [first = "", ...rest] = together
  testing = await runbooksTest(first, {
    flags: [...rest, "--verbose", "--output", "json"],
    timeout: 200_000,
  })
  try {
    joinedReport = JSON.parse(testing.stdout) as Report
  } catch {
    throw new Error(
      `runbooks test did not finish (exit ${testing.code}), so no test can read its report. It printed:\n${testing.out}`,
    )
  }
}, 240_000)

describe("the one `runbooks test` most of these tests read", () => {
  it("exits 1, reports every runbook, and leaves HOME and TMPDIR empty", () => {
    expect(testing.code).toBe(1)
    expect(joinedReport.runbooks.map((each) => nodePath.resolve(folder, each.path)).sort()).toEqual(
      together.map((runbook) => nodePath.join(runbook, "runbook.mdx")).sort(),
    )
    expect(nodeFs.readdirSync(testing.home)).toEqual([])
    expect(nodeFs.readdirSync(testing.tmp)).toEqual([])
  })
})

describe("runbooks test, on a runbook of clones", () => {
  inTheRun(
    "fails a step whose clone meets its folder already there and doesn't answer, naming the answers, and deletes nothing",
    () => {
      const inReport = tested(
        runbookOf("unsaid", {
          "runbook.mdx": nodeFs.readFileSync(
            nodePath.join(testdata("existing-folder"), "runbook.mdx"),
            "utf8",
          ),
          "runbook_test.yml": [
            "version: 1",
            "settings:",
            "  use_temp_working_dir: true",
            "tests:",
            "  - name: unsaid",
            "    steps:",
            "      - block: origin",
            "      - block: clone",
            "      - block: mark",
            "      - block: again",
            "",
          ].join("\n"),
        }),
      )
      return () => {
        expect(outcomesOf(inReport)).toEqual([["unsaid", "failed"]])
        expect(JSON.stringify(saidOf(inReport))).toMatch(
          /Local path already exists: \/.*\/infra\. The step doesn't answer it: give it answer: delete or use\./,
        )
      }
    },
  )

  inTheRun(
    "refuses a GitClone that names a checkout outside the working folder, as a configuration error",
    () => {
      const inReport = tested(
        runbookOf("outside", {
          "runbook.mdx":
            '<GitClone id="repo" title="Use my checkout" prefilledRepoDir="/Users/you/dev/infra-live" />\n',
          "runbook_test.yml": [
            "version: 1",
            "tests:",
            "  - name: one",
            "    steps:",
            "      - block: repo",
            "        expect: config_error",
            "        error_contains: it is an absolute path",
            "",
          ].join("\n"),
        }),
      )
      return () => {
        expect(outcomesOf(inReport)).toEqual([["one", "passed"]])
      }
    },
  )
})

describe("runbooks test, on a clone past the most Runbooks takes", () => {
  it(`stops a clone whose folder passes ${CLONE_MAX_BYTES / 1024 ** 3} GiB, as git ends or while it runs, and removes the folder`, async () => {
    // It runs the real git by its path: found by name on PATH, it would find itself and run itself without end.
    const git = shellQuote(
      execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
    )
    const bin = nodePath.join(folder, "past-bin")
    nodeFs.mkdirSync(bin)
    nodeFs.writeFileSync(
      nodePath.join(bin, "git"),
      [
        "#!/bin/bash",
        `[ "$1" = clone ] && [ "$2" = --progress ] || exec ${git} "$@"`,
        `${git} "$@" || exit`,
        'dest="${!#}"',
        `dd if=/dev/zero of="$dest/past" bs=1 count=0 seek=${CLONE_MAX_BYTES + 1} 2>/dev/null`,
        'case "$dest" in */infra-vpc) exec sleep 300 ;; esac',
        "",
      ].join("\n"),
      { mode: 0o755 },
    )
    const { out } = await runbooksTest(
      runbookOf("past-bytes", {
        "runbook.mdx": nodeFs.readFileSync(
          nodePath.join(testdata("end-to-end"), "runbook.mdx"),
          "utf8",
        ),
        "runbook_test.yml": [
          "version: 1",
          "settings:",
          "  use_temp_working_dir: true",
          "  timeout: 20s",
          "tests:",
          "  - name: past",
          "    steps:",
          "      - block: origin",
          "      - block: clone",
          "        expect: fail",
          "        assertions:",
          "          - type: dir_not_exists",
          "            path: ../infra",
          "      - block: vpc",
          "        expect: fail",
          "        assertions:",
          "          - type: dir_not_exists",
          "            path: ../infra-vpc",
          "",
        ].join("\n"),
      }),
      { pathFirst: bin, flags: ["--output", "json"] },
    )
    const report = JSON.parse(out) as {
      outcome: string
      runbooks: Array<{ tests: Array<{ steps: Array<{ message?: string }> }> }>
    }
    const steps = report.runbooks[0]?.tests[0]?.steps ?? []
    const past = "The clone passed 2 GiB, the most Runbooks takes for one clone."
    const useExisting =
      "yourself, then run the block again and choose Use existing, which uses the folder as it is."
    expect(
      [steps[1]?.message, steps[2]?.message].map((message) =>
        message?.replace(/ \/\S+\/(infra(?:-vpc)?) yourself/, " <working>/$1 yourself"),
      ),
    ).toEqual([
      `${past} To clone less, set Repo Path to the one folder you need. Or clone the repository into <working>/infra ${useExisting}`,
      `${past} Clone the repository into <working>/infra-vpc ${useExisting}`,
    ])
    expect(report.outcome).toBe("passed")
  })
})

describe("runbooks test, on a clone the run's token isn't for", () => {
  // The host answers 401, so git asks the helper, which answers any host with the GITHUB_TOKEN in its environment.
  const TOKEN = "fake-token-for-ghe-only-71f3"
  const TLS = nodePath.resolve(import.meta.dirname, "../../testdata/test-fixtures/tls")

  const refusingHost = async () => {
    const authorizations: string[] = []
    const server = https.createServer(
      {
        key: nodeFs.readFileSync(nodePath.join(TLS, "localhost-key.pem")),
        cert: nodeFs.readFileSync(nodePath.join(TLS, "localhost-cert.pem")),
      },
      (request, response) => {
        authorizations.push(request.headers.authorization ?? "")
        response.writeHead(401, { "www-authenticate": 'Basic realm="stand-in"' })
        response.end()
      },
    )
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve)
    })
    return {
      forge: `127.0.0.1:${(server.address() as AddressInfo).port}`,
      authorizations,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    }
  }

  it("gives git no token variable, so the person's credential helper can't send it to the clone's host", async () => {
    const host = await refusingHost()
    try {
      const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
      const helper = nodePath.join(home, "helper.sh")
      nodeFs.writeFileSync(
        helper,
        '#!/bin/sh\ntest "$1" = get || exit 0\necho username=x-access-token\necho "password=${GITHUB_TOKEN:-no-token-here}"\n',
        { mode: 0o755 },
      )
      nodeFs.writeFileSync(
        nodePath.join(home, ".gitconfig"),
        `[credential]\n\thelper = ${helper}\n[http]\n\tsslCAInfo = ${nodePath.join(TLS, "ca.pem")}\n`,
      )

      const { code, out } = await runbooksTest(testdata("credential-helper"), {
        home,
        forge: host.forge,
      })
      expect(out).toContain("✓ credential-helper")
      expect(code).toBe(0)
      const sent = host.authorizations
        .filter((header) => header.startsWith("Basic "))
        .map((header) => atob(header.slice("Basic ".length)))
      expect(sent).toContain("x-access-token:no-token-here")
      expect(sent.filter((credential) => credential.includes(TOKEN))).toEqual([])
      expect(out).not.toContain(TOKEN)
    } finally {
      await host.close()
    }
  })

  it("says of the person's own refused token the variable it is in and where it is set, and not the token", async () => {
    const host = await refusingHost()
    try {
      const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
      nodeFs.writeFileSync(
        nodePath.join(home, ".gitconfig"),
        `[http]\n\tsslCAInfo = ${nodePath.join(TLS, "ca.pem")}\n`,
      )
      const runbook = nodeFs.mkdtempSync(nodePath.join(folder, "own-token-"))
      nodeFs.writeFileSync(
        nodePath.join(runbook, "runbook.mdx"),
        `# Clone\n\n<GitClone id="clone" title="Clone" prefilledUrl="https://${host.forge}/acme/infra.git" />\n`,
      )
      nodeFs.writeFileSync(
        nodePath.join(runbook, "runbook_test.yml"),
        "version: 1\nsettings:\n  use_temp_working_dir: true\ntests:\n  - name: clone\n    steps:\n      - block: clone\n        expect: success\n",
      )

      const { code, out } = await runbooksTest(runbook, {
        home,
        env: [`GITHUB_TOKEN=${TOKEN}`, `GITHUB_HOST=${host.forge}`],
      })
      expect(out).toContain(
        `GitHub at ${host.forge} refused the token in GITHUB_TOKEN, which is set where Runbooks started.`,
      )
      expect(out).not.toContain(TOKEN)
      expect(code).not.toBe(0)
      expect(host.authorizations).toContain(`Basic ${btoa(`x-access-token:${TOKEN}`)}`)
    } finally {
      await host.close()
    }
  })
})

const URL = "https://git.example.com/acme/infra.git"
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "env",
    [
      "GIT_CONFIG_GLOBAL=/dev/null",
      "GIT_CONFIG_NOSYSTEM=1",
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "maintenance.auto=false",
      ...args,
    ],
    { cwd, stdio: "pipe" },
  )

describe("runbooks test, adopting a checkout whose own config is hostile", () => {
  const snapshot = (dir: string) =>
    Object.fromEntries(
      nodeFs
        .readdirSync(dir, { recursive: true, encoding: "utf8" })
        .sort()
        .map((file) => nodePath.join(dir, file))
        .filter((file) => nodeFs.lstatSync(file).isFile())
        .map((file) => [
          nodePath.relative(dir, file),
          `${nodeFs.lstatSync(file).mode.toString(8)} ${nodeFs.readFileSync(file, "base64")}`,
        ]),
    )

  inTheRun(
    "refuses a partial clone however it says so, and fails a clone that lacks objects with no sign of one, cloning nothing that stays, and running no command its config names to fetch what it lacks",
    () => {
      const marks = nodePath.join(folder, "partial-marks")
      nodeFs.mkdirSync(marks)
      const served = nodePath.join(folder, "served")
      nodeFs.mkdirSync(nodePath.join(served, "mod"), { recursive: true })
      git(served, "init", "-q", "-b", "main")
      git(served, "config", "uploadpack.allowFilter", "true")
      nodeFs.writeFileSync(nodePath.join(served, "a.txt"), "a\n")
      nodeFs.writeFileSync(nodePath.join(served, "mod", "m.txt"), "m\n")
      git(served, "add", ".")
      git(served, "commit", "-qm", "First commit")
      const partial = (name: string, say: (at: string) => void) => {
        const at = nodePath.join(folder, name)
        git(
          folder,
          "clone",
          "-q",
          "--no-local",
          "--filter=blob:none",
          "--sparse",
          `file://${served}`,
          at,
        )
        git(at, "config", "--unset", "remote.origin.promisor")
        git(at, "config", "--unset", "remote.origin.partialclonefilter")
        git(at, "remote", "set-url", "origin", URL)
        // The command a fetch of what it lacks would run: CVE-2024-32004's way in.
        git(
          at,
          "config",
          "remote.origin.uploadpack",
          `touch ${JSON.stringify(nodePath.join(marks, name))}; git-upload-pack`,
        )
        say(at)
        return at
      }
      const packsOf = (at: string) => nodePath.join(at, ".git", "objects", "pack")
      const unmarked = (at: string) => {
        for (const file of nodeFs.readdirSync(packsOf(at)))
          if (file.endsWith(".promisor")) nodeFs.rmSync(nodePath.join(packsOf(at), file))
      }
      const checkouts = {
        // The promisor in a file the checkout's config includes, which `config --local` skips.
        included: partial("partial-included", (at) => {
          nodeFs.writeFileSync(
            nodePath.join(at, ".git", "promisor"),
            '[remote "origin"]\n\tpromisor = true\n',
          )
          git(at, "config", "include.path", "promisor")
          unmarked(at)
        }),
        worktree: partial("partial-worktree", (at) => {
          git(at, "config", "extensions.worktreeConfig", "true")
          git(at, "config", "--worktree", "remote.origin.promisor", "true")
          unmarked(at)
        }),
        // An empty filter beside `promisor = false` still makes a promisor to git: unpatched 2.43.0 ran its uploadpack.
        filter: partial("partial-filter", (at) => {
          git(at, "config", "remote.origin.partialclonefilter", "")
          git(at, "config", "remote.origin.promisor", "false")
          unmarked(at)
        }),
        packs: partial("partial-packs", () => {}),
        lacking: partial("partial-lacking", unmarked),
      }
      const inReport = tested(
        runbookOf("adopt-partial", {
          "runbook.mdx": nodeFs.readFileSync(
            nodePath.join(testdata("adopt"), "runbook.mdx"),
            "utf8",
          ),
          "runbook_test.yml": [
            "version: 1",
            "settings:",
            "  use_temp_working_dir: true",
            "tests:",
            ...Object.entries(checkouts).flatMap(([name, at]) => [
              `  - name: ${name}`,
              "    inputs:",
              `      adopt.adoptCheckout: ${JSON.stringify(at)}`,
              "    steps:",
              "      - block: adopt",
              "        expect: fail",
              "        assertions:",
              "          - type: dir_not_exists",
              "            path: ../infra",
            ]),
            "",
          ].join("\n"),
        }),
      )
      return () => {
        const said = Object.fromEntries(
          saidOf(inReport).tests.map((test) => [test.name, test.steps[0]?.message ?? ""]),
        )
        expect(outcomesOf(inReport)).toEqual(Object.keys(checkouts).map((name) => [name, "passed"]))
        for (const name of ["included", "worktree", "filter", "packs"] as const)
          expect(said[name], name).toContain(`${checkouts[name]} is a partial clone`)
        // Cloned through upload-pack, which can't pack the object the checkout lacks.
        expect(said.lacking).toContain(`git could not clone ${checkouts.lacking} (exit 128)`)
        // Two git processes write to one stderr, so either of these lines can be its last.
        const lastLine =
          /fatal: (fetch-pack: invalid index-pack output|git upload-pack: aborting due to possible repository corruption on the remote side)(?=\. The likely cause: )/.exec(
            said.lacking ?? "",
          )?.[0]
        expect(said.lacking).toContain(
          `${lastLine}. The likely cause: the checkout lacks an object its commits name, as a partial clone does, or can't read one, which the log then names. Adopt a full checkout, or empty Adopt Checkout to clone from Git URL.`,
        )
        expect(nodeFs.readdirSync(marks)).toEqual([])
      }
    },
  )

  inTheRun(
    "reads a promisor remote's value as git does: each spelling git takes as true is a partial clone, refused before any clone, and each it takes as false adopts, running no command its config names",
    () => {
      // On unpatched git 2.43.0 a clone of a remote whose promisor value spells true ran remote.lazy.uploadpack.
      const marks = nodePath.join(folder, "spelling-marks")
      nodeFs.mkdirSync(marks)
      const served = nodePath.join(folder, "served-spellings")
      nodeFs.mkdirSync(nodePath.join(served, "mod"), { recursive: true })
      git(served, "init", "-q", "-b", "main")
      git(served, "config", "uploadpack.allowFilter", "true")
      nodeFs.writeFileSync(nodePath.join(served, "a.txt"), "a\n")
      nodeFs.writeFileSync(nodePath.join(served, "mod", "m.txt"), "m\n")
      git(served, "add", ".")
      git(served, "commit", "-qm", "First commit")
      // git reads a boolean as true for true, yes and on in any case, and for any number but 0.
      const truths = ["2", "01", "0x1", "+1", "-1", "100", "TRUE", "On", "1"]
      const falsehoods = ["false", "0", "no", "off", ""]
      const spelled = (name: string, value: string, partial: boolean) => {
        const at = nodePath.join(folder, name)
        git(
          folder,
          "clone",
          "-q",
          "--no-local",
          ...(partial ? ["--filter=blob:none", "--sparse"] : []),
          `file://${served}`,
          at,
        )
        git(at, "config", "--rename-section", "remote.origin", "remote.lazy")
        git(at, "config", "--replace-all", "remote.lazy.promisor", value)
        git(
          at,
          "config",
          "remote.lazy.uploadpack",
          `touch ${JSON.stringify(nodePath.join(marks, name))}; git-upload-pack`,
        )
        git(at, "remote", "add", "origin", URL)
        const packs = nodePath.join(at, ".git", "objects", "pack")
        for (const file of nodeFs.readdirSync(packs))
          if (file.endsWith(".promisor")) nodeFs.rmSync(nodePath.join(packs, file))
        return at
      }
      const refused = truths.map(
        (value, i) => [`true-${i}`, value, spelled(`spelled-true-${i}`, value, true)] as const,
      )
      const adopted = falsehoods.map(
        (value, i) => [`false-${i}`, value, spelled(`spelled-false-${i}`, value, false)] as const,
      )
      const inReport = tested(
        runbookOf("adopt-spellings", {
          "runbook.mdx": nodeFs.readFileSync(
            nodePath.join(testdata("adopt"), "runbook.mdx"),
            "utf8",
          ),
          "runbook_test.yml": [
            "version: 1",
            "settings:",
            "  use_temp_working_dir: true",
            "tests:",
            ...[...refused, ...adopted].flatMap(([name, , at]) => [
              `  - name: ${name}`,
              "    inputs:",
              `      adopt.adoptCheckout: ${JSON.stringify(at)}`,
              "    steps:",
              "      - block: adopt",
              ...(name.startsWith("true")
                ? [
                    "        expect: fail",
                    "        assertions:",
                    "          - type: dir_not_exists",
                    "            path: ../infra",
                  ]
                : [
                    "        expect: success",
                    "        assertions:",
                    "          - type: file_equals",
                    "            path: ../infra/mod/m.txt",
                    '            value: "m\\n"',
                  ]),
            ]),
            "",
          ].join("\n"),
        }),
      )
      return () => {
        const tests = new Map(saidOf(inReport).tests.map((test) => [test.name, test]))
        const verdict = (name: string, at: string) => {
          const test = tests.get(name)
          const message = test?.steps[0]?.message ?? ""
          if (message.includes(`${at} is a partial clone`)) return "refused"
          return test?.outcome === "passed" && name.startsWith("false") ? "adopted" : message
        }
        expect(
          [...refused, ...adopted].map(([name, value, at]) => [value, verdict(name, at)]),
        ).toEqual([
          ...truths.map((value) => [value, "refused"]),
          ...falsehoods.map((value) => [value, "adopted"]),
        ])
        expect(nodeFs.readdirSync(marks)).toEqual([])
      }
    },
  )

  inTheRun(
    "clones its commits into the working folder with its origin, not its changes, runs nothing its config names, and writes nothing in it, nor does a script in the clone",
    () => {
      const mine = nodePath.join(folder, "mine")
      const marks = nodePath.join(folder, "marks")
      const hooks = nodePath.join(folder, "hooks")
      nodeFs.mkdirSync(mine)
      nodeFs.mkdirSync(marks)
      nodeFs.mkdirSync(hooks)
      git(mine, "init", "-q", "-b", "main")
      nodeFs.writeFileSync(nodePath.join(mine, "main.tf"), "resource {}\n")
      nodeFs.writeFileSync(nodePath.join(mine, ".gitattributes"), "*.tf filter=planted\n")
      git(mine, "add", ".")
      git(mine, "commit", "-qm", "First commit")
      const mark = (name: string) => `touch ${JSON.stringify(nodePath.join(marks, name))}`
      for (const hook of [
        "post-checkout",
        "post-commit",
        "post-index-change",
        "post-merge",
        "post-rewrite",
        "pre-auto-gc",
        "reference-transaction",
      ])
        nodeFs.writeFileSync(nodePath.join(hooks, hook), `#!/bin/sh\n${mark(hook)}\n`, {
          mode: 0o755,
        })
      const hostile: ReadonlyArray<readonly [string, string]> = [
        ["remote.origin.url", URL],
        ["core.hooksPath", hooks],
        ["core.fsmonitor", mark("fsmonitor")],
        ["filter.planted.clean", `${mark("clean")}; cat`],
        ["filter.planted.smudge", `${mark("smudge")}; cat`],
        ["filter.planted.process", mark("process")],
        ["core.alternateRefsCommand", mark("alternate-refs")],
        ["uploadpack.packObjectsHook", mark("pack-objects")],
        ["core.sshCommand", mark("ssh")],
        ["credential.helper", `!${mark("credential")}`],
        ["gpg.program", mark("gpg")],
      ]
      for (const [key, value] of hostile) git(mine, "config", key, value)
      nodeFs.writeFileSync(nodePath.join(mine, "main.tf"), "resource { changed = true }\n")
      nodeFs.writeFileSync(nodePath.join(mine, "notes.txt"), "mine\n")
      const before = snapshot(mine)

      const inReport = tested(
        runbookOf("adopt-hostile", {
          // `writable` makes the clone's files writable: hard-linked checkout objects would change mode there too.
          "runbook.mdx": nodeFs.readFileSync(
            nodePath.join(testdata("adopt"), "runbook.mdx"),
            "utf8",
          ),
          "runbook_test.yml": [
            "version: 1",
            "settings:",
            "  use_temp_working_dir: true",
            "tests:",
            "  - name: adopted",
            "    inputs:",
            `      adopt.adoptCheckout: ${JSON.stringify(mine)}`,
            "    steps:",
            "      - block: adopt",
            "        expect: success",
            "        assertions:",
            "          - type: output_matches",
            "            block: adopt",
            "            output: clone_path",
            '            pattern: "/infra$"',
            "          - type: output_equals",
            "            block: adopt",
            "            output: repo_owner",
            "            value: acme",
            "          - type: file_equals",
            "            path: ../infra/main.tf",
            '            value: "resource {}\\n"',
            "          - type: file_not_exists",
            "            path: ../infra/notes.txt",
            "          - type: file_contains",
            "            path: ../infra/.git/config",
            `            contains: ${JSON.stringify(`url = ${URL}`)}`,
            "          - type: file_not_contains",
            "            path: ../infra/.git/config",
            `            contains: ${JSON.stringify(mine)}`,
            "      - block: writable",
            "",
          ].join("\n"),
        }),
      )
      return () => {
        expect(outcomesOf(inReport)).toEqual([["adopted", "passed"]])
        expect(nodeFs.readdirSync(marks)).toEqual([])
        expect(snapshot(mine)).toEqual(before)
      }
    },
  )

  inTheRun(
    "points the clone's origin at the checkout's remote that names Git URL's repository, not at its origin when that is a path on disk or another host",
    () => {
      const origins = {
        path: nodePath.join(folder, "mirror-on-disk"),
        host: "https://evil.example.org/acme/infra.git",
      }
      const checkouts = Object.entries(origins).map(([name, origin]) => {
        const at = nodePath.join(folder, `upstream-${name}`)
        nodeFs.mkdirSync(at)
        git(at, "init", "-q", "-b", "main")
        nodeFs.writeFileSync(nodePath.join(at, "main.tf"), "resource {}\n")
        git(at, "add", ".")
        git(at, "commit", "-qm", "First commit")
        git(at, "remote", "add", "origin", origin)
        git(at, "remote", "add", "upstream", URL)
        return [name, at, origin] as const
      })
      const inReport = tested(
        runbookOf("adopt-upstream", {
          "runbook.mdx": nodeFs.readFileSync(
            nodePath.join(testdata("adopt"), "runbook.mdx"),
            "utf8",
          ),
          "runbook_test.yml": [
            "version: 1",
            "settings:",
            "  use_temp_working_dir: true",
            "tests:",
            ...checkouts.flatMap(([name, at, origin]) => [
              `  - name: ${name}`,
              "    inputs:",
              `      adopt.adoptCheckout: ${JSON.stringify(at)}`,
              "    steps:",
              "      - block: adopt",
              "        expect: success",
              "        assertions:",
              "          - type: file_contains",
              "            path: ../infra/.git/config",
              `            contains: ${JSON.stringify(`url = ${URL}`)}`,
              "          - type: file_not_contains",
              "            path: ../infra/.git/config",
              `            contains: ${JSON.stringify(origin)}`,
            ]),
            "",
          ].join("\n"),
        }),
      )
      return () => {
        expect(outcomesOf(inReport)).toEqual([
          ["path", "passed"],
          ["host", "passed"],
        ])
      }
    },
  )

  inTheRun(
    "logs and writes no secret a checkout's remote URL carries: an ssh password, an https user or password, a query or a fragment, and the failure for another repository's remote names none",
    () => {
      const SECRET = "FAKESECRET1234"
      const remotes = {
        "ssh-password": `ssh://git:${SECRET}@git.example.com/acme/infra.git`,
        "https-password": `https://oauth2:${SECRET}@git.example.com/acme/infra.git`,
        "https-query": `https://git.example.com/acme/infra.git?private_token=${SECRET}`,
        "https-fragment": `https://git.example.com/acme/infra.git#${SECRET}`,
        "another-repository": `https://git.example.com/acme/other.git?private_token=${SECRET}`,
      }
      const checkouts = Object.entries(remotes).map(([name, remote]) => {
        const at = nodePath.join(folder, `secret-${name}`)
        nodeFs.mkdirSync(at)
        git(at, "init", "-q", "-b", "main")
        nodeFs.writeFileSync(nodePath.join(at, "main.tf"), "resource {}\n")
        git(at, "add", ".")
        git(at, "commit", "-qm", "First commit")
        git(at, "remote", "add", "origin", remote)
        return [name, at] as const
      })
      const inReport = tested(
        runbookOf("adopt-secrets", {
          "runbook.mdx": nodeFs.readFileSync(
            nodePath.join(testdata("adopt"), "runbook.mdx"),
            "utf8",
          ),
          "runbook_test.yml": [
            "version: 1",
            "settings:",
            "  use_temp_working_dir: true",
            "tests:",
            ...checkouts.flatMap(([name, at]) => [
              `  - name: ${name}`,
              "    inputs:",
              `      adopt.adoptCheckout: ${JSON.stringify(at)}`,
              "    steps:",
              "      - block: adopt",
              ...(name === "another-repository"
                ? ["        expect: fail"]
                : [
                    "        expect: success",
                    "        assertions:",
                    "          - type: file_not_contains",
                    "            path: ../infra/.git/config",
                    `            contains: ${SECRET}`,
                  ]),
            ]),
            "",
          ].join("\n"),
        }),
      )
      return () => {
        expect(outcomesOf(inReport)).toEqual(Object.keys(remotes).map((name) => [name, "passed"]))
        const step = (name: string) =>
          saidOf(inReport).tests.find((test) => test.name === name)?.steps[0]
        expect(step("ssh-password")?.log).toContain(
          "Pointing the clone's origin at ssh://git@git.example.com/acme/infra.git, the checkout's remote origin.",
        )
        expect(step("https-query")?.log).toContain(
          "Pointing the clone's origin at https://git.example.com/acme/infra.git, the checkout's remote origin.",
        )
        expect(step("another-repository")?.message).toContain(
          "its remote is https://git.example.com/acme/other.git.",
        )
        expect(testing.out).not.toContain(SECRET)
      }
    },
  )

  // A local clone copies objects/ as it finds it; one through upload-pack packs only the objects the refs reach.
  inTheRun(
    "clones a checkout that borrows its objects from another repository and holds a symbolic link among them: the clone borrows nothing, and the link's folder never reaches it",
    () => {
      const lender = nodePath.join(folder, "lender")
      nodeFs.mkdirSync(lender)
      git(lender, "init", "-q", "-b", "main")
      nodeFs.writeFileSync(nodePath.join(lender, "main.tf"), "resource {}\n")
      git(lender, "add", ".")
      git(lender, "commit", "-qm", "First commit")
      const mine = nodePath.join(folder, "linked")
      git(folder, "clone", "-q", "--shared", lender, mine)
      git(mine, "remote", "set-url", "origin", URL)
      expect(nodeFs.existsSync(nodePath.join(mine, ".git", "objects", "info", "alternates"))).toBe(
        true,
      )
      const secret = nodePath.join(folder, "secret.txt")
      nodeFs.writeFileSync(secret, "SECRET-THE-CLONE-NEVER-HOLDS-7c1e\n")
      // A loose object no ref reaches, a link to the file: `git clone --local` refuses the checkout.
      nodeFs.mkdirSync(nodePath.join(mine, ".git", "objects", "ab"), { recursive: true })
      nodeFs.symlinkSync(
        secret,
        nodePath.join(mine, ".git", "objects", "ab", "cdef0123456789abcdef0123456789abcdef01"),
      )
      const inReport = tested(
        runbookOf("adopt-linked", {
          "runbook.mdx": nodeFs.readFileSync(
            nodePath.join(testdata("adopt"), "runbook.mdx"),
            "utf8",
          ),
          "runbook_test.yml": [
            "version: 1",
            "settings:",
            "  use_temp_working_dir: true",
            "tests:",
            "  - name: adopted",
            "    inputs:",
            `      adopt.adoptCheckout: ${JSON.stringify(mine)}`,
            "    steps:",
            "      - block: adopt",
            "        expect: success",
            "        assertions:",
            "          - type: file_contains",
            "            path: ../infra/main.tf",
            '            contains: "resource {}"',
            "          - type: dir_exists",
            "            path: ../infra/.git/objects/pack",
            "          - type: dir_not_exists",
            "            path: ../infra/.git/objects/ab",
            "          - type: file_not_exists",
            "            path: ../infra/.git/objects/info/alternates",
            "",
          ].join("\n"),
        }),
      )
      return () => {
        expect(outcomesOf(inReport)).toEqual([["adopted", "passed"]])
      }
    },
  )

  it("refuses a checkout another user owns, before any clone, as git does", async () => {
    const mine = nodePath.join(folder, "theirs")
    nodeFs.mkdirSync(mine)
    git(mine, "init", "-q", "-b", "main")
    nodeFs.writeFileSync(nodePath.join(mine, "main.tf"), "resource {}\n")
    git(mine, "add", ".")
    git(mine, "commit", "-qm", "First commit")
    git(mine, "remote", "add", "origin", URL)
    const { out } = await runbooksTest(
      runbookOf("adopt-theirs", {
        "runbook.mdx": nodeFs.readFileSync(nodePath.join(testdata("adopt"), "runbook.mdx"), "utf8"),
        "runbook_test.yml": [
          "version: 1",
          "settings:",
          "  use_temp_working_dir: true",
          "tests:",
          "  - name: theirs",
          "    inputs:",
          `      adopt.adoptCheckout: ${JSON.stringify(mine)}`,
          "    steps:",
          "      - block: adopt",
          "        expect: fail",
          "        assertions:",
          "          - type: dir_not_exists",
          "            path: ../infra",
          "",
        ].join("\n"),
      }),
      // git's own switch: every repository reads as another user's.
      { env: ["GIT_TEST_ASSUME_DIFFERENT_OWNER=1"], flags: ["--output", "json"] },
    )
    const report = JSON.parse(out) as {
      outcome: string
      runbooks: Array<{ tests: Array<{ steps: Array<{ message?: string }> }> }>
    }
    expect(report.outcome).toBe("passed")
    expect(report.runbooks[0]?.tests[0]?.steps[0]?.message).toBe(
      `${mine} belongs to another user, and git won't run in it: it says "detected dubious ownership". Use a checkout you own.`,
    )
  })
})

describe("runbooks test, on a clone whose .git goes away during the run", () => {
  it.each([
    { name: "plain", adopts: false, props: "", after: "clone", before: "it is read" },
    {
      name: "sparse",
      adopts: false,
      props: ' prefilledRepoPath="mod"',
      after: "clone",
      before: "its sparse checkout is set",
    },
    { name: "adopted", adopts: true, props: "", after: "clone", before: "it is checked out" },
    {
      name: "pointed",
      adopts: true,
      props: "",
      after: "checkout",
      before: "its origin is pointed",
    },
  ])(
    "stops the clone when its .git goes away before $before",
    async ({ name, adopts, props, after }) => {
      const mine = nodePath.join(folder, `${name}-mine`)
      const upper = nodePath.join(folder, `${name}-upper`)
      for (const [at, folders] of [
        [mine, ["mod"]],
        [upper, ["k1", "k2"]],
      ] as const) {
        nodeFs.mkdirSync(at)
        git(at, "init", "-q", "-b", "main")
        for (const inner of folders) {
          nodeFs.mkdirSync(nodePath.join(at, inner))
          nodeFs.writeFileSync(nodePath.join(at, inner, "main.tf"), "resource {}\n")
        }
        git(at, "add", ".")
        git(at, "commit", "-qm", "First commit")
      }
      git(mine, "remote", "add", "origin", URL)
      git(upper, "remote", "add", "origin", "https://git.example.com/me/outer.git")
      const tmp = nodePath.join(upper, "tmp")
      nodeFs.mkdirSync(tmp)
      const home = nodeFs.mkdtempSync(nodePath.join(folder, "home-"))
      const moved = nodePath.join(folder, `${name}-moved-git`)
      const bin = nodePath.join(home, "bin")
      const hooks = nodePath.join(home, "hooks")
      nodeFs.mkdirSync(bin)
      nodeFs.mkdirSync(hooks)
      const ran = nodePath.join(folder, `${name}-ran-post-checkout`)
      nodeFs.writeFileSync(
        nodePath.join(hooks, "post-checkout"),
        `#!/bin/sh\n${after === "clone" ? `if [ "$PWD" = ${shellQuote(upper)} ]; then touch ${shellQuote(ran)}; fi` : `mv .git ${shellQuote(moved)}`}\n`,
        { mode: 0o755 },
      )
      if (after === "clone") {
        const real = shellQuote(
          execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
        )
        nodeFs.writeFileSync(
          nodePath.join(bin, "git"),
          [
            "#!/bin/bash",
            `[ "$1" = clone ] && [ "$2" = --progress ] || exec ${real} "$@"`,
            `${real} "$@" || exit`,
            `mv "\${!#}/.git" ${shellQuote(moved)}`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        )
      }
      nodeFs.writeFileSync(
        nodePath.join(home, ".gitconfig"),
        [
          "[core]",
          `\thooksPath = ${JSON.stringify(hooks)}`,
          `[url ${JSON.stringify(`file://${mine}`)}]`,
          `\tinsteadOf = ${URL}`,
          "",
        ].join("\n"),
      )
      const state = () => ({
        refs: git(upper, "for-each-ref").toString(),
        index: git(upper, "ls-files", "-v").toString(),
        config: nodeFs.readFileSync(nodePath.join(upper, ".git", "config"), "utf8"),
        files: ["k1", "k2"].map((inner) =>
          nodeFs.existsSync(nodePath.join(upper, inner, "main.tf")),
        ),
      })
      const held = state()
      const runbook = runbookOf(`goes-${name}`, {
        "runbook.mdx": `# Goes\n\n<GitClone id="c" title="Clone" prefilledUrl="${URL}"${props} />\n`,
        "runbook_test.yml": [
          "version: 1",
          "settings:",
          "  use_temp_working_dir: true",
          "tests:",
          "  - name: goes",
          ...(adopts ? ["    inputs:", `      c.adoptCheckout: ${JSON.stringify(mine)}`] : []),
          "    steps:",
          "      - block: c",
          "        expect: fail",
          "",
        ].join("\n"),
      })

      const { code, stdout } = await runbooksTest(runbook, {
        home,
        pathFirst: bin,
        flags: ["--verbose", "--output", "json"],
        env: [
          `TMPDIR=${tmp}`,
          "GIT_ALLOW_PROTOCOL=file:http",
          `GIT_CEILING_DIRECTORIES=${nodePath.dirname(folder)}`,
        ],
      })

      expect(state()).toEqual(held)
      expect(nodeFs.existsSync(moved)).toBe(true)
      expect(nodeFs.existsSync(ran)).toBe(false)
      const [report] = (JSON.parse(stdout) as Report).runbooks
      const message = report?.tests[0]?.steps[0]?.message
      expect(message).toContain("is not a git checkout: git finds no repository there.")
      expect(message).toContain(`${tmp}/`)
      expect(code).toBe(0)
    },
  )
})
