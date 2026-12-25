import fs from "node:fs"
import path from "node:path"

/** An X client finds its screen by these two alone. */
const SCREEN = ["DISPLAY", "XAUTHORITY"]

/** The app asks the login shell for its variables, and a real one answers with the PATH of the machine's /etc/profile. */
const LOGIN_SHELL = `#!/bin/bash
exec /bin/bash --noprofile --norc -c "$2"
`

/** What git needs of all that a fake GitHub gives: no token is among them. */
const GIT = ["GIT_CONFIG_GLOBAL", "GIT_ALLOW_PROTOCOL"]

const pick = (
  names: ReadonlyArray<string>,
  from: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = from[name]
      return value === undefined ? [] : [[name, value]]
    }),
  )

/** All the app gets in a walk: nothing of the machine's but the screen. */
export function walkEnvironment(
  folder: string,
  github: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> & { readonly HOME: string } {
  const home = path.join(folder, "home")
  fs.mkdirSync(home, { recursive: true })
  const shell = path.join(folder, "login-shell")
  fs.writeFileSync(shell, LOGIN_SHELL, { mode: 0o755 })
  return {
    ...pick(SCREEN, process.env),
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: shell,
    LANG: "en_US.UTF-8",
    TZ: "UTC",
    TMPDIR: "/tmp",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    RUNBOOKS_FAKE_CREDENTIALS: "1",
    ...pick(GIT, github),
  }
}
