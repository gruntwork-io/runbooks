import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const RUNBOOK = `# Plan

<Mise id="tools" title="Install the tools" />

<Command id="uses" title="Use the tool" envFrom="tools" command={\`zig && echo "stage: $STAGE"\`} />
`

const CONFIG = `[tools]
zig = "path:./tools/zig"

[env]
STAGE = "staging"

[hooks]
postinstall = "echo ran > '{{config_root}}/hook.txt'"
`

/** In CI, mise trusts every configuration. */
const outsideCi = Object.fromEntries(
  Object.entries(process.env).flatMap(([name, value]) =>
    value === undefined || /^(CI|GITHUB_ACTIONS)$/u.test(name) ? [] : [[name, value]],
  ),
)

test.describe("Mise in the window", () => {
  test("asks before mise trusts a configuration, leaves it as it is on Cancel, and installs on Trust & Install, for the block that waits for it", async ({
    launch,
  }) => {
    const project = test.info().outputPath("project")
    const at = (file: string) => path.join(project, file)
    fs.mkdirSync(at("tools/zig/bin"), { recursive: true })
    fs.mkdirSync(at("runbooks"))
    fs.writeFileSync(at("mise.toml"), CONFIG)
    fs.writeFileSync(at("tools/zig/bin/zig"), '#!/bin/sh\necho "the project\'s zig"\n', {
      mode: 0o755,
    })
    fs.writeFileSync(at("runbooks/runbook.mdx"), RUNBOOK)
    const { page } = await launch({
      args: [at("runbooks")],
      environment: outsideCi,
      env: {
        MISE_TRUSTED_CONFIG_PATHS: "",
        MISE_CEILING_PATHS: path.dirname(project),
        MISE_DATA_DIR: at("mise/data"),
        MISE_STATE_DIR: at("mise/state"),
        MISE_CACHE_DIR: at("mise/cache"),
      },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const tools = page.locator("#runbook-block-tools")
    const uses = page.locator("#runbook-block-uses")
    await expect(uses.getByRole("button", seenAs("Run"))).toBeDisabled()

    await tools.getByRole("button", seenAs("Install")).click()
    await expect(tools).toContainText("mise doesn't trust this configuration yet")
    await expect(tools).toContainText(path.basename(path.dirname(project)))
    await tools.getByRole("button", { name: "Cancel" }).click()
    await expect(tools).not.toContainText("mise doesn't trust this configuration yet")
    expect(fs.existsSync(at("hook.txt"))).toBe(false)

    await tools.getByRole("button", seenAs("Install")).click()
    await tools.getByRole("button", { name: "Trust & Install" }).click()
    await expect(tools).toHaveAttribute("data-status", "Done")
    await expect(tools).toHaveAttribute("data-outcome", "success")
    expect(fs.existsSync(at("hook.txt"))).toBe(true)

    await uses.getByRole("button", seenAs("Run")).click()
    await expect(uses).toHaveAttribute("data-status", "Done")
    await expect(uses).toContainText("the project's zig")
  })
})
