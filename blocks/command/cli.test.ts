import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const folder = nodeFs.realpathSync(
  nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-command-cli-"),
)
afterAll(() => {
  spawnSync("chmod", ["-R", "u+rwx", folder])
  nodeFs.rmSync(folder, { recursive: true, force: true })
})

const ignoresCase = (): boolean => {
  nodeFs.writeFileSync(nodePath.join(folder, "Case-Probe"), "")
  return nodeFs.existsSync(nodePath.join(folder, "case-probe"))
}

const writeFiles = (runbook: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    nodeFs.mkdirSync(nodePath.dirname(nodePath.join(runbook, file)), { recursive: true })
    nodeFs.writeFileSync(nodePath.join(runbook, file), text)
  }
}

const runbooksTest = (
  name: string,
  files: Record<string, string>,
  flags: ReadonlyArray<string> = [],
) => {
  const runbook = nodePath.join(folder, name)
  writeFiles(runbook, files)
  return runbooksTestIn(runbook, flags)
}

const runbooksTestIn = (
  runbook: string,
  flags: ReadonlyArray<string> = [],
  home = nodeFs.mkdtempSync(nodePath.join(folder, "home-")),
  userProfile = "",
) => {
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$4" USERPROFILE="$5" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$2" test "${@:6}" "$3"',
      "-",
      home,
      MAIN,
      runbook,
      tmp,
      userProfile,
      ...flags,
    ],
    // SIGTERM would not stop a command whose event loop is starved.
    { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
  )
  return { code: ran.status, out: ran.stdout + ran.stderr, home, tmp }
}

const HOSTILE = "it's $(touch pwned) * `touch pwned`"

const TEST_FILE = `version: 1
tests:
  - name: commands
    steps:
      - block: make
        expect: success
        assertions:
          - type: output_equals
            block: make
            output: value
            value: ${JSON.stringify(HOSTILE)}
      - block: use
        expect: warn
      - block: fails
        expect: fail
`

describe("runbooks test, on a runbook of commands", () => {
  it("runs each with bash, as written: outputs, envFrom, env and exit codes", () => {
    const { code, out, home } = runbooksTest("commands", {
      "runbook.mdx": [
        '<Command id="make" path="scripts/make.sh" outputs={["value"]} />',
        '<Command id="use" path="scripts/use.sh" envFrom={["make"]} env={{ VALUE: "{{ .outputs.make.value }}", COUNT: 2 }} />',
        '<Command id="fails" command="exit 3" />',
      ].join("\n\n"),
      "scripts/make.sh": [
        "#!/bin/bash",
        `printf 'value=%s\\n' ${shellQuoted(HOSTILE)} >> "$RUNBOOK_OUTPUT"`,
        `echo 'FROM_MAKE=made' >> "$RUNBOOK_ENV"`,
        'log_info "made it"',
      ].join("\n"),
      "scripts/use.sh": [
        "#!/bin/bash",
        `format='{{.Names}}'; [ "\${#format}" = 10 ] || exit 1`,
        `[ "$VALUE" = ${shellQuoted(HOSTILE)} ] || exit 1`,
        `[ "$COUNT" = 2 ] || exit 1`,
        `[ "$FROM_MAKE" = made ] || exit 1`,
        "[ ! -e pwned ] || exit 1",
        "exit 2",
      ].join("\n"),
      "runbook_test.yml": TEST_FILE,
    })
    expect(out).toContain("✓ commands")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(nodeFs.readdirSync(home)).toEqual([])
  })

  it("shows a 100 MB line with no newline as its start, and says how much of it was cut", () => {
    const { code, out } = runbooksTest(
      "long-line",
      {
        "runbook.mdx": `<Command id="long" command="head -c 104857600 /dev/zero | tr '\\0' x" />`,
        "runbook_test.yml":
          "version: 1\ntests:\n  - name: long\n    steps:\n      - block: long\n        expect: success\n",
      },
      ["--verbose"],
    )
    expect(out.length).toBeLessThan(100_000)
    const kept = /\| (x+)/.exec(out)?.[1]?.length ?? 0
    expect(kept).toBeGreaterThan(16_000)
    expect(out).toContain(`cut the rest of this line: ${104_857_600 - kept} characters`)
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  }, 60_000)

  it("times out a command that never stops printing", () => {
    const { code, out } = runbooksTest("flooding", {
      // It ends by itself: a command killed for not answering leaves its script running.
      "runbook.mdx": '<Command id="c" command="while [ $SECONDS -lt 90 ]; do echo hello; done" />',
      "runbook_test.yml":
        "version: 1\nsettings:\n  timeout: 2s\ntests:\n  - name: flood\n    steps:\n      - block: c\n        expect: success\n",
    })
    expect(out).toContain("got timeout")
    expect(code).toBe(1)
  }, 70_000)

  it("fails a step whose script does not end as expected", () => {
    const { code, out } = runbooksTest("failing", {
      "runbook.mdx": '<Command id="c" command="exit 1" />',
      "runbook_test.yml":
        "version: 1\ntests:\n  - name: one\n    steps:\n      - block: c\n        expect: success\n",
    })
    expect(out).toContain("✗ c: fail (expected success")
    expect(code).toBe(1)
  })

  it("fails a block whose environment no process can be started with, before it starts, naming its largest sources", () => {
    const writers = ["m1", "m2", "m3"]
    const variables = 7
    const bytes = 120_000
    expect(writers.length * variables * bytes).toBeGreaterThan(2 * 1024 * 1024)
    const writer = (prefix: string) =>
      [
        "#!/bin/bash",
        `v=$(head -c ${bytes} /dev/zero | tr '\\0' v)`,
        `for i in ${Array.from({ length: variables }, (_, i) => i + 1).join(" ")}; do echo "${prefix}_$i=$v" >> "$RUNBOOK_ENV"; done`,
      ].join("\n")
    const { code, out } = runbooksTest("large-env", {
      "runbook.mdx": [
        ...writers.map((id) => `<Command id="${id}" path="scripts/${id}.sh" />`),
        `<Command id="use" command="echo ok" envFrom={${JSON.stringify(writers)}} />`,
      ].join("\n\n"),
      ...Object.fromEntries(writers.map((id) => [`scripts/${id}.sh`, writer(id.toUpperCase())])),
      "runbook_test.yml":
        "version: 1\ntests:\n  - name: large\n    steps:\n" +
        [...writers, "use"]
          .map((block) => `      - block: ${block}\n        expect: success\n`)
          .join(""),
    })
    expect(out).toContain("✗ use: fail (expected success")
    expect(out).not.toContain("E2BIG")
    expect(out).toMatch(/environment is \d+ bytes/)
    expect(out).toContain("983040 bytes")
    expect(out).toMatch(/m\d \(840098 bytes\)/)
    expect(code).toBe(1)
  })
})

