import { setDefaultTimeout } from "bun:test"
import { forgetGitVariables } from "./forget-git-variables.ts"

interface Options {
  readonly env?: Readonly<Record<string, string | undefined>>
}

// A net for a hang: with four files at a time, sound tests take more than bun's 5 s.
setDefaultTimeout(30_000)

forgetGitVariables()

const forgotten = { ...process.env }
const neverTheEnvBunStartedWith = (options?: Options): Options => ({
  ...options,
  env: options?.env ?? forgotten,
})

for (const name of ["spawn", "spawnSync"] as const) {
  const start = Bun[name]
  Object.assign(Bun, {
    [name]: (first: string[] | Options, second?: Options): unknown =>
      Reflect.apply(
        start,
        Bun,
        Array.isArray(first)
          ? [first, neverTheEnvBunStartedWith(second)]
          : [neverTheEnvBunStartedWith(first)],
      ),
  })
}
