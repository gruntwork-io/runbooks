import { forgetGitVariables } from "./forget-git-variables.ts"

interface Options {
  readonly env?: Readonly<Record<string, string | undefined>>
}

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
