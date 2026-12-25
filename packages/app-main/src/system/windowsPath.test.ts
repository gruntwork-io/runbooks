import { afterEach, beforeEach, describe, expect, it, jest, setDefaultTimeout } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { untilInRealTime } from "../test-utils/untilInRealTime.ts"
import { editWindowsPath, PathNotEdited } from "./windowsPath.ts"

setDefaultTimeout(60_000)

const TIME_LIMIT_MS = 30_000

const SCRIPT = path.join(import.meta.dirname, "cli-launcher", "windows-path.ps1")

async function failureFrom(promise: Promise<void>) {
  try {
    await promise
  } catch (error) {
    if (error instanceof PathNotEdited) {
      return { reason: error.message, pathUnchanged: error.pathUnchanged }
    }
    throw error
  }
  throw new Error("It did not reject.")
}

const reasonFrom = async (promise: Promise<void>) => (await failureFrom(promise)).reason

const testKey = () => `Software\\Runbooks-test-${randomUUID()}`

describe("the PATH script", () => {
  it("holds no double quote, which Node and Bun may pass on differently", () => {
    expect(fs.readFileSync(SCRIPT, "utf8")).not.toContain('"')
  })

  it("has no carriage return but before a line feed", () => {
    expect(fs.readFileSync(SCRIPT, "utf8").replaceAll("\r\n", "\n")).not.toContain("\r")
  })

  it("says PowerShell could not start when there is none", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-no-powershell-"))
    try {
      expect(
        await failureFrom(editWindowsPath("add", root, { SystemRoot: root }, testKey())),
      ).toEqual({ reason: "PowerShell could not start", pathUnchanged: true })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform === "win32")("editWindowsPath with a stand-in PowerShell", () => {
  let tmp = ""
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-stand-in-powershell-"))
  })
  afterEach(() => {
    jest.useRealTimers()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const standIn = (body: string): NodeJS.ProcessEnv => {
    fs.writeFileSync(
      path.join(tmp, "C:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
      `#!/bin/sh\n${body}\n`,
      { mode: 0o755 },
    )
    return { SystemRoot: "C:\\Win", PATH: `${tmp}:/usr/bin:/bin`, KEPT: "kept", OUT: tmp }
  }

  it("runs the script with the action, the folder and the person's own key in its environment", async () => {
    const env = standIn(
      `printf '%s|' "$RUNBOOKS_PATH_ACTION" "$RUNBOOKS_PATH_FOLDER" "$RUNBOOKS_PATH_KEY" "$KEPT" > "$OUT/env"
printf '%s|' "$@" > "$OUT/args"`,
    )

    for (const action of ["add", "remove"] as const) {
      await editWindowsPath(action, "C:\\it's $HOME\\bin", env)
      expect(fs.readFileSync(path.join(tmp, "env"), "utf8")).toBe(
        `${action}|C:\\it's $HOME\\bin|Environment|kept|`,
      )
      expect(fs.readFileSync(path.join(tmp, "args"), "utf8")).toBe(
        `-NoProfile|-NonInteractive|-Command|${fs.readFileSync(SCRIPT, "utf8")}|`,
      )
    }
  })

  it("leaves it no open stdin to wait on", async () => {
    await editWindowsPath("add", "C:\\a", standIn("cat"))
  }, 5_000)

  it.each([
    [
      "what it wrote to stderr as the script failed",
      "echo ' Access to José is denied. ' >&2; exit 1",
      "Access to José is denied",
      true,
    ],
    [
      "a policy, on the script's exit code for it",
      "exit 3",
      "A policy on this computer limits PowerShell",
      true,
    ],
    ["its exit code when it wrote nothing", "exit 1", "PowerShell ended with exit code 1", false],
    ["what it wrote to stderr with another code", "echo Boom. >&2; exit 5", "Boom", false],
    [
      "that it was stopped, when a signal ended it",
      "echo Boom >&2; kill -KILL $$",
      "PowerShell was stopped before it finished",
      false,
    ],
    [
      "that it was stopped, when it wrote too much",
      "exec head -c 2000000 /dev/zero",
      "PowerShell was stopped before it finished",
      false,
    ],
  ])("gives %s as the reason", async (_, body, reason, pathUnchanged) => {
    expect(await failureFrom(editWindowsPath("add", "C:\\a", standIn(body)))).toEqual({
      reason,
      pathUnchanged,
    })
  })

  it.each([
    ["one that never ends", ""],
    ["one that ignores SIGTERM", "trap '' TERM"],
  ])(
    "stops %s at the time limit",
    async (_, first) => {
      const env = standIn(`${first}\necho $$ > "$OUT/pid"\nexec sleep 60`)
      const pidFile = path.join(tmp, "pid")
      jest.useFakeTimers()
      const failure = failureFrom(editWindowsPath("add", "C:\\a", env))
      await untilInRealTime(
        () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n"),
      )
      jest.advanceTimersByTime(TIME_LIMIT_MS)
      expect(await failure).toEqual({
        reason: "PowerShell didn't finish within 30 seconds, so Runbooks stopped it",
        pathUnchanged: false,
      })
      const pid = Number(fs.readFileSync(pidFile, "utf8"))
      expect(() => process.kill(pid, 0)).toThrow("ESRCH")
    },
    20_000,
  )

  it("says PowerShell could not start when it may not run", async () => {
    const env = standIn('touch "$OUT/ran"')
    fs.chmodSync(
      path.join(tmp, "C:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
      0o644,
    )

    expect(await failureFrom(editWindowsPath("add", "C:\\a", env))).toEqual({
      reason: "PowerShell could not start",
      pathUnchanged: true,
    })
  })

  it("says PowerShell could not start when execFile throws", async () => {
    const env = standIn('touch "$OUT/ran"')

    expect(await failureFrom(editWindowsPath("add", "C:\\a\0", env))).toEqual({
      reason: "PowerShell could not start",
      pathUnchanged: true,
    })
    expect(fs.existsSync(path.join(tmp, "ran"))).toBe(false)
  })
})

const encoded = (text: string) => Buffer.from(text, "utf16le").toString("base64")

const decoded = (name: string) =>
  `[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($env:${name}))`

function runPowershell(script: string, values: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...values }
  // PowerShell 7's module path can stop Windows PowerShell loading Add-Type.
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === "PSMODULEPATH") delete env[name]
  }
  const exe = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  return spawnSync(
    exe,
    ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'\n${script}`],
    { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] },
  )
}

function powershell(script: string, values: Record<string, string> = {}): string {
  const result = runPowershell(script, values)
  if (result.status !== 0) {
    throw new Error(
      `PowerShell ended with ${result.status}: ${result.error?.message ?? result.stderr}`,
    )
  }
  return result.stdout
}

type Kind = "String" | "ExpandString" | "DWord" | "Binary" | "MultiString"

const VALUES: Record<Kind, string> = {
  String: decoded("TEST_VALUE"),
  ExpandString: decoded("TEST_VALUE"),
  DWord: "[int]1",
  Binary: "[byte[]](1, 2, 3)",
  MultiString: "[string[]]('a', 'b')",
}

function createKey(key: string): void {
  powershell("$null = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:TEST_KEY)", {
    TEST_KEY: key,
  })
}

function writePath(key: string, kind: Kind, value = "", name = "Path"): void {
  powershell(
    `$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:TEST_KEY)
$key.SetValue($env:TEST_NAME, ${VALUES[kind]}, [Microsoft.Win32.RegistryValueKind]::${kind})`,
    { TEST_KEY: key, TEST_NAME: name, TEST_VALUE: encoded(value) },
  )
}

/** The raw value and its kind, or nothing when the key has no Path. */
function readPath(key: string): { kind: string; value: string } | undefined {
  const output = powershell(
    `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:TEST_KEY)
if ($key.GetValueNames() -contains 'Path') {
  $kind = $key.GetValueKind('Path').ToString()
  $value = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if (@('Binary', 'MultiString') -contains $kind) { $value = $value -join ',' }
  [Console]::Out.Write($kind + ' ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([string]$value)))
}`,
    { TEST_KEY: key },
  )
  if (output === "") return undefined
  const [kind = "", value = ""] = output.split(" ")
  return { kind, value: Buffer.from(value, "base64").toString("utf16le") }
}

function keyExists(key: string): string {
  return powershell(
    "[Console]::Out.Write($null -ne [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:TEST_KEY))",
    { TEST_KEY: key },
  )
}

const KEY_TIME_SOURCE = `
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class RunbooksKeyTime {
  [DllImport("advapi32.dll")]
  public static extern int RegQueryInfoKey(SafeRegistryHandle key, IntPtr className, IntPtr classLength,
    IntPtr reserved, IntPtr subKeys, IntPtr maxSubKeyLength, IntPtr maxClassLength, IntPtr values,
    IntPtr maxValueNameLength, IntPtr maxValueLength, IntPtr securityDescriptor, out long lastWriteTime);
}
`

function lastWriteTime(key: string): string {
  return powershell(
    `Add-Type -TypeDefinition $env:TEST_SOURCE
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:TEST_KEY)
$zero = [IntPtr]::Zero
$time = [long]0
$status = [RunbooksKeyTime]::RegQueryInfoKey($key.Handle, $zero, $zero, $zero, $zero, $zero, $zero, $zero, $zero, $zero, $zero, [ref]$time)
if ($status -ne 0) { throw ('RegQueryInfoKey gave ' + $status) }
[Console]::Out.Write($time)`,
    { TEST_KEY: key, TEST_SOURCE: KEY_TIME_SOURCE },
  )
}

describe.skipIf(process.platform !== "win32")("editWindowsPath on the registry", () => {
  const folder = "C:\\Runbooks-test\\Runbooks\\bin"
  const keys: string[] = []

  const newKey = () => {
    const key = testKey()
    keys.push(key)
    return key
  }

  const keyHolding = (kind: Kind, value: string) => {
    const key = newKey()
    writePath(key, kind, value)
    expect(readPath(key)).toEqual({ kind, value })
    return key
  }

  const edit = (action: "add" | "remove", key: string, of = folder) =>
    editWindowsPath(action, of, process.env, key)

  afterEach(() => {
    for (const key of keys.splice(0)) {
      powershell(
        "[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($env:TEST_KEY, $false)",
        { TEST_KEY: key },
      )
    }
  })

  it.each(["String", "ExpandString"] as const)(
    "keeps entries outside ASCII and a %s value's kind, adding and removing",
    async (kind) => {
      const before = "C:\\Users\\José\\bin;C:\\Users\\Łódź\\bin"
      const key = keyHolding(kind, before)

      await edit("add", key)
      expect(readPath(key)).toEqual({
        kind,
        value: "C:\\Users\\José\\bin;C:\\Users\\Łódź\\bin;C:\\Runbooks-test\\Runbooks\\bin",
      })

      await edit("remove", key)
      expect(readPath(key)).toEqual({ kind, value: before })
    },
  )

  it("leaves %USERPROFILE% unexpanded", async () => {
    const key = keyHolding("ExpandString", "%USERPROFILE%\\bin")

    await edit("add", key)
    expect(readPath(key)).toEqual({
      kind: "ExpandString",
      value: "%USERPROFILE%\\bin;C:\\Runbooks-test\\Runbooks\\bin",
    })

    await edit("remove", key)
    expect(readPath(key)).toEqual({ kind: "ExpandString", value: "%USERPROFILE%\\bin" })
  })

  it("keeps order, empty entries and quoted entries", async () => {
    const before = ';C:\\z;;"C:\\with space";C:\\a;'
    const key = keyHolding("ExpandString", before)

    await edit("add", key)
    expect(readPath(key)?.value).toBe(
      ';C:\\z;;"C:\\with space";C:\\a;C:\\Runbooks-test\\Runbooks\\bin',
    )

    await edit("remove", key)
    expect(readPath(key)?.value).toBe(';C:\\z;;"C:\\with space";C:\\a')
  })

  it("adds a folder whose own path is outside ASCII, and takes it out", async () => {
    const key = keyHolding("ExpandString", "C:\\a")

    await edit("add", key, "C:\\Users\\Łódź José\\bin")
    expect(readPath(key)?.value).toBe("C:\\a;C:\\Users\\Łódź José\\bin")

    await edit("remove", key, "C:\\Users\\Łódź José\\bin")
    expect(readPath(key)?.value).toBe("C:\\a")
  })

  it("keeps the entries of a value named PATH", async () => {
    const key = newKey()
    writePath(key, "String", "C:\\a;C:\\b", "PATH")
    expect(readPath(key)).toEqual({ kind: "String", value: "C:\\a;C:\\b" })

    await edit("add", key)
    expect(readPath(key)).toEqual({
      kind: "String",
      value: "C:\\a;C:\\b;C:\\Runbooks-test\\Runbooks\\bin",
    })
  })

  it("takes a folder's quote, dollar and brackets as they are, not as PowerShell's", async () => {
    const odd = "C:\\Users\\O'Neil $HOME [ab]\\bin"
    const key = keyHolding("ExpandString", "C:\\Users\\O'Neil $HOME a\\bin")

    await edit("add", key, odd)
    expect(readPath(key)?.value).toBe(
      "C:\\Users\\O'Neil $HOME a\\bin;C:\\Users\\O'Neil $HOME [ab]\\bin",
    )

    await edit("remove", key, odd)
    expect(readPath(key)?.value).toBe("C:\\Users\\O'Neil $HOME a\\bin")
  })

  it("makes a Path that expands, holding only the folder, when there is none", async () => {
    const key = newKey()
    createKey(key)
    expect(readPath(key)).toBeUndefined()

    await edit("add", key)
    expect(readPath(key)).toEqual({
      kind: "ExpandString",
      value: "C:\\Runbooks-test\\Runbooks\\bin",
    })
  })

  it("writes no Path when removing and there is none", async () => {
    const key = newKey()
    createKey(key)
    const written = lastWriteTime(key)

    await edit("remove", key)
    expect(readPath(key)).toBeUndefined()
    expect(lastWriteTime(key)).toBe(written)
  })

  it("stops a PowerShell that runs past its time limit, and says so", async () => {
    const key = keyHolding("ExpandString", "C:\\a")

    expect(await failureFrom(editWindowsPath("add", folder, process.env, key, 1))).toEqual({
      reason: "PowerShell didn't finish within 0.001 seconds, so Runbooks stopped it",
      pathUnchanged: false,
    })
    expect(readPath(key)).toEqual({ kind: "ExpandString", value: "C:\\a" })
  })

  it("leaves an empty value when it removes the only entry", async () => {
    const key = keyHolding("String", "C:\\Runbooks-test\\Runbooks\\bin")

    await edit("remove", key)
    expect(readPath(key)).toEqual({ kind: "String", value: "" })
  })

  it("moves the key's last write time when it adds the folder", async () => {
    const key = keyHolding("ExpandString", "C:\\a")
    const written = lastWriteTime(key)

    await edit("add", key)
    expect(lastWriteTime(key)).not.toBe(written)
  })

  it.each([
    "C:\\a;C:\\Runbooks-test\\Runbooks\\bin;C:\\b",
    "C:\\a;c:\\RUNBOOKS-TEST\\runbooks\\BIN",
    'C:\\a;"C:\\Runbooks-test\\Runbooks\\bin\\"',
    "C:\\a; C:\\Runbooks-test\\Runbooks\\bin ;C:\\b",
  ])("writes nothing when %s holds the folder already", async (before) => {
    const key = keyHolding("ExpandString", before)
    const written = lastWriteTime(key)

    await edit("add", key)
    expect(readPath(key)).toEqual({ kind: "ExpandString", value: before })
    expect(lastWriteTime(key)).toBe(written)
  })

  it("knows the folder written with %LOCALAPPDATA%", async () => {
    const installed = `${process.env.LOCALAPPDATA}\\Runbooks\\bin`
    const key = keyHolding("ExpandString", "C:\\a;%LOCALAPPDATA%\\Runbooks\\bin")
    const written = lastWriteTime(key)

    await edit("add", key, installed)
    expect(readPath(key)?.value).toBe("C:\\a;%LOCALAPPDATA%\\Runbooks\\bin")
    expect(lastWriteTime(key)).toBe(written)

    await edit("remove", key, installed)
    expect(readPath(key)?.value).toBe("C:\\a")
  })

  it("removes every entry for the folder and no other", async () => {
    const key = keyHolding(
      "ExpandString",
      'C:\\Runbooks-test\\Runbooks\\bin;C:\\Runbooks-test\\Runbooks\\bin2;c:\\runbooks-test\\RUNBOOKS\\bin\\;C:\\Runbooks-test\\Runbooks;"C:\\Runbooks-test\\Runbooks\\bin"',
    )

    await edit("remove", key)
    expect(readPath(key)?.value).toBe(
      "C:\\Runbooks-test\\Runbooks\\bin2;C:\\Runbooks-test\\Runbooks",
    )
  })

  it("writes nothing when removing a folder that is not there", async () => {
    const key = keyHolding("ExpandString", "C:\\a;;C:\\b;")
    const written = lastWriteTime(key)

    await edit("remove", key)
    expect(readPath(key)?.value).toBe("C:\\a;;C:\\b;")
    expect(lastWriteTime(key)).toBe(written)
  })

  it.each([
    ["DWord", "1"],
    ["Binary", "1,2,3"],
    ["MultiString", "a,b"],
  ] as const)("fails on a %s Path and leaves it", async (kind, value) => {
    const key = newKey()
    writePath(key, kind)
    expect(readPath(key)).toEqual({ kind, value })
    const written = lastWriteTime(key)

    for (const action of ["add", "remove"] as const) {
      expect(await reasonFrom(edit(action, key))).toBe(`Its Path is a ${kind} value, not text`)
    }
    expect(readPath(key)).toEqual({ kind, value })
    expect(lastWriteTime(key)).toBe(written)
  })

  it.each(["C:\\a\0", "C:\\a\0;C:\\b"])(
    "fails on a Path with a NUL, %j, and leaves it",
    async (value) => {
      const key = keyHolding("ExpandString", value)
      const written = lastWriteTime(key)

      for (const action of ["add", "remove"] as const) {
        expect(await reasonFrom(edit(action, key))).toBe("Its Path holds a NUL character")
      }
      expect(readPath(key)).toEqual({ kind: "ExpandString", value })
      expect(lastWriteTime(key)).toBe(written)
    },
  )

  it.each([
    ["add", "C:\\a"],
    ["remove", "C:\\a;C:\\Runbooks-test\\Runbooks\\bin"],
  ] as const)(
    "ends with 3 in constrained language and leaves the value, to %s",
    (action, value) => {
      const key = keyHolding("ExpandString", value)
      const written = lastWriteTime(key)

      const result = runPowershell(
        `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'
${fs.readFileSync(SCRIPT, "utf8")}`,
        {
          RUNBOOKS_PATH_ACTION: action,
          RUNBOOKS_PATH_FOLDER: folder,
          RUNBOOKS_PATH_KEY: key,
        },
      )

      expect(result.status).toBe(3)
      expect(readPath(key)).toEqual({ kind: "ExpandString", value })
      expect(lastWriteTime(key)).toBe(written)
    },
  )

  it("fails on a key that is not there, and does not make it", async () => {
    const key = newKey()

    for (const action of ["add", "remove"] as const) {
      expect(await reasonFrom(edit(action, key))).toBe(`HKEY_CURRENT_USER\\${key} is not there`)
    }
    expect(keyExists(key)).toBe("False")
  })

  it("gives a reason outside ASCII as it is", async () => {
    const key = `${newKey()}-Łódź José`

    expect(await reasonFrom(edit("add", key))).toBe(`HKEY_CURRENT_USER\\${key} is not there`)
  })

  it("announces the change without leaving a variable behind", () => {
    const line = fs
      .readFileSync(SCRIPT, "utf8")
      .split(/\r?\n/)
      .find((text) => text.includes("RUNBOOKS_PATH_CHANGED"))
    const statement = line
      ?.trim()
      .replace(/^try \{ /, "")
      .replace(/ \} catch \{ \}$/, "")
    expect(statement).toStartWith("[Environment]::SetEnvironmentVariable(")

    powershell(statement ?? "")
    expect(
      powershell(
        "[Console]::Out.Write([Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment').GetValueNames() -contains 'RUNBOOKS_PATH_CHANGED')",
      ),
    ).toBe("False")
  })
})
