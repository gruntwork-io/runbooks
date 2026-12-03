/** What a <TerragruntApply> block counts as pushed, and as a change to a planned unit. */
import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { mockElectron } from "../test-utils/mock-electron.ts"

mockElectron({ ipcMain: { handle: () => {} } })
const {
  unpushedChanges,
  fingerprintOf,
  identityOf,
  unitName,
  stackUnits,
  resolveUnit,
  withStackLock,
  generate,
  workingDirOf,
} = await import("./terragrunt-apply.ts")
const { Effect } = await import("effect")
const { runtime } = await import("./runtime.ts")

let root: string
let clone: string
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  })
const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(clone, file)), { recursive: true })
  fs.writeFileSync(path.join(clone, file), content)
}
const unit = () => path.join(clone, "aws/prod/budget")

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "terragrunt-apply-"))
  git(root, "init", "-q", "--bare", "remote.git")
  git(root, "clone", "-q", "remote.git", "clone")
  clone = path.join(root, "clone")
  write("root.hcl", "remote_state {}\n")
  write("aws/prod/budget/terragrunt.hcl", "inputs = {}\n")
  git(clone, "add", ".")
  git(clone, "commit", "-qm", "unit")
  git(clone, "push", "-q", "origin", "HEAD")
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe("unpushedChanges", () => {
  const check = () => runtime.runPromise(unpushedChanges(clone))

  it("finds nothing when the clone's commit is on its remote", async () => {
    expect(await check()).toBeUndefined()
  })

  it("names a change that isn't committed", async () => {
    write("aws/prod/budget/terragrunt.hcl", "inputs = { limit = 10 }\n")
    expect(await check()).toContain("aws/prod/budget/terragrunt.hcl")
  })

  it("names a commit that isn't pushed", async () => {
    write("aws/prod/budget/terragrunt.hcl", "inputs = { limit = 10 }\n")
    git(clone, "commit", "-qam", "limit")
    expect(await check()).toContain("isn't on any branch of its remote")
  })

  it("leaves out the lock file a plan writes", async () => {
    write("aws/prod/budget/.terraform.lock.hcl", "# lock\n")
    expect(await check()).toBeUndefined()
  })
})

describe("identityOf", () => {
  it("changes with the auth blocks' env vars, not their order", () => {
    const signedIn = {
      AWS_ACCESS_KEY_ID: "AKIA1",
      AWS_SECRET_ACCESS_KEY: "s1",
    }
    expect(identityOf(signedIn)).toBe(
      identityOf({ AWS_SECRET_ACCESS_KEY: "s1", AWS_ACCESS_KEY_ID: "AKIA1" }),
    )
    expect(identityOf({ ...signedIn, AWS_ACCESS_KEY_ID: "AKIA2" })).not.toBe(identityOf(signedIn))
    expect(identityOf({ A: "b\0c" })).not.toBe(identityOf({ A: "b", c: "" }))
  })
})

describe("fingerprintOf", () => {
  const fingerprint = () => runtime.runPromise(fingerprintOf(clone, unit()))

  it("changes with the unit's files and the .hcl files above it", async () => {
    const before = await fingerprint()
    write("aws/prod/budget/terragrunt.hcl", "inputs = { limit = 10 }\n")
    const edited = await fingerprint()
    expect(edited).not.toBe(before)
    write("root.hcl", 'remote_state { bucket = "other" }\n')
    expect(await fingerprint()).not.toBe(edited)
  })

  it("doesn't change with what Terragrunt downloads or other folders' files", async () => {
    const before = await fingerprint()
    write("aws/prod/budget/.terragrunt-cache/x/main.tf", "")
    write("aws/staging/budget/terragrunt.hcl", "inputs = {}\n")
    write("README.md", "")
    expect(await fingerprint()).toBe(before)
  })
})

describe("unitName", () => {
  it("is a generated unit's path without the .terragrunt-stack folders", () => {
    expect(unitName(".terragrunt-stack/account/.terragrunt-stack/root-email-group")).toBe(
      "account/root-email-group",
    )
    expect(unitName("./.terragrunt-stack/budget")).toBe("budget")
    expect(unitName("account/budget")).toBe("account/budget")
  })
})

