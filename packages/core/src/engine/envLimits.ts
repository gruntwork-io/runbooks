export const RUN_ENV_LIMITS = {
  /** Linux's execve refuses a longer string: MAX_ARG_STRLEN, 32 pages of 4 KiB. */
  variableBytes: 128 * 1024,
  /**
   * macOS's execve takes 1 MiB (kern.argmax) for arguments, environment and their pointers;
   * 64 KiB of it is left for what a run adds after, under 50 KiB with paths of 4096 bytes.
   */
  totalBytes: 1024 * 1024 - 64 * 1024,
} as const
