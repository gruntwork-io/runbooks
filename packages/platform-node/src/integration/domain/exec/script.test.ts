import { PermissionBits } from "@runbooks/blocks-core/contract"
import { describe, it, expect } from "bun:test"
import { Effect, Layer, Option, Redacted, Stream } from "effect"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as nodePath from "node:path"
import * as os from "node:os"
import type { RunbookPath, RunEnv, TaskInput } from "@runbooks/blocks-core/contract"
import {
  detectInterpreter,
  isBashInterpreter,
  LOGGING_FUNCTIONS,
  resolveScriptRunner,
} from "@runbooks/core/domain/exec/script"
import { runScript } from "@runbooks/core/domain/exec/scriptTask"
import { LOG_CHANNELS, logChannelFiles } from "@runbooks/core/domain/exec/logChannels"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

describe("detectInterpreter", () => {
  it("returns provided language when specified", () => {
    expect(detectInterpreter("#!/bin/bash\necho hi", "python3")).toEqual(["python3", []])
  })

  it("detects #!/usr/bin/env interpreter", () => {
    expect(detectInterpreter("#!/usr/bin/env python3\nprint('hi')", "")).toEqual(["python3", []])
  })

  it("reads what follows env -S as the interpreter and its args", () => {
    expect(detectInterpreter("#!/usr/bin/env -S node --experimental\nconsole.log(1)", "")).toEqual([
      "node",
      ["--experimental"],
    ])
    expect(detectInterpreter("#!/usr/bin/env -S bash -e\necho hi", "")).toEqual(["bash", ["-e"]])
    expect(detectInterpreter("#!/usr/bin/env -S python3\nprint(1)", "")).toEqual(["python3", []])
    expect(detectInterpreter("#!/usr/bin/env --split-string=python3 -u\nprint(1)", "")).toEqual([
      "python3",
      ["-u"],
    ])
  })

  it.each([
    ["-i", "#!/usr/bin/env -i python3 -u"],
    ["--ignore-environment", "#!/usr/bin/env --ignore-environment python3 -u"],
    ["-0 and -v", "#!/usr/bin/env -0 -v python3 -u"],
    ["-u and its name", "#!/usr/bin/env -u AWS_PROFILE python3 -u"],
    ["--unset and its name", "#!/usr/bin/env --unset AWS_PROFILE python3 -u"],
    ["--unset=", "#!/usr/bin/env --unset=AWS_PROFILE python3 -u"],
    ["-C and its folder", "#!/usr/bin/env -C /tmp python3 -u"],
    ["-P and its path", "#!/usr/bin/env -P /opt/bin python3 -u"],
    ["-a and its name", "#!/usr/bin/env -a py python3 -u"],
    ["--argv0 and its name", "#!/usr/bin/env --argv0 py python3 -u"],
    ["--argv0=", "#!/usr/bin/env --argv0=py python3 -u"],
    ["--chdir and its folder", "#!/usr/bin/env --chdir /tmp python3 -u"],
    ["--chdir=", "#!/usr/bin/env --chdir=/tmp python3 -u"],
    ["NAME=value settings", "#!/usr/bin/env PYTHONUNBUFFERED=1 LANG=C python3 -u"],
    ["-i, -u and a setting together", "#!/usr/bin/env -i -u HOME A=1 python3 -u"],
  ])("skips env's %s and finds the interpreter after them", (_what, shebang) => {
    expect(detectInterpreter(`${shebang}\nprint(1)`, "")).toEqual(["python3", ["-u"]])
  })

  it("takes an env the shebang names with no folder, or another folder, as env", () => {
    expect(detectInterpreter("#!env bash -e\necho hi", "")).toEqual(["bash", ["-e"]])
    expect(detectInterpreter("#!/bin/env -S bash -e\necho hi", "")).toEqual(["bash", ["-e"]])
    expect(detectInterpreter("#!/usr/bin/env\tpython3\nprint(1)", "")).toEqual(["python3", []])
    expect(detectInterpreter("#!/usr/bin/env  python3  -u\nprint(1)", "")).toEqual([
      "python3",
      ["-u"],
    ])
  })

  it("falls back to bash for an env that names no interpreter", () => {
    for (const shebang of [
      "#!/usr/bin/env",
      "#!/usr/bin/env ",
      "#!/usr/bin/env -S",
      "#!/usr/bin/env -i",
    ])
      expect(detectInterpreter(`${shebang}\necho hi`, ""), shebang).toEqual(["bash", []])
  })

  it("takes an interpreter env names by its path by its file name, as an absolute shebang's is", () => {
    expect(detectInterpreter("#!/usr/bin/env /usr/local/bin/bash\necho hi", "")).toEqual([
      "bash",
      [],
    ])
    expect(detectInterpreter("#!/usr/bin/env -S /opt/homebrew/bin/bash -e\necho hi", "")).toEqual([
      "bash",
      ["-e"],
    ])
    expect(
      detectInterpreter("#!/usr/bin/env --split-string=/usr/local/bin/bash -e\necho hi", ""),
    ).toEqual(["bash", ["-e"]])
    expect(detectInterpreter("#!/usr/bin/env -P /opt/bin /opt/bin/python3\nprint(1)", "")).toEqual([
      "python3",
      [],
    ])
  })

  it("keeps a program whose name only ends in env as the interpreter", () => {
    expect(detectInterpreter("#!/usr/local/bin/myenv python3\nprint(1)", "")).toEqual([
      "myenv",
      ["python3"],
    ])
  })

  it("detects #!/bin/bash", () => {
    expect(detectInterpreter("#!/bin/bash\necho hi", "")).toEqual(["bash", []])
  })

  it("looks an absolute shebang's interpreter up on PATH by its file name, wherever the shebang says it is", () => {
    expect(detectInterpreter("#!/usr/bin/python3\nprint(1)", "")).toEqual(["python3", []])
    expect(detectInterpreter("#!/opt/tools/bin/python3 -u\nprint(1)", "")).toEqual([
      "python3",
      ["-u"],
    ])
  })

  it("detects shebang with args", () => {
    expect(detectInterpreter("#!/bin/bash -e\necho hi", "")).toEqual(["bash", ["-e"]])
  })

  it("defaults to bash when no shebang", () => {
    expect(detectInterpreter("echo hello", "")).toEqual(["bash", []])
  })

  it("defaults to bash for empty script", () => {
    expect(detectInterpreter("", "")).toEqual(["bash", []])
  })
})

