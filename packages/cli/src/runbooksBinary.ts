/** This `runbooks`: the executable it runs as, and its entry module. */
export interface Runbooks {
  /** `process.execPath`: a compiled `runbooks`, or the Bun that runs main.ts. */
  readonly execPath: string
  /** `Bun.main`: main.ts from source, or a path in Bun's embedded file system. */
  readonly main: string
}

/**
 * Whether `runbooks` is compiled (`bun build --compile`) rather than run
 * from source by Bun. A compiled one's modules are in Bun's embedded file
 * system (`/$bunfs/root/…` under Bun 1.4.3), so its entry module is no
 * `.ts` file. From source, it is main.ts. The executable's name says
 * nothing: a compiled `runbooks` may be named `bun`. Anything but a `.ts`
 * entry outside `/$bunfs/` counts as compiled.
 */
export const isCompiled = ({ main }: Runbooks): boolean =>
  !/\.tsx?$/u.test(main) || main.startsWith("/$bunfs/")
