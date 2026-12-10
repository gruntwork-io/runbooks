export interface Runbooks {
  readonly execPath: string
  readonly main: string
}

/** Bun 1.4.3 runs a compiled binary's modules from /$bunfs/root/, whatever the binary is named. */
export const isCompiled = ({ main }: Runbooks): boolean =>
  !/\.tsx?$/u.test(main) || main.startsWith("/$bunfs/")
