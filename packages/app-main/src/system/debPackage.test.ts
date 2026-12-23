import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { renderUnixLauncher } from "./cliInstall.ts"

const ROOT = path.join(import.meta.dir, "../../../..")
const read = (file: string): string => readFileSync(path.join(ROOT, file), "utf8")

const LAUNCHER = "build/deb/runbooks"
const INSTALLED_LAUNCHER = "/opt/Runbooks/resources/runbooks-command"
const WRITE = "WRITE_DEB_LAUNCHER=1 bun test packages/app-main/src/system/debPackage.test.ts"

/** The app as the packager's scripts name it, with its macros. */
const APP = "'/opt/${sanitizedProductName}/${executable}'"
const COMMAND = "'/opt/${sanitizedProductName}/resources/runbooks-command'"

const INSTALL_ALTERNATIVE = "    update-alternatives --install "
const DROP_APP_ALTERNATIVE = [
  "    # The app itself may still be registered as the command, at the launcher's priority.",
  `    update-alternatives --remove '\${executable}' ${APP} >/dev/null 2>&1 || true`,
  "",
].join("\n")

const template = (name: string): string =>
  read(`node_modules/app-builder-lib/templates/linux/${name}.tpl`)

const changed = (script: string) =>
  `build/deb/${script}.sh is not the packager's ${script}.tpl with Runbooks' changes. If electron-builder changed the template, copy the new one over the script and make the changes this test makes to it.`

describe("the .deb's runbooks command", () => {
  it("is the launcher the app installs, for the packaged app", () => {
    const launcher = renderUnixLauncher("/opt/Runbooks/runbooks")
    if (process.env["WRITE_DEB_LAUNCHER"] === "1") {
      writeFileSync(path.join(ROOT, LAUNCHER), launcher)
      chmodSync(path.join(ROOT, LAUNCHER), 0o755)
    }
    expect(read(LAUNCHER), `Write ${LAUNCHER} again: ${WRITE}`).toBe(launcher)
  })

  // Windows has no executable bit.
  it.skipIf(process.platform === "win32")("is executable", () => {
    expect(statSync(path.join(ROOT, LAUNCHER)).mode & 0o111).toBe(0o111)
  })

  it.skipIf(process.platform === "win32")(
    "runs the program in the package's resources for mcp",
    () => {
      const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-deb-launcher-")))
      try {
        mkdirSync(path.join(dir, "resources/bin"), { recursive: true })
        writeFileSync(path.join(dir, "runbooks"), "#!/bin/sh\n", { mode: 0o755 })
        writeFileSync(
          path.join(dir, "resources/bin/runbooks-test"),
          `#!/bin/sh\necho "program $*"\nexit 7\n`,
          { mode: 0o755 },
        )
        const launcher = path.join(dir, "command")
        writeFileSync(launcher, read(LAUNCHER).replaceAll("/opt/Runbooks", dir), { mode: 0o755 })
        const result = spawnSync(launcher, ["mcp", "--app"], { encoding: "utf8", timeout: 5_000 })
        expect([result.status, result.stdout]).toEqual([7, "program mcp --app\n"])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it("is put into the .deb, with the install scripts that name it", () => {
    const { build } = JSON.parse(read("package.json")) as {
      build: { deb: Record<string, unknown> }
    }
    expect(build.deb).toMatchObject({
      fpm: [`${LAUNCHER}=${INSTALLED_LAUNCHER}`],
      afterInstall: "build/deb/after-install.sh",
      afterRemove: "build/deb/after-remove.sh",
    })
  })

  it("is what installing registers, in place of the app", () => {
    const packagers = template("after-install")
    // Both arguments of the line with `||`, and the line for a system without update-alternatives.
    expect(packagers.split(APP).length - 1, changed("after-install")).toBe(3)
    const ours = packagers
      .replaceAll(APP, COMMAND)
      .replace(INSTALL_ALTERNATIVE, `${DROP_APP_ALTERNATIVE}${INSTALL_ALTERNATIVE}`)
    expect(ours, changed("after-install")).toContain(DROP_APP_ALTERNATIVE)
    expect(read("build/deb/after-install.sh"), changed("after-install")).toBe(ours)
  })

  it("is what removing unregisters", () => {
    const packagers = template("after-remove")
    expect(packagers.split(APP).length - 1, changed("after-remove")).toBe(1)
    expect(read("build/deb/after-remove.sh"), changed("after-remove")).toBe(
      packagers.replaceAll(APP, COMMAND),
    )
  })
})
