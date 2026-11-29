import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

/** Joins class names, a later Tailwind class winning over an earlier one it conflicts with, as today's `cn` (web/src/lib/utils.ts). */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
