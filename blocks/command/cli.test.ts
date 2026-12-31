import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { inTheRun, testReport } from "@runbooks/core/test-utils/runbooksReport"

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

const runbooks = (
  paths: ReadonlyArray<string>,
  {
    flags = [] as ReadonlyArray<string>,
    home = nodeFs.mkdtempSync(nodePath.join(folder, "home-")),
    userProfile = "",
  } = {},
) => {
  const tmp = nodeFs.mkdtempSync(nodePath.join(folder, "tmp-"))
  const ran = spawnSync(
    "/bin/bash",
    [
      "-c",
      'exec env -i PATH="$PATH" HOME="$1" TMPDIR="$2" USERPROFILE="$3" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun "$4" test "${@:5}"',
      "-",
      home,
      tmp,
      userProfile,
      MAIN,
      ...flags,
      ...paths,
    ],
    // SIGTERM would not stop a command whose event loop is starved.
    { encoding: "utf8", timeout: 200_000, killSignal: "SIGKILL", cwd: folder },
  )
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, home, tmp }
}

/** One runbook in a command of its own. */
const runbooksTest = (
  name: string,
  files: Record<string, string>,
  flags: ReadonlyArray<string> = [],
) => {
  const runbook = nodePath.join(folder, name)
  writeFiles(runbook, files)
  const { status, stdout, stderr } = runbooks([runbook], { flags })
  return { code: status, out: stdout + stderr }
}

/** The folders under `folder` whose runbooks one command tests together. */
const together: Array<string> = []
let testing: ReturnType<typeof runbooks>
let said: ReturnType<typeof testReport>

/** Adds a folder to that command, and gives its runbook's path as the report shows it. */
const tested = (runbook: string) => {
  const under = nodePath.relative(folder, runbook)
  together.push(under)
  return `${under}/runbook.mdx`
}

const whileRunning: Array<{ readonly start: () => void; readonly end: () => void }> = []

beforeAll(() => {
  for (const { start } of whileRunning) start()
  try {
    testing = runbooks(together)
  } finally {
    for (const { end } of whileRunning) end()
  }
  said = testReport(testing)
}, 240_000)