describe("isBashInterpreter", () => {
  it.each(["bash", "sh", "/bin/bash", "/bin/sh", "/usr/bin/bash", "/usr/bin/sh"])(
    "returns true for %s",
    (interp) => {
      expect(isBashInterpreter(interp)).toBe(true)
    },
  )

  it.each(["python3", "node", "ruby", "zsh", "/usr/bin/python3", ""])(
    "returns false for %s",
    (interp) => {
      expect(isBashInterpreter(interp)).toBe(false)
    },
  )
})

describe("resolveScriptRunner", () => {
  it("runs a #!/bin/sh script under bash with sh's echo behavior", () => {
    expect(resolveScriptRunner("#!/bin/sh\necho hi", "")).toEqual({
      interpreter: "bash",
      args: ["-O", "xpg_echo"],
      wrap: true,
    })
  })

  it("runs a #!/usr/bin/env sh script under bash", () => {
    expect(resolveScriptRunner("#!/usr/bin/env sh\necho hi", "")).toEqual({
      interpreter: "bash",
      args: ["-O", "xpg_echo"],
      wrap: true,
    })
  })

  it("wraps an env -S bash or sh script, with the args env -S passes", () => {
    expect(resolveScriptRunner("#!/usr/bin/env -S bash -e\necho hi", "")).toEqual({
      interpreter: "bash",
      args: ["-e"],
      wrap: true,
    })
    expect(resolveScriptRunner("#!/usr/bin/env -S sh -e\necho hi", "")).toEqual({
      interpreter: "bash",
      args: ["-O", "xpg_echo", "-e"],
      wrap: true,
    })
    expect(resolveScriptRunner("#!/usr/bin/env -i bash\necho hi", "")).toEqual({
      interpreter: "bash",
      args: [],
      wrap: true,
    })
  })

  it("treats an explicit sh language like a #!/bin/sh shebang", () => {
    for (const lang of ["sh", "/bin/sh", "/usr/bin/sh"]) {
      expect(resolveScriptRunner("echo hi", lang)).toEqual({
        interpreter: "bash",
        args: ["-O", "xpg_echo"],
        wrap: true,
      })
    }
  })

  it("keeps shebang args when switching sh to bash", () => {
    expect(resolveScriptRunner("#!/bin/sh -e\necho hi", "")).toEqual({
      interpreter: "bash",
      args: ["-O", "xpg_echo", "-e"],
      wrap: true,
    })
  })

  it("wraps bash scripts and scripts without a shebang", () => {
    expect(resolveScriptRunner("#!/bin/bash\necho hi", "")).toEqual({
      interpreter: "bash",
      args: [],
      wrap: true,
    })
    expect(resolveScriptRunner("echo hi", "")).toEqual({
      interpreter: "bash",
      args: [],
      wrap: true,
    })
  })

  it("leaves other interpreters unwrapped", () => {
    expect(resolveScriptRunner("#!/usr/bin/env python3\nprint(1)", "")).toEqual({
      interpreter: "python3",
      args: [],
      wrap: false,
    })
    expect(resolveScriptRunner("#!/usr/bin/env -S python3 -u\nprint(1)", "")).toEqual({
      interpreter: "python3",
      args: ["-u"],
      wrap: false,
    })
  })
})

