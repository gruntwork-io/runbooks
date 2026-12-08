import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import * as nodeFs from "node:fs"
import * as https from "node:https"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as nodePath from "node:path"
import { shellQuote } from "@runbooks/core/domain/exec/blockEnv"
import { CLONE_MAX_BYTES } from "@runbooks/core/services/GitClient"

// GitClone with a real git, the real file system and the real engine,
// through the `runbooks test` entry point, as an author runs it: no window
// and no network. Each run has only PATH from this process's environment
// (and FORGE, a host a test serves on 127.0.0.1), and a home and a
// temporary folder of its own, so no git reads the
// person's own config, and the test sees whether anything wrote to the
// home. The repositories are made in the run's working folder by the
// runbook's own Commands.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const testdata = (name: string) => nodePath.join(import.meta.dirname, "testdata", name)
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-git-clone-cli-"),
)
afterAll(() => nodeFs.rmSync(folder, { recursive: true, force: true }))
// As long as a run of `runbooks test` may take.
setDefaultTimeout(60_000)

/**
 * `runbooks test` on the runbook folder `runbook`, in `home` (a new one when
 * not given), with FORGE set to `forge`, and `flags` after the folder. It
 * doesn't block this process, so a host the test serves answers it.
 */
const runbooksTest = (
  runbook: string,
  options: {
    home?: string
    forge?: string
    flags?: ReadonlyArray<string>
    /** Variables added to its environment, each as NAME=value. */
    env?: ReadonlyArray<string>
    /** A folder put first on its PATH, so a command there runs in place of one of the same name. */
    pathFirst?: string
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
    { timeout: 60_000 },
  )
  let out = ""
  let stdout = ""
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString()
    stdout += chunk.toString()
  })
  child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()))
  // `out` is both streams, `stdout` its own: the report, with --verbose's log on standard error.
  return new Promise<{ code: number | null; out: string; stdout: string; home: string }>(
    (resolve) => {
      child.on("close", (code) => resolve({ code, out, stdout, home }))
    },
  )
}

/** A runbook folder holding `files`, under the test's folder. */
const runbookOf = (name: string, files: Record<string, string>) => {
  const runbook = nodePath.join(folder, name)
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
  return runbook
}

