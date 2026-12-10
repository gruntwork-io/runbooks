export interface SavedEnv {
  readonly set: (name: string, value: string | undefined) => void
  readonly restore: () => void
}

export function savedEnv(env: Record<string, string | undefined>): SavedEnv {
  const originals = new Map<string, string | undefined>()
  return {
    set: (name, value) => {
      if (!originals.has(name)) originals.set(name, env[name])
      if (value === undefined) delete env[name]
      else env[name] = value
    },
    restore: () => {
      for (const [name, value] of originals) {
        if (value === undefined) delete env[name]
        else env[name] = value
      }
      originals.clear()
    },
  }
}