describe("stackUnits", () => {
  const found = [
    { type: "stack", path: "." },
    { type: "unit", path: ".terragrunt-stack/a" },
    { type: "stack", path: ".terragrunt-stack/nested" },
    { type: "unit", path: ".terragrunt-stack/nested/.terragrunt-stack/c" },
    {
      type: "unit",
      path: ".terragrunt-stack/b",
      dependencies: [".terragrunt-stack/a", "../../other/unit"],
    },
  ]

  it("lists the generated units in find's order, with the stack's units they depend on", () => {
    expect(stackUnits(found)).toEqual([
      { name: "a", generated: ".terragrunt-stack/a", dependencies: [] },
      {
        name: "nested/c",
        generated: ".terragrunt-stack/nested/.terragrunt-stack/c",
        dependencies: [],
      },
      { name: "b", generated: ".terragrunt-stack/b", dependencies: ["a"] },
    ])
  })

  it("leaves out units that aren't generated by the stack, and anything malformed", () => {
    expect(stackUnits([{ type: "unit", path: "plain" }, null, "x"])).toEqual([])
    expect(stackUnits({})).toEqual([])
  })

  it("resolves a unit by name, and lists the stack's units when there's no such unit", async () => {
    const units = stackUnits(found)
    expect(
      (await Effect.runPromise(resolveUnit(units, "nested/c", "accounts/dev"))).generated,
    ).toBe(".terragrunt-stack/nested/.terragrunt-stack/c")
    const error = await Effect.runPromise(Effect.flip(resolveUnit(units, "budget", "accounts/dev")))
    expect(error.message).toBe(
      'The stack in accounts/dev has no unit "budget". Its units are "a", "nested/c", "b".',
    )
  })
})

describe("withStackLock", () => {
  const target = (stack: string) =>
    ({ kind: "stack", worktree: "/w", stack, relative: "s" }) as const

  it("runs one effect per stack folder at a time, and other stacks alongside", async () => {
    const events: string[] = []
    const step = (name: string, ms: number) =>
      Effect.gen(function* () {
        events.push(`${name} start`)
        yield* Effect.sleep(ms)
        events.push(`${name} end`)
      })
    await Effect.runPromise(
      Effect.all(
        [
          withStackLock(target("/w/one"), step("first", 30)),
          withStackLock(target("/w/one"), step("second", 1)),
          withStackLock(target("/w/two"), step("other", 1)),
        ],
        { concurrency: "unbounded" },
      ),
    )
    expect(events.indexOf("second start")).toBeGreaterThan(events.indexOf("first end"))
    expect(events.indexOf("other end")).toBeLessThan(events.indexOf("first end"))
  })

  it("runs units of one stack together, but never while the stack generates", async () => {
    const events: string[] = []
    const step = (name: string, ms: number) =>
      Effect.gen(function* () {
        events.push(`${name} start`)
        yield* Effect.sleep(ms)
        events.push(`${name} end`)
      })
    await Effect.runPromise(
      Effect.all(
        [
          withStackLock(target("/w/one"), step("run a", 30), "run"),
          withStackLock(target("/w/one"), step("run b", 1), "run"),
          withStackLock(target("/w/one"), step("generate", 1)),
        ],
        { concurrency: "unbounded" },
      ),
    )
    expect(events.indexOf("run b end")).toBeLessThan(events.indexOf("run a end"))
    expect(events.indexOf("generate start")).toBeGreaterThan(events.indexOf("run a end"))
  })
})

describe("stack fingerprint", () => {
  it("fingerprints a stack by its own files, not the units generated from them", async () => {
    write("accounts/dev/terragrunt.stack.hcl", "unit {}\n")
    const stack = path.join(clone, "accounts/dev")
    const fingerprint = () => runtime.runPromise(fingerprintOf(clone, stack))
    const before = await fingerprint()
    write("accounts/dev/.terragrunt-stack/group/terragrunt.hcl", "inputs = {}\n")
    write("accounts/dev/.terragrunt-stack/group/.terraform.lock.hcl", "")
    expect(await fingerprint()).toBe(before)
    write("accounts/dev/terragrunt.stack.hcl", 'unit { path = "other" }\n')
    expect(await fingerprint()).not.toBe(before)
  })

  it("counts the local folders the stack's units come from", async () => {
    write("units/group/terragrunt.hcl", "inputs = {}\n")
    write(
      "accounts/dev/terragrunt.stack.hcl",
      'unit "group" {\n  source = "${get_repo_root()}/units/group"\n  path = "group"\n}\nunit "remote" {\n  source = "git::https://example.com/x.git//units/y?ref=v1"\n  path = "y"\n}\n',
    )
    const stack = path.join(clone, "accounts/dev")
    const fingerprint = () => runtime.runPromise(fingerprintOf(clone, stack))
    const before = await fingerprint()
    write("units/group/terragrunt.hcl", "inputs = { v = 1 }\n")
    expect(await fingerprint()).not.toBe(before)
  })
})