describe("runbooks test, on a runbook of clones", () => {
  it("runs end-to-end as its runbook_test.yml says: a clone, a block in it, a sparse clone, a local checkout and a failed clone", async () => {
    const { code, out, home } = await runbooksTest(testdata("end-to-end"))
    expect(out).toContain("✓ end-to-end")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("runs existing-folder as its runbook_test.yml says: a clone into a folder already there uses it, deletes it, or fails with no choice or another repository's URL, and Use existing runs nothing a checkout's config names", async () => {
    const { code, out, home } = await runbooksTest(testdata("existing-folder"))
    expect(out).toContain("✓ use-existing")
    expect(out).toContain("✓ delete-and-clone")
    expect(out).toContain("✓ no-choice")
    expect(out).toContain("✓ another-repository")
    // Use existing's git status, in a checkout whose config names a command for each thing it
    // could run, runs none of them: each would leave a file in the home folder.
    expect(out).toContain("✓ use-hostile")
    expect(out).toContain("Results: 5 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("fails a step whose clone meets its folder already there and doesn't answer, naming the answers, and deletes nothing", async () => {
    const { code, out } = await runbooksTest(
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
    expect(out).toContain("Results: 0 passed, 1 failed")
    expect(out).toMatch(
      /Local path already exists: \/.*\/infra\. The step doesn't answer it: give it answer: delete or use\./,
    )
    expect(code).toBe(1)
  })

  it("runs empty-repository as its runbook_test.yml says: a clone of a repository with no commits fails and keeps its empty clone, and the next run asks about it", async () => {
    const { code, out, home } = await runbooksTest(testdata("empty-repository"))
    expect(out).toContain("✓ kept")
    expect(out).toContain("✓ asks")
    expect(out).toContain("Results: 2 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("names the one answer a test may give an empty clone's question, and refuses answer: seed, which pushes, at its line", async () => {
    const empty = (name: string, answer: ReadonlyArray<string>) =>
      runbookOf(name, {
        "runbook.mdx": nodeFs.readFileSync(
          nodePath.join(testdata("empty-repository"), "runbook.mdx"),
          "utf8",
        ),
        "runbook_test.yml": [
          "version: 1",
          "settings:",
          "  use_temp_working_dir: true",
          "tests:",
          "  - name: again",
          "    steps:",
          "      - block: origin",
          "      - block: clone",
          "        expect: fail",
          "      - block: clone",
          ...answer,
          "",
        ].join("\n"),
      })
    const unsaid = await runbooksTest(empty("empty-unsaid", []))
    expect(unsaid.out).toMatch(
      /This repository has no commits yet: \/.*\/infra\. The step doesn't answer it: give it answer: delete\./,
    )
    expect(unsaid.code).toBe(1)
    const seeded = await runbooksTest(empty("empty-seed", ["        answer: seed"]))
    expect(seeded.out).toContain(
      `runbook_test.yml:11:9: tests[0].steps[2].answer: <GitClone> "clone"'s choice "seed" declares push, so a test never gives it: what it does, a test can't undo.`,
    )
    expect(seeded.code).toBe(1)
  })

  it("refuses a GitClone that names a checkout outside the working folder, as a configuration error", async () => {
    const { code, out } = await runbooksTest(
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
    expect(out).toContain("✓ one")
    expect(code).toBe(0)
  })
})

describe("runbooks test, on a clone past the most Runbooks takes", () => {
  it(`stops a clone whose folder passes ${CLONE_MAX_BYTES / 1024 ** 3} GiB, as git ends or while it runs, and removes the folder`, async () => {
    // A git that runs the real one, then, for GitClone's clone (`clone --progress`), writes a
    // sparse file of CLONE_MAX_BYTES + 1 bytes into its folder, which takes no space. Into
    // infra it then ends; into infra-vpc, the sparse clone, it waits until it is stopped.
    // It runs the real git by its path, found on this process's PATH before the run's puts
    // this one first: by name, it could find itself, and run itself without end.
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
    // Each says what the person can do instead (vpc sets Repo Path already), and names the
    // clone's folder, in the run's own working folder: <working> here.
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
  // The run holds a GITHUB_TOKEN for another host, and
  // the home's git config names a credential helper that answers any host
  // with the GITHUB_TOKEN in its environment, as `gh auth git-credential`
  // does for github.com. The clone's host answers 401, so git asks the
  // helper. The token must not reach that host.
  const TOKEN = "fake-token-for-ghe-only-71f3"
  const TLS = nodePath.resolve(import.meta.dirname, "../../testdata/test-fixtures/tls")

  /** A git host on 127.0.0.1 over TLS that answers every request 401, and keeps each Authorization header. */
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
      // The helper ran, and had no token to answer with.
      expect(sent).toContain("x-access-token:no-token-here")
      expect(sent.filter((credential) => credential.includes(TOKEN))).toEqual([])
      expect(out).not.toContain(TOKEN)
    } finally {
      await host.close()
    }
  })
})

describe("runbooks test, adopting a checkout whose own config is hostile", () => {
  // The person's checkout, outside the run's working folder, made here with
  // a real git that reads no config but the checkout's: one of
  // git.example.com/acme/infra, with changes not committed, and config that
  // names a command for each thing git may run from a repository's config,
  // each of which leaves a file in `marks`. The clone reaches no host:
  // git.example.com doesn't answer.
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
        ...args,
      ],
      { cwd, stdio: "pipe" },
    )
  /** Every file under `dir`, by its path from there, with its mode and what it holds. */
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

  it("runs adopt as its runbook_test.yml says: a path that isn't a full one, and one with no checkout, fail before any clone", async () => {
    const { code, out, home } = await runbooksTest(testdata("adopt"))
    expect(out).toContain("✓ not-a-full-path")
    expect(out).toContain("✓ no-checkout-there")
    expect(out).toContain("Results: 2 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("refuses a partial clone however it says so, and fails a clone that lacks objects with no sign of one, cloning nothing that stays, and running no command its config names to fetch what it lacks", async () => {
    // A repository on disk that serves partial clones, and a sparse partial clone of it, which
    // lacks mod/m.txt's object: checking it out would fetch it from its promisor remote.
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
    /** A sparse partial clone of `served` at `name`, its origin Git URL's, as `say` leaves its config. */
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
    /** Its packs unmarked: only its config, if anything, says it is a partial clone. */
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
      // The promisor in its worktree's config.
      worktree: partial("partial-worktree", (at) => {
        git(at, "config", "extensions.worktreeConfig", "true")
        git(at, "config", "--worktree", "remote.origin.promisor", "true")
        unmarked(at)
      }),
      // Only a filter for its remote, which makes that remote a promisor to git all the same: an
      // unpatched git 2.43.0 ran its uploadpack, an empty filter or `promisor = false` beside it.
      filter: partial("partial-filter", (at) => {
        git(at, "config", "remote.origin.partialclonefilter", "")
        git(at, "config", "remote.origin.promisor", "false")
        unmarked(at)
      }),
      // No promisor in any config: only the packs it fetched say so.
      packs: partial("partial-packs", () => {}),
      // No sign at all: it lacks mod/m.txt's object all the same.
      lacking: partial("partial-lacking", unmarked),
    }
    const { out, home } = await runbooksTest(
      runbookOf("adopt-partial", {
        "runbook.mdx": nodeFs.readFileSync(nodePath.join(testdata("adopt"), "runbook.mdx"), "utf8"),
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
      { flags: ["--output", "json"] },
    )
    const report = JSON.parse(out) as {
      outcome: string
      runbooks: Array<{ tests: Array<{ name: string; steps: Array<{ message?: string }> }> }>
    }
    const said = Object.fromEntries(
      (report.runbooks[0]?.tests ?? []).map((test) => [test.name, test.steps[0]?.message ?? ""]),
    )
    expect(report.outcome).toBe("passed")
    for (const name of ["included", "worktree", "filter", "packs"] as const)
      expect(said[name], name).toContain(`${checkouts[name]} is a partial clone`)
    // Cloned through upload-pack, which can't pack the object the checkout lacks.
    expect(said.lacking).toContain(`git could not clone ${checkouts.lacking} (exit 128)`)
    expect(said.lacking).toContain(
      "fatal: fetch-pack: invalid index-pack output. The likely cause: the checkout lacks an object its commits name, as a partial clone does, or can't read one, which the log then names. Adopt a full checkout, or empty Adopt Checkout to clone from Git URL.",
    )
    expect(nodeFs.readdirSync(marks)).toEqual([])
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("reads a promisor remote's value as git does: each spelling git takes as true is a partial clone, refused before any clone, and each it takes as false adopts, running no command its config names", async () => {
    // A remote `lazy` whose promisor value is a spelling of true, packs
    // unmarked. On unpatched git 2.43.0 a clone of it ran remote.lazy.uploadpack.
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
    /** A checkout of `served` at `name`, partial or full, its `lazy` remote's promisor `value`. */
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
    const { out, home } = await runbooksTest(
      runbookOf("adopt-spellings", {
        "runbook.mdx": nodeFs.readFileSync(nodePath.join(testdata("adopt"), "runbook.mdx"), "utf8"),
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
      { flags: ["--output", "json"] },
    )
    const report = JSON.parse(out) as {
      runbooks: Array<{
        tests: Array<{ name: string; outcome: string; steps: Array<{ message?: string }> }>
      }>
    }
    const tests = new Map((report.runbooks[0]?.tests ?? []).map((test) => [test.name, test]))
    /** "refused" as a partial clone, "adopted", or what the run said instead. */
    const verdict = (name: string, at: string) => {
      const test = tests.get(name)
      const message = test?.steps[0]?.message ?? ""
      if (message.includes(`${at} is a partial clone`)) return "refused"
      return test?.outcome === "passed" && name.startsWith("false") ? "adopted" : message
    }
    expect([...refused, ...adopted].map(([name, value, at]) => [value, verdict(name, at)])).toEqual(
      [
        ...truths.map((value) => [value, "refused"]),
        ...falsehoods.map((value) => [value, "adopted"]),
      ],
    )
    expect(nodeFs.readdirSync(marks)).toEqual([])
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("clones its commits into the working folder with its origin, not its changes, runs nothing its config names, and writes nothing in it, nor does a script in the clone", async () => {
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
    // Changed since its last commit, and not tracked: neither is cloned.
    nodeFs.writeFileSync(nodePath.join(mine, "main.tf"), "resource { changed = true }\n")
    nodeFs.writeFileSync(nodePath.join(mine, "notes.txt"), "mine\n")
    const before = snapshot(mine)

    const { code, out, home } = await runbooksTest(
      runbookOf("adopt-hostile", {
        // Its `writable` makes the clone's files writable: had the clone hard-linked the
        // checkout's objects, it would change their modes in the checkout too.
        "runbook.mdx": nodeFs.readFileSync(nodePath.join(testdata("adopt"), "runbook.mdx"), "utf8"),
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
    expect(out).toContain("✓ adopted")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(marks)).toEqual([])
    expect(snapshot(mine)).toEqual(before)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("points the clone's origin at the checkout's remote that names Git URL's repository, not at its origin when that is a path on disk or another host", async () => {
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
    const { code, out } = await runbooksTest(
      runbookOf("adopt-upstream", {
        "runbook.mdx": nodeFs.readFileSync(nodePath.join(testdata("adopt"), "runbook.mdx"), "utf8"),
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
    expect(out).toContain("✓ path")
    expect(out).toContain("✓ host")
    expect(code).toBe(0)
  })

  it("logs and writes no secret a checkout's remote URL carries: an ssh password, an https user or password, a query or a fragment, and the failure for another repository's remote names none", async () => {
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
    const { code, out, stdout } = await runbooksTest(
      runbookOf("adopt-secrets", {
        "runbook.mdx": nodeFs.readFileSync(nodePath.join(testdata("adopt"), "runbook.mdx"), "utf8"),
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
      // Every step's log, the successful ones' too, and every step's message.
      { flags: ["--verbose", "--output", "json"] },
    )
    expect(code).toBe(0)
    const report = JSON.parse(stdout) as {
      outcome: string
      runbooks: Array<{
        tests: Array<{ name: string; steps: Array<{ message?: string; log?: string }> }>
      }>
    }
    expect(report.outcome).toBe("passed")
    const step = (name: string) =>
      report.runbooks[0]?.tests.find((test) => test.name === name)?.steps[0]
    // The log and the failure name each URL, with its secret left out.
    expect(step("ssh-password")?.log).toContain(
      "Pointing the clone's origin at ssh://git@git.example.com/acme/infra.git, the checkout's remote origin.",
    )
    expect(step("https-query")?.log).toContain(
      "Pointing the clone's origin at https://git.example.com/acme/infra.git, the checkout's remote origin.",
    )
    expect(step("another-repository")?.message).toContain(
      "its remote is https://git.example.com/acme/other.git.",
    )
    expect(out).not.toContain(SECRET)
  })

  // Adopt Checkout clones with --no-local. A local clone copies objects/ as it finds it; one
  // through upload-pack reads objects the refs reach, and writes a pack of its own.
  it("clones a checkout that borrows its objects from another repository and holds a symbolic link among them: the clone borrows nothing, and the link's folder never reaches it", async () => {
    // A checkout whose objects are another repository's (`objects/info/alternates`).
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
    const { code, out } = await runbooksTest(
      runbookOf("adopt-linked", {
        "runbook.mdx": nodeFs.readFileSync(nodePath.join(testdata("adopt"), "runbook.mdx"), "utf8"),
        // The link's folder isn't in the clone: its objects are packs git wrote, of what the refs reach.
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
    expect(out).toContain("✓ adopted")
    expect(code).toBe(0)
  })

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