describe("the one `runbooks test` most of these tests read", () => {
  it("exits 1, has a section for every runbook, and leaves HOME and TMPDIR empty", () => {
    expect(testing.status).toBe(1)
    expect(said.runbooks).toEqual(together.map((under) => `${under}/runbook.mdx`).sort())
    expect(nodeFs.readdirSync(testing.home)).toEqual([])
    expect(nodeFs.readdirSync(testing.tmp)).toEqual([])
  })
})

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
  inTheRun("runs each with bash, as written: outputs, envFrom, env and exit codes", () => {
    const runbook = nodePath.join(folder, "commands")
    writeFiles(runbook, {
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
    const at = tested(runbook)
    return () => {
      expect(said.of(at).cases).toEqual(["✓ commands"])
    }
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

  inTheRun("fails a step whose script does not end as expected", () => {
    const runbook = nodePath.join(folder, "failing")
    writeFiles(runbook, {
      "runbook.mdx": '<Command id="c" command="exit 1" />',
      "runbook_test.yml":
        "version: 1\ntests:\n  - name: one\n    steps:\n      - block: c\n        expect: success\n",
    })
    const at = tested(runbook)
    return () => {
      const { out, cases } = said.of(at)
      expect(out).toContain("✗ c: fail (expected success")
      expect(cases).toEqual(["✗ one"])
    }
  })

  inTheRun(
    "fails a block whose environment no process can be started with, before it starts, naming its largest sources",
    () => {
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
      const runbook = nodePath.join(folder, "large-env")
      writeFiles(runbook, {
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
      const at = tested(runbook)
      return () => {
        const { out, cases } = said.of(at)
        expect(out).toContain("✗ use: fail, never started (expected success")
        expect(testing.stdout + testing.stderr).not.toContain("E2BIG")
        expect(out).toMatch(/environment is \d+ bytes/)
        expect(out).toContain("983040 bytes")
        expect(out).toMatch(/m\d \(840098 bytes\)/)
        expect(cases).toEqual(["✗ large"])
      }
    },
  )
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

  inTheRun(
    "copies the folder for each run, leaving out the folders it skips, each link, special file, file over 1 MiB and unreadable one, naming each it leaves out, and leaves the folder as it was",
    () => {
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
      const at = tested(runbook)
      let before: ReadonlyArray<string> = []
      let after: ReadonlyArray<string> = []
      const lock = (file: number, inside: number) => {
        nodeFs.chmodSync(nodePath.join(runbook, "locked.txt"), file)
        nodeFs.chmodSync(nodePath.join(runbook, "locked"), inside)
      }
      whileRunning.push({
        start: () => {
          lock(0o000, 0o000)
          before = snapshot(runbook)
        },
        end: () => {
          after = snapshot(runbook)
          lock(0o644, 0o755)
        },
      })
      return () => {
        const { out, cases } = said.of(at)
        expect(cases).toEqual(["✓ one"])
        expect(out).toContain("runbook.mdx:1:1: warning notCopied:")
        for (const name of ["link.sh", "outside", "pipe", "big.bin", "locked.txt", "locked"])
          expect(out).toContain(name)
        expect(testing.stdout + testing.stderr).not.toContain(OUTSIDE)
        expect(after).toEqual(before)
      }
    },
  )

  inTheRun(
    "runs a read-only script file, and one in a folder the copy skips, from their places in it",
    () => {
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
      const at = tested(runbook)
      return () => {
        expect(said.of(at).cases).toEqual(["✓ one"])
      }
    },
  )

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

  const runsFromItsPlace = (rb: string) => {
    const at = tested(rb)
    const before = snapshot(rb)
    return () => {
      expect(said.of(at).cases).toEqual(["✓ one"])
      expect(snapshot(rb)).toEqual(before)
    }
  }

  for (const [what, path] of [
    [
      "climbs past the root and back in",
      (rb) => `${"../".repeat(30)}${rb.slice(1)}/scripts/run.sh`,
    ],
    ["climbs two folders up and back in", () => "../../outer/rb/scripts/run.sh"],
    ["climbs out of the folder and back in", () => "../rb/scripts/run.sh"],
    ["is absolute", (rb) => `${rb}/scripts/run.sh`],
    ["has a `..` that stays inside", () => "./scripts/../scripts/run.sh"],
    ["is plain", () => "scripts/run.sh"],
  ] satisfies ReadonlyArray<[string, (rb: string) => string]>)
    inTheRun(`runs a script file from its place in the copy when its \`path\` ${what}`, () =>
      runsFromItsPlace(oneScriptRunbook(path).rb),
    )

  for (const [what, throughLink, path] of [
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
  ] satisfies ReadonlyArray<[string, boolean, (rb: string, d: string) => string]>)
    inTheRun(`refuses a runbook opened ${what}`, () => {
      const { d, rb } = oneScriptRunbook(path)
      const link = nodePath.join(d, "link")
      nodeFs.symlinkSync(rb, link)
      const at = tested(throughLink ? link : rb)
      const before = snapshot(rb)
      return () => {
        const { out, cases } = said.of(at)
        expect(out).toContain("is outside the runbook's folder")
        expect(cases).toEqual(["✗ one"])
        expect(snapshot(rb)).toEqual(before)
      }
    })

  for (const [what, link, target, path] of [
    ["a linked folder", "linked", "scripts", "linked/run.sh"],
    ["a linked script file", "scripts/alias.sh", "run.sh", "scripts/alias.sh"],
  ] satisfies ReadonlyArray<[string, string, string, string]>)
    inTheRun(`runs a script file through ${what} inside the folder`, () => {
      const { rb } = oneScriptRunbook(() => path, path)
      // The copy leaves out links: the script gets no mode from it, and a linked folder no helper.
      const kept = besideHelper(path)
        .split("\n")
        .filter((line) => line !== '[ -x "$0" ]' && (link !== "linked" || !line.includes("helper")))
      nodeFs.writeFileSync(nodePath.join(rb, "scripts/run.sh"), kept.join("\n"))
      nodeFs.symlinkSync(target, nodePath.join(rb, link))
      return runsFromItsPlace(rb)
    })

  const UNSET = '[ -z "${RUNBOOK_SOURCE_FILES+set}" ]'

  for (const [name, fill] of [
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
  ] satisfies ReadonlyArray<[string, (runbook: string) => void]>)
    inTheRun(`gives no copy of a folder ${name}, warns, and runs a script file where it is`, () => {
      const runbook = nodePath.join(folder, `over-${name.replaceAll(/\W+/g, "-")}`)
      writeFiles(runbook, {
        "runbook.mdx": '<Command id="flat" path="scripts/flat.sh" />',
        "runbook_test.yml": ONE_TEST("flat"),
        "scripts/flat.sh": `#!/usr/bin/env bash\n${UNSET}\n`,
      })
      fill(runbook)
      const at = tested(runbook)
      return () => {
        const { out, cases } = said.of(at)
        expect(out).toContain("runbook.mdx:1:1: warning notCopied:")
        expect(cases).toEqual(["✓ one"])
      }
    })

  inTheRun(
    "leaves nothing of a run's copy that the script made read-only, and nothing outside it changed",
    () => {
      const outside = nodeFs.mkdtempSync(nodePath.join(folder, "outside-"))
      nodeFs.writeFileSync(nodePath.join(outside, "kept"), "kept", { mode: 0o444 })
      nodeFs.chmodSync(outside, 0o555)
      const runbook = nodePath.join(folder, "locked")
      writeFiles(runbook, {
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
      const at = tested(runbook)
      return () => {
        expect(said.of(at).cases).toEqual(["✓ one"])
        expect(nodeFs.readdirSync(testing.tmp)).toEqual([])
        expect(
          [outside, nodePath.join(outside, "kept")].map(
            (each) => nodeFs.statSync(each).mode & 0o777,
          ),
        ).toEqual([0o555, 0o444])
        expect(nodeFs.readdirSync(outside)).toEqual(["kept"])
      }
    },
    { skip: os.userInfo().uid === 0 },
  )

  inTheRun(
    "leaves nothing of a test case's working folder, or of a run's own files, when a script makes a folder there read-only",
    () => {
      const runbook = nodePath.join(folder, "read-only-folders")
      writeFiles(runbook, {
        "runbook.mdx": '<Command id="module" path="module.sh" />',
        "runbook_test.yml": ONE_TEST("module"),
        "module.sh": [
          'for at in . "$GENERATED_FILES" "$RUNBOOK_PLAN_DIR"; do',
          '  mkdir -p "$at/cache/module"; touch "$at/cache/module/file"; chmod -R a-w "$at/cache"',
          "done",
        ].join("\n"),
      })
      const at = tested(runbook)
      return () => {
        expect(said.of(at).cases).toEqual(["✓ one"])
        expect(nodeFs.readdirSync(testing.tmp)).toEqual([])
      }
    },
    { skip: os.userInfo().uid === 0 },
  )

  inTheRun(
    "runs a read-only script file whose `path` differs in case from its name on disk",
    () => {
      const runbook = nodePath.join(folder, "other-case")
      writeFiles(runbook, {
        "runbook.mdx": '<Command id="cased" path="scripts/Run.sh" />',
        "runbook_test.yml": ONE_TEST("cased"),
        "scripts/run.sh": "exit 0\n",
      })
      nodeFs.chmodSync(nodePath.join(runbook, "scripts/run.sh"), 0o444)
      const at = tested(runbook)
      return () => {
        expect(said.of(at).cases).toEqual(["✓ one"])
      }
    },
    { skip: !ignoresCase() },
  )

  describe("in one command whose HOME is one runbook's folder and USERPROFILE another's", () => {
    const written = (name: string) => {
      const runbook = nodeFs.mkdtempSync(nodePath.join(folder, `${name}-runbook-`))
      writeFiles(runbook, {
        "runbook.mdx": `<Command id="flat" command='${UNSET}' />`,
        "runbook_test.yml": ONE_TEST("flat"),
      })
      return runbook
    }
    const home = written("home")
    const profile = written("profile")
    const shownAs = (runbook: string) => `${nodePath.relative(folder, runbook)}/runbook.mdx`
    let both: ReturnType<typeof runbooks>
    let bothSaid: ReturnType<typeof testReport>
    beforeAll(() => {
      both = runbooks([home, profile], { home, userProfile: profile })
      bothSaid = testReport(both)
    }, 60_000)

    it("exits 0, has a section for each, and leaves TMPDIR empty", () => {
      expect(both.status).toBe(0)
      expect(bothSaid.runbooks).toEqual([home, profile].map(shownAs).sort())
      expect(nodeFs.readdirSync(both.tmp)).toEqual([])
    })

    it("gives no copy of a runbook in the home folder, and warns", () => {
      const { out, cases } = bothSaid.of(shownAs(home))
      expect(out).toContain("runbook.mdx:1:1: warning notCopied:")
      expect(cases).toEqual(["✓ one"])
    })

    it("gives no copy of a runbook that is USERPROFILE's folder while HOME names another, and warns", () => {
      const { out, cases } = bothSaid.of(shownAs(profile))
      expect(out).toContain("runbook.mdx:1:1: warning notCopied:")
      expect(out).toContain("your home folder")
      expect(cases).toEqual(["✓ one"])
    })
  })
})

function shellQuoted(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`
}
