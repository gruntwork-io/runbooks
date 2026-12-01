/** What a process can be started with, on every system Runbooks runs on. */
export const RUN_ENV_LIMITS = {
  /**
   * Bytes in one variable, as `NAME=value` in UTF-8 and its NUL. Linux's
   * execve refuses a longer string: MAX_ARG_STRLEN, 32 pages of 4 KiB.
   */
  variableBytes: 128 * 1024,
  /**
   * Bytes in the whole environment, each variable counted as its
   * `variableBytes` and its pointer. macOS's execve takes 1 MiB
   * (kern.argmax) for the arguments, the environment and their pointers
   * together; Linux a quarter of the stack limit, 2 MiB at the usual
   * 8 MiB. 64 KiB of macOS's is left for what the run adds after: the
   * interpreter and script path it runs, and the variables Runbooks sets
   * (its run files and log files), under 50 KiB with paths of 4096 bytes.
   */
  totalBytes: 1024 * 1024 - 64 * 1024,
} as const