describe("runbooks test, on a runbook with files of its own", () => {
  const ONE_TEST = (block: string, assertions = "") =>
    `version: 1\ntests:\n  - name: one\n    steps:\n      - block: ${block}\n        expect: success\n${assertions}`

  const snapshot = (root: string, under = ""): ReadonlyArray<string> =>
    nodeFs
      .readdirSync(nodePath.join(root, under))
      .sort()
      .flatMap((entry) => {
        const name = nodePath.join(under, entry)
        const at = nodePath.join(root, name)
        const stat = nodeFs.lstatSync(at)
        const mode = (stat.mode & 0o777).toString(8)
        if (stat.isSymbolicLink()) return [`${name} -> ${nodeFs.readlinkSync(at)}`]
        if (stat.isDirectory())
          return [
            `${name}/ ${mode}`,
            ...((stat.mode & 0o500) === 0o500 ? snapshot(root, name) : []),
          ]
        if (!stat.isFile() || (stat.mode & 0o400) === 0) return [`${name} ${mode} ${stat.size}`]
        return [`${name} ${mode} ${nodeFs.readFileSync(at).toString("base64")}`]
      })

  it("copies the folder for each run, leaving out the folders it skips, each link, special file, file over 1 MiB and unreadable one, naming each it leaves out, and leaves the folder as it was", () => {
    const runbook = nodePath.join(folder, "own-files")
    const OUTSIDE = "fake-outside-secret-7c1e"
    writeFiles(folder, { "outside-secret.txt": OUTSIDE })
    writeFiles(runbook, {
      "runbook.mdx": '<Command id="probe" path="scripts/probe.sh" outputs={["listing"]} />',
      "runbook_test.yml": ONE_TEST(
        "probe",
        [
          "        assertions:",
          "          - type: output_equals",
          "            block: probe",
          "            output: listing",
          "            value: ./runbook.mdx ./runbook_test.yml ./scripts ./scripts/keep.txt ./scripts/lib.sh ./scripts/probe.sh",
          "",
        ].join("\n"),
      ),
      "scripts/probe.sh": [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'cd "$RUNBOOK_SOURCE_FILES"',
        `! grep -r ${OUTSIDE} .`,
        `echo "listing=$(find . -mindepth 1 | LC_ALL=C sort | paste -sd' ' -)" >> "$RUNBOOK_OUTPUT"`,
        "echo scribbled > scripts/lib.sh",
        "rm scripts/keep.txt",
        "mkdir added",
      ].join("\n"),
      "scripts/lib.sh": "greeting() { echo hello; }\n",
      "scripts/keep.txt": "kept\n",
      "scripts/node_modules/x.js": "x\n",
      ".terraform/providers/p": "p\n",
      ".terragrunt-cache/c": "c\n",
      ".git/HEAD": "ref: refs/heads/main\n",
      "locked.txt": "locked\n",
      "locked/inside.txt": "inside\n",
      ...Object.fromEntries(
        Array.from({ length: 2001 }, (_, i) => [`node_modules/pkg/f${i}.js`, ""]),
      ),
    })
    nodeFs.chmodSync(nodePath.join(runbook, "scripts/probe.sh"), 0o755)
    nodeFs.writeFileSync(nodePath.join(runbook, "big.bin"), Buffer.alloc(1024 * 1024 + 1))
    nodeFs.symlinkSync("scripts/lib.sh", nodePath.join(runbook, "link.sh"))
    nodeFs.symlinkSync("../outside-secret.txt", nodePath.join(runbook, "outside"))
    expect(spawnSync("mkfifo", [nodePath.join(runbook, "pipe")]).status).toBe(0)
    nodeFs.chmodSync(nodePath.join(runbook, "locked.txt"), 0o000)
    nodeFs.chmodSync(nodePath.join(runbook, "locked"), 0o000)
    try {
      const before = snapshot(runbook)
      const { code, out } = runbooksTestIn(runbook)
      expect(out).toContain("Results: 1 passed, 0 failed")
      expect(code).toBe(0)
      expect(out).toContain("runbook.mdx:1:1: warning notCopied:")
      for (const name of ["link.sh", "outside", "pipe", "big.bin", "locked.txt", "locked"])
        expect(out).toContain(name)
      expect(out).not.toContain(OUTSIDE)
      expect(snapshot(runbook)).toEqual(before)
    } finally {
      nodeFs.chmodSync(nodePath.join(runbook, "locked"), 0o755)
      nodeFs.chmodSync(nodePath.join(runbook, "locked.txt"), 0o644)
    }
  }, 60_000)

  it("runs a read-only script file, and one in a folder the copy skips, from their places in it", () => {
    const runbook = nodePath.join(folder, "script-places")
    writeFiles(runbook, {
      "runbook.mdx": [
        '<Command id="read-only" path="./scripts/read-only.sh" />',
        '<Command id="skipped" path="node_modules/pkg/run.sh" />',
      ].join("\n\n"),
      "runbook_test.yml": `${ONE_TEST("read-only").trimEnd()}\n      - block: skipped\n`,
      "scripts/read-only.sh": '[ "$0" -ef "$RUNBOOK_SOURCE_FILES/scripts/read-only.sh" ]\n',
      "node_modules/pkg/run.sh": '[ "$0" -ef "$RUNBOOK_SOURCE_FILES/node_modules/pkg/run.sh" ]\n',
    })
    nodeFs.chmodSync(nodePath.join(runbook, "scripts/read-only.sh"), 0o444)
    const { code, out } = runbooksTestIn(runbook)
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  const besideHelper = (at: string) =>
    [
      "#!/usr/bin/env bash",
      "set -eu",
      '. "$(dirname "$0")/helpers.sh"',
      "helper",
      `[ "$0" = "$RUNBOOK_SOURCE_FILES/${at}" ]`,
      '[ -x "$0" ]',
    ].join("\n")

  /** A runbook in `<D>/outer/rb` whose one block runs `path`, a script with a helper beside it. */
  const oneScriptRunbook = (path: (rb: string, d: string) => string, at = "scripts/run.sh") => {
    const d = nodeFs.mkdtempSync(nodePath.join(folder, "place-"))
    const rb = nodePath.join(d, "outer", "rb")
    writeFiles(rb, {
      "runbook.mdx": `<Command id="c" path="${path(rb, d)}" />`,
      "runbook_test.yml": ONE_TEST("c"),
      "scripts/run.sh": besideHelper(at),
      "scripts/helpers.sh": "helper() { :; }\n",
    })
    nodeFs.chmodSync(nodePath.join(rb, "scripts/run.sh"), 0o755)
    return { d, rb }
  }

  const expectRunFromItsPlace = (rb: string, opened = rb) => {
    const before = snapshot(rb)
    const { code, out, tmp } = runbooksTestIn(opened)
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
    expect(snapshot(rb)).toEqual(before)
    expect(nodeFs.readdirSync(tmp)).toEqual([])
  }

  it.each<[string, (rb: string) => string]>([
    [
      "climbs past the root and back in",
      (rb) => `${"../".repeat(30)}${rb.slice(1)}/scripts/run.sh`,
    ],
    ["climbs two folders up and back in", () => "../../outer/rb/scripts/run.sh"],
    ["climbs out of the folder and back in", () => "../rb/scripts/run.sh"],
    ["is absolute", (rb) => `${rb}/scripts/run.sh`],
    ["has a `..` that stays inside", () => "./scripts/../scripts/run.sh"],
    ["is plain", () => "scripts/run.sh"],
  ])("runs a script file from its place in the copy when its `path` %s", (_what, path) => {
    expectRunFromItsPlace(oneScriptRunbook(path).rb)
  })

  it.each<[string, boolean, (rb: string, d: string) => string]>([
    [
      "through a link, with an absolute `path` to its real place",
      true,
      (rb) => `${rb}/scripts/run.sh`,
    ],
    [
      "by its real place, with an absolute `path` through a link",
      false,
      (_rb, d) => `${d}/link/scripts/run.sh`,
    ],
  ])("refuses a runbook opened %s", (_what, throughLink, path) => {
    const { d, rb } = oneScriptRunbook(path)
    const link = nodePath.join(d, "link")
    nodeFs.symlinkSync(rb, link)
    const before = snapshot(rb)
    const { code, out, tmp } = runbooksTestIn(throughLink ? link : rb)
    expect(out).toContain("is outside the runbook's folder")
    expect(code).not.toBe(0)
    expect(snapshot(rb)).toEqual(before)
    expect(nodeFs.readdirSync(tmp)).toEqual([])
  })

  it.each([
    ["a linked folder", "linked", "scripts", "linked/run.sh"],
    ["a linked script file", "scripts/alias.sh", "run.sh", "scripts/alias.sh"],
  ])("runs a script file through %s inside the folder", (_what, link, target, path) => {
    const { rb } = oneScriptRunbook(() => path, path)
    // The copy leaves out links: the script gets no mode from it, and a linked folder no helper.
    const kept = besideHelper(path)
      .split("\n")
      .filter((line) => line !== '[ -x "$0" ]' && (link !== "linked" || !line.includes("helper")))
    nodeFs.writeFileSync(nodePath.join(rb, "scripts/run.sh"), kept.join("\n"))
    nodeFs.symlinkSync(target, nodePath.join(rb, link))
    expectRunFromItsPlace(rb)
  })

  const UNSET = '[ -z "${RUNBOOK_SOURCE_FILES+set}" ]'

  it.each([
    [
      "over 2,000 files and folders",
      (runbook: string) =>
        writeFiles(
          runbook,
          Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`many/f${i}`, ""])),
        ),
    ],
    [
      "over 8 MiB",
      (runbook: string) => {
        for (let i = 0; i < 9; i++)
          writeFiles(runbook, { [`data/d${i}.bin`]: "x".repeat(1024 * 1024) })
      },
    ],
    [
      "over 16 folders deep",
      (runbook: string) =>
        writeFiles(runbook, {
          [`${Array.from({ length: 17 }, (_, i) => `d${i}`).join("/")}/f`]: "",
        }),
    ],
  ])(
    "gives no copy of a folder %s, warns, and runs a script file where it is",
    (name, fill) => {
      const runbook = nodePath.join(folder, `over-${name.replaceAll(/\W+/g, "-")}`)
      writeFiles(runbook, {
        "runbook.mdx": '<Command id="flat" path="scripts/flat.sh" />',
        "runbook_test.yml": ONE_TEST("flat"),
        "scripts/flat.sh": `#!/usr/bin/env bash\n${UNSET}\n`,
      })
      fill(runbook)
      const { code, out } = runbooksTestIn(runbook)
      expect(out).toContain("runbook.mdx:1:1: warning notCopied:")
      expect(out).toContain("Results: 1 passed, 0 failed")
      expect(code).toBe(0)
    },
    60_000,
  )

  it.skipIf(os.userInfo().uid === 0)(
    "leaves nothing of a run's copy that the script made read-only, and nothing outside it changed",
    () => {
      const outside = nodeFs.mkdtempSync(nodePath.join(folder, "outside-"))
      nodeFs.writeFileSync(nodePath.join(outside, "kept"), "kept", { mode: 0o444 })
      nodeFs.chmodSync(outside, 0o555)
      const { code, out, tmp } = runbooksTest("locked", {
        "runbook.mdx": `<Command id="lock" path="lock.sh" env={{ OUTSIDE: ${JSON.stringify(outside)} }} />`,
        "runbook_test.yml": ONE_TEST("lock"),
        "lib/helper.sh": "echo helper\n",
        "deep/er/helper.sh": "echo helper\n",
        ".env": "SECRET=1\n",
        "lock.sh": [
          'ln -s "$OUTSIDE" "$RUNBOOK_SOURCE_FILES/out"',
          'chmod -R a-w "$RUNBOOK_SOURCE_FILES"',
          'chmod 000 "$RUNBOOK_SOURCE_FILES/deep"',
        ].join("\n"),
      })
      expect(out).toContain("Results: 1 passed, 0 failed")
      expect(code).toBe(0)
      expect(nodeFs.readdirSync(tmp)).toEqual([])
      expect(
        [outside, nodePath.join(outside, "kept")].map((at) => nodeFs.statSync(at).mode & 0o777),
      ).toEqual([0o555, 0o444])
      expect(nodeFs.readdirSync(outside)).toEqual(["kept"])
    },
  )

  it.skipIf(os.userInfo().uid === 0)(
    "leaves nothing of a test case's working folder, or of a run's own files, when a script makes a folder there read-only",
    () => {
      const { code, out, tmp } = runbooksTest("read-only-folders", {
        "runbook.mdx": '<Command id="module" path="module.sh" />',
        "runbook_test.yml": ONE_TEST("module"),
        "module.sh": [
          'for at in . "$GENERATED_FILES" "$RUNBOOK_PLAN_DIR"; do',
          '  mkdir -p "$at/cache/module"; touch "$at/cache/module/file"; chmod -R a-w "$at/cache"',
          "done",
        ].join("\n"),
      })
      expect(out).toContain("Results: 1 passed, 0 failed")
      expect(code).toBe(0)
      expect(nodeFs.readdirSync(tmp)).toEqual([])
    },
  )

  it.skipIf(!ignoresCase())(
    "runs a read-only script file whose `path` differs in case from its name on disk",
    () => {
      const runbook = nodePath.join(folder, "other-case")
      writeFiles(runbook, {
        "runbook.mdx": '<Command id="cased" path="scripts/Run.sh" />',
        "runbook_test.yml": ONE_TEST("cased"),
        "scripts/run.sh": "exit 0\n",
      })
      nodeFs.chmodSync(nodePath.join(runbook, "scripts/run.sh"), 0o444)
      const { code, out } = runbooksTestIn(runbook)
      expect(out).toContain("Results: 1 passed, 0 failed")
      expect(code).toBe(0)
    },
  )

  it("gives no copy of a runbook in the home folder, and warns", () => {
    const runbook = nodeFs.mkdtempSync(nodePath.join(folder, "home-runbook-"))
    writeFiles(runbook, {
      "runbook.mdx": `<Command id="flat" command='${UNSET}' />`,
      "runbook_test.yml": ONE_TEST("flat"),
    })
    const { code, out } = runbooksTestIn(runbook, [], runbook)
    expect(out).toContain("runbook.mdx:1:1: warning notCopied:")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })

  it("gives no copy of a runbook that is USERPROFILE's folder while HOME names another, and warns", () => {
    const runbook = nodeFs.mkdtempSync(nodePath.join(folder, "profile-runbook-"))
    writeFiles(runbook, {
      "runbook.mdx": `<Command id="flat" command='${UNSET}' />`,
      "runbook_test.yml": ONE_TEST("flat"),
    })
    const { code, out } = runbooksTestIn(runbook, [], undefined, runbook)
    expect(out).toContain("runbook.mdx:1:1: warning notCopied:")
    expect(out).toContain("your home folder")
    expect(out).toContain("Results: 1 passed, 0 failed")
    expect(code).toBe(0)
  })
})

function shellQuoted(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`
}