const bashAvailable = process.platform !== "win32" && nodeFs.existsSync("/bin/bash")

const skipIfNoBash = bashAvailable ? describe : describe.skip

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined) env[name] = value
  delete env.BASH_ENV
  delete env.DEBUG
  delete env._RUNBOOKS_LOGGING_LOADED
  for (const { envVar } of LOG_CHANNELS) delete env[envVar]
  return env
}

const LOG_TIMESTAMP = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\] /
const logLines = (text: string) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      expect(line).toMatch(LOG_TIMESTAMP)
      return line.replace(LOG_TIMESTAMP, "")
    })

skipIfNoBash("a script runScript runs, on real bash", () => {
  interface Ran {
    readonly stdout: string
    readonly stderr: string
    readonly exitCode: number
  }

  function inputOf(env: Record<string, string>, cwd: string): TaskInput {
    const runEnv: RunEnv = Object.fromEntries(
      Object.entries({ ...cleanEnv(), ...env }).map(([name, value]) => [
        name,
        Redacted.make(value),
      ]),
    )
    return {
      values: new Map(),
      outputs: new Map(),
      files: new Map(),
      fileBytes: new Map(),
      env: runEnv,
      cwd,
      roots: { runbook: cwd, working: cwd, generated: cwd },
      paths: {},
      envSources: new Map(),
      answer: Option.none(),
      sensitive: { values: new Set(), outputs: new Map() },
    }
  }

  /** With `file`, the script is that block's `path`, which has no place in the run's copy of the runbook's folder. */
  function runLive(
    script: string,
    env: Record<string, string> = {},
    file?: { readonly path: string; readonly runbookFolder: string },
  ): Promise<Ran> {
    const path = file?.path as RunbookPath
    const cwd = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "script-live-test-"))
    const lines = { stdout: [] as string[], stderr: [] as string[] }
    return Effect.runPromise(
      Stream.runForEach(
        runScript(
          file === undefined ? { command: script } : { path },
          file === undefined
            ? inputOf(env, cwd)
            : {
                ...inputOf(env, cwd),
                files: new Map([[path, script]]),
                runbookFolder: {
                  path: file.runbookFolder,
                  files: Option.some(
                    new Map([
                      ["helper.sh", { bytes: new Uint8Array(), mode: PermissionBits.make(0o755) }],
                    ]),
                  ),
                  placeOf: () => undefined,
                },
              },
        ),
        (event) =>
          Effect.sync(() => {
            if (event._tag === "Log") lines[event.stream].push(event.line)
          }),
      ).pipe(
        Effect.as(0),
        Effect.catchTag("TaskFailed", (failed) => Effect.succeed(failed.exitCode ?? -1)),
        Effect.map((exitCode) => ({
          stdout: lines.stdout.map((line) => `${line}\n`).join(""),
          stderr: lines.stderr.map((line) => `${line}\n`).join(""),
          exitCode,
        })),
        Effect.provide(Layer.merge(ChildProcessSpawnerLive, NodeFileSystemLive)),
        Effect.ensuring(Effect.sync(() => nodeFs.rmSync(cwd, { recursive: true, force: true }))),
      ),
    )
  }

  it.each<[string, (outside: string) => string]>([
    ["a relative climb", (outside) => `${"../".repeat(30)}${outside.slice(1)}`],
    ["an absolute path", (outside) => outside],
  ])("starts its helper, writes nothing outside its folder: `path` is %s", async (_what, path) => {
    const root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "script-out-")))
    const runbookFolder = nodePath.join(root, "runbook")
    const outside = nodePath.join(root, "outside.sh")
    nodeFs.mkdirSync(runbookFolder)
    nodeFs.writeFileSync(outside, "kept\n")
    nodeFs.chmodSync(outside, 0o754)
    try {
      const result = await runLive(
        'echo "$0"; echo "$RUNBOOK_SOURCE_FILES"; "$RUNBOOK_SOURCE_FILES/helper.sh"',
        {},
        { path: path(outside), runbookFolder },
      )
      const [ran, source] = result.stdout.split("\n") as [string, string]
      const temp = nodePath.dirname(source)
      expect(result.exitCode).toBe(0)
      expect([ran, nodePath.basename(source)]).toEqual([`${temp}/script`, "source"])
      expect(nodeFs.readFileSync(outside, "utf8")).toBe("kept\n")
      expect(nodeFs.statSync(outside).mode & 0o777).toBe(0o754)
      expect(nodeFs.existsSync(temp)).toBe(false)
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(["bash", "pwsh"])(
    "names the folder %s was to run in once it is moved away",
    async (program) => {
      const root = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "script-gone-"))
      const folder = nodePath.join(root, "work")
      nodeFs.mkdirSync(folder)
      nodeFs.renameSync(folder, nodePath.join(root, "moved"))
      try {
        const failed = await Effect.runPromise(
          Stream.runDrain(
            runScript({ command: `#!/usr/bin/env ${program}\necho ran\n` }, inputOf({}, folder)),
          ).pipe(
            Effect.flip,
            Effect.provide(Layer.merge(ChildProcessSpawnerLive, NodeFileSystemLive)),
          ),
        )
        expect(failed.message).toBe(
          `Runbooks could not start ${program}: the folder it runs in is gone: ${folder}.`,
        )
        expect(failed.neverStarted).toEqual({ why: "folderMissing", program, folder })
      } finally {
        nodeFs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it("runs a #!/bin/sh script's EXIT trap and its subshell's, as sh does", async () => {
    const result = await runLive(
      "#!/bin/sh\ntrap 'echo USER_CLEANUP' EXIT\n( trap 'echo SUB_CLEANUP' EXIT; echo in-sub )\necho after-sub\n",
    )
    expect(result).toEqual({
      stdout: "in-sub\nSUB_CLEANUP\nafter-sub\nUSER_CLEANUP\n",
      stderr: "",
      exitCode: 0,
    })
  })

  it("a #!/bin/sh script's echo expands backslash escapes, as under dash and macOS sh", async () => {
    expect((await runLive('#!/bin/sh\necho "a\\nb"\n')).stdout).toBe("a\nb\n")
  })

  it("a #!/bin/bash script's echo keeps bash's default and prints escapes literally", async () => {
    expect((await runLive('#!/bin/bash\necho "a\\nb"\n')).stdout).toBe("a\\nb\n")
  })

  it("keeps the script's exit code through its own EXIT trap", async () => {
    expect(await runLive("trap 'echo CLEANUP' EXIT\nexit 42")).toEqual({
      stdout: "CLEANUP\n",
      stderr: "",
      exitCode: 42,
    })
  })

  it("keeps the script's own line numbers, though the helpers are sourced first", async () => {
    expect((await runLive('echo "line $LINENO"\necho "line $LINENO"')).stdout).toBe(
      "line 1\nline 2\n",
    )
  })

  it("runs an env -S bash -e script under bash with -e and the helpers", async () => {
    const result = await runLive(
      '#!/usr/bin/env -S bash -e\nlog_info "started"\necho before\nfalse\necho after\n',
    )
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("before\n")
    expect(logLines(result.stderr)).toEqual(["[INFO]  started"])
  })

  it("runs a script whose env names bash by a path under bash with the helpers, wherever that path is", async () => {
    expect(resolveScriptRunner("#!/usr/bin/env /usr/local/bin/bash\necho hi", "")).toEqual({
      interpreter: "bash",
      args: [],
      wrap: true,
    })
    const result = await runLive(
      '#!/usr/bin/env /no/such/folder/bash\nlog_info "started"\necho ran\n',
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("ran\n")
    expect(logLines(result.stderr)).toEqual(["[INFO]  started"])
  })

  it("runs an env -S python3 -u script with python3 and its -u", async () => {
    const python = spawnSync("python3", ["-c", "print(1)"], { encoding: "utf8" })
    if (python.status !== 0) return
    const result = await runLive(
      "#!/usr/bin/env -S python3 -u\nimport sys\nprint(type(sys.stdout.buffer).__name__)\n",
    )
    expect(result).toEqual({ stdout: "FileIO\n", stderr: "", exitCode: 0 })
  })

  it("shows each log_* line once, in the order written, and none on stdout", async () => {
    const result = await runLive(
      `set -euo pipefail
       log_info "step 1: starting"
       log_error "step 1 failed"
       log_debug "retry count 1"
       log_info "step 2: retrying"
       log_warn "step 2 slow"
       log_info two  words`,
      { DEBUG: "true" },
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
    expect(logLines(result.stderr)).toEqual([
      "[INFO]  step 1: starting",
      "[ERROR] step 1 failed",
      "[DEBUG] retry count 1",
      "[INFO]  step 2: retrying",
      "[WARN]  step 2 slow",
      "[INFO]  two words",
    ])
  })

  it("shows a line written straight to a level's log file with that level", async () => {
    const result = await runLive('echo "no helper" >>"$RUNBOOK_WARN_LOG"')
    expect(logLines(result.stderr)).toEqual(["[WARN]  no helper"])
  })

  it("log_debug is silent when DEBUG is unset", async () => {
    expect(await runLive(`log_debug "should not appear"`)).toEqual({
      stdout: "",
      stderr: "",
      exitCode: 0,
    })
  })

  it("log_* calls inside a function don't leak into its $(...) capture", async () => {
    const result = await runLive(
      `set -euo pipefail
       get_json() {
         log_info "info-msg"
         log_warn "warn-msg"
         log_error "err-msg"
         log_debug "debug-msg"
         echo '{"ok":true}'
       }
       json=$(get_json)
       echo "json=[$json]"`,
      { DEBUG: "true" },
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('json=[{"ok":true}]\n')
    expect(logLines(result.stderr)).toEqual([
      "[INFO]  info-msg",
      "[WARN]  warn-msg",
      "[ERROR] err-msg",
      "[DEBUG] debug-msg",
    ])
  })

  it("leaves the script's stdout and stderr apart", async () => {
    expect(await runLive(`echo out\necho err >&2`)).toEqual({
      stdout: "out\n",
      stderr: "err\n",
      exitCode: 0,
    })
  })
})

skipIfNoBash("the log helpers runScript sources, on real bash", () => {
  function makeTmp() {
    return nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "script-helpers-test-"))
  }

  function makeLogFiles(dir: string) {
    const logDir = nodePath.join(dir, "log files")
    nodeFs.mkdirSync(logDir)
    const files = logChannelFiles(logDir, LOG_CHANNELS)
    for (const { path } of files) nodeFs.writeFileSync(path, "")
    const contents = (level: boolean) =>
      files
        .filter((f) => (f.level !== null) === level)
        .map((f) => nodeFs.readFileSync(f.path, "utf8"))
        .join("")
    return {
      env: Object.fromEntries(files.map((f) => [f.envVar, f.path])),
      read: () => ({ log: contents(false), levelLogs: contents(true) }),
    }
  }

  function runSourcing(
    helpers: string,
    calls: string,
    extraEnv: Record<string, string> = {},
    { logFiles = true }: { logFiles?: boolean } = {},
  ) {
    const tmp = makeTmp()
    try {
      const logs = logFiles ? makeLogFiles(tmp) : null
      const res = spawnSync("/bin/bash", ["-c", `. "$1"\n${calls}`, "_", helpers], {
        encoding: "utf8",
        env: { ...cleanEnv(), ...logs?.env, ...extraEnv },
      })
      return {
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
        exitCode: res.status ?? -1,
        ...(logs?.read() ?? { log: "", levelLogs: "" }),
      }
    } finally {
      nodeFs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  function withInjected<A>(body: (helpers: string) => A): A {
    const tmp = makeTmp()
    try {
      const helpers = nodePath.join(tmp, "helpers.sh")
      nodeFs.writeFileSync(helpers, LOGGING_FUNCTIONS)
      return body(helpers)
    } finally {
      nodeFs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  const runInjected = (
    calls: string,
    extraEnv: Record<string, string> = {},
    options: { logFiles?: boolean } = {},
  ) => withInjected((helpers) => runSourcing(helpers, calls, extraEnv, options))

  it("log_info/warn/error append timestamped lines to RUNBOOK_LOG, never stdout or stderr", () => {
    const result = runInjected(
      `set -euo pipefail
       log_info "info-msg"
       log_warn "warn-msg"
       log_error "err-msg"
       log_info two  words`,
    )
    expect(result.exitCode).toBe(0)
    expect(logLines(result.log)).toEqual([
      "[INFO]  info-msg",
      "[WARN]  warn-msg",
      "[ERROR] err-msg",
      "[INFO]  two words",
    ])
    expect(result.levelLogs).toBe("")
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("")
  })

  it("log_debug logs when DEBUG=true", () => {
    const result = runInjected(`log_debug "debug-msg"`, { DEBUG: "true" })
    expect(logLines(result.log)).toEqual(["[DEBUG] debug-msg"])
  })

  it("the helpers write to stderr when RUNBOOK_LOG is unset", () => {
    const result = runInjected(
      `log_info "info-msg"
       echo out
       log_error "err-msg"`,
      {},
      { logFiles: false },
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("out\n")
    expect(logLines(result.stderr)).toEqual(["[INFO]  info-msg", "[ERROR] err-msg"])
  })

  it("the helpers write to stderr when RUNBOOK_LOG can't be written, even under set -e", () => {
    const result = runInjected(
      `set -euo pipefail
       log_info "info-msg"
       log_error "err-msg"
       echo "still running"`,
      { RUNBOOK_LOG: "/nonexistent-runbooks-log-dir/runbook.log" },
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("still running\n")
    expect(logLines(result.stderr)).toEqual(["[INFO]  info-msg", "[ERROR] err-msg"])
  })

  it("scripts/logging.sh writes the same lines as the injected helpers", () => {
    const calls = `set -euo pipefail
       log_info "info 100%s"
       log_warn two words
       log_error "err-msg"
       log_debug "debug-msg"`
    const expected = [
      "[INFO]  info 100%s",
      "[WARN]  two words",
      "[ERROR] err-msg",
      "[DEBUG] debug-msg",
    ]
    const unwritable = { RUNBOOK_LOG: "/nonexistent-runbooks-log-dir/runbook.log" }
    const loggingSh = nodePath.resolve(import.meta.dirname, "../../../../../../scripts/logging.sh")
    const local = runSourcing(loggingSh, calls, { DEBUG: "true" })
    const injected = runInjected(calls, { DEBUG: "true" })
    expect(local.exitCode).toBe(0)
    expect(local.stdout).toBe("")
    expect(local.stderr).toBe("")
    expect(logLines(local.log)).toEqual(expected)
    expect(local.levelLogs).toBe("")
    expect(logLines(injected.log)).toEqual(expected)

    for (const env of [{}, unwritable]) {
      const outside = runSourcing(loggingSh, calls, { DEBUG: "true", ...env }, { logFiles: false })
      const injectedOutside = runInjected(calls, { DEBUG: "true", ...env }, { logFiles: false })
      expect(outside.exitCode).toBe(0)
      expect(outside.stdout).toBe("")
      expect(logLines(outside.stderr)).toEqual(expected)
      expect(injectedOutside.exitCode).toBe(0)
      expect(logLines(injectedOutside.stderr)).toEqual(expected)
    }
  })
})