const hasTerragrunt = (() => {
  try {
    execFileSync("terragrunt", ["--version"], { stdio: "pipe" })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!hasTerragrunt)("generate (runs terragrunt)", () => {
  const unitTemplate = (name: string, dependsOn?: string) => {
    write(
      `units/${name}/terragrunt.hcl`,
      `inputs = { v = values.v }\n${
        dependsOn
          ? `dependency "${dependsOn}" {\n  config_path = "../${dependsOn}"\n  skip_outputs = true\n}\n`
          : ""
      }`,
    )
  }
  const stackFile = (units: string[]) =>
    write(
      "live/dev/terragrunt.stack.hcl",
      units
        .map(
          (u) =>
            `unit "${u}" {\n  source = "\${get_repo_root()}/units/${u}"\n  path = "${u}"\n  values = { v = "${u}" }\n}\n`,
        )
        .join(""),
    )
  const target = () =>
    ({
      kind: "stack",
      worktree: clone,
      stack: path.join(clone, "live/dev"),
      relative: "live/dev",
    }) as const
  const run = () =>
    runtime.runPromise(
      generate(target(), { ...process.env, TG_LOG_LEVEL: "error" } as Record<string, string>),
    )

  it("lists units in dependency order, and drops a unit taken out of the stack", async () => {
    unitTemplate("group")
    unitTemplate("account", "group")
    stackFile(["account", "group"])
    const first = await run()
    expect(first.units.map((u) => u.name)).toEqual(["group", "account"])
    expect(first.units[1]!.dependencies).toEqual(["group"])
    expect(first.removed).toEqual([])

    stackFile(["group"])
    const second = await run()
    expect(second.units.map((u) => u.name)).toEqual(["group"])
    expect(second.removed).toEqual(["account"])
    expect(fs.existsSync(path.join(clone, "live/dev/.terragrunt-stack/account"))).toBe(false)
  }, 60_000)
})

describe("workingDirOf", () => {
  const hash = (dir: string) => createHash("sha1").update(dir).digest("base64url")

  it("finds the folder Terragrunt ran OpenTofu in for the unit, not its dependency's", async () => {
    const download = path.join(root, "download")
    const unitDir = path.join(clone, "live/dev/.terragrunt-stack/account")
    const dependency = path.join(clone, "live/dev/.terragrunt-stack/group")
    fs.mkdirSync(unitDir, { recursive: true })
    fs.mkdirSync(path.join(download, hash(dependency), "src", ".terraform"), {
      recursive: true,
    })
    expect(await workingDirOf(download, unitDir)).toBeUndefined()
    fs.mkdirSync(path.join(download, hash(unitDir), "src", ".terraform"), {
      recursive: true,
    })
    expect(await workingDirOf(download, unitDir)).toBe(path.join(download, hash(unitDir), "src"))
  })

  // A source with a subfolder, such as git::…//modules/budget, runs OpenTofu in
  // that subfolder of the copy, so a unit whose dependency isn't applied yet
  // can still have its plan read without Terragrunt resolving that dependency.
  it("finds the module's folder within the copy, for a source with a //subfolder", async () => {
    const download = path.join(root, "download-subdir")
    const unitDir = path.join(clone, "live/dev/.terragrunt-stack/budget")
    fs.mkdirSync(unitDir, { recursive: true })
    const module = path.join(download, hash(unitDir), "copy", "modules", "budget")
    fs.mkdirSync(path.join(module, ".terraform"), { recursive: true })
    expect(await workingDirOf(download, unitDir)).toBe(module)
  })
})

const hasTofu = (() => {
  try {
    execFileSync("tofu", ["version"], { stdio: "pipe" })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!hasTerragrunt || !hasTofu)("reading a plan (runs terragrunt and tofu)", () => {
  it("reads the plan of a unit whose dependency has no outputs yet", async () => {
    write("units/group/main.tf", 'output "id" { value = "g" }\n')
    write("units/group/terragrunt.hcl", 'terraform { source = "." }\n')
    write(
      "units/account/main.tf",
      'variable "group" {}\nresource "terraform_data" "a" { input = var.group }\n',
    )
    write(
      "units/account/terragrunt.hcl",
      [
        'terraform { source = "." }',
        'dependency "group" {',
        '  config_path = "../group"',
        '  mock_outputs = { id = "mock" }',
        '  mock_outputs_allowed_terraform_commands = ["init", "plan"]',
        "}",
        "inputs = { group = dependency.group.outputs.id }",
        "",
      ].join("\n"),
    )
    const unitDir = path.join(clone, "units/account")
    const download = path.join(root, "download")
    const planFile = path.join(root, "plan.tfplan")
    const env = { ...process.env, TG_LOG_LEVEL: "error" }
    const tg = (...args: string[]) =>
      execFileSync("terragrunt", [...args, "--non-interactive", "--download-dir", download], {
        cwd: unitDir,
        env,
        stdio: "pipe",
      }).toString()
    tg("plan", `-out=${planFile}`)
    // What the block used to do: Terragrunt resolves the dependency again, and fails.
    expect(() => tg("show", "-json", planFile)).toThrow()
    const workingDir = await workingDirOf(download, unitDir)
    expect(workingDir).toBeDefined()
    const shown = JSON.parse(
      execFileSync("tofu", ["show", "-json", planFile], {
        cwd: workingDir,
        env,
      }).toString(),
    )
    expect(shown.resource_changes.map((r: { address: string }) => r.address)).toEqual([
      "terraform_data.a",
    ])
  }, 120_000)
})
