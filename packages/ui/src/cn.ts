import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

// tailwind-merge doesn't know tw-animate-css: without these a caller can't take the kit's out.
const twMerge = extendTailwindMerge({
  extend: { classGroups: { animate: ["animate-in", "animate-out"] } },
})

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
