export interface Package {
  readonly dir: string
  readonly mayImport: ReadonlyArray<PackageName>
}

export type PackageName =
  | "ui"
  | "blocks-core"
  | "core"
  | "blocks"
  | "platform-node"
  | "app-main"
  | "app-renderer"
  | "cli"

export const PACKAGES: Record<PackageName, Package> = {
  ui: { dir: "packages/ui", mayImport: [] },
  "blocks-core": { dir: "blocks/core", mayImport: [] },
  core: { dir: "packages/core", mayImport: ["blocks-core"] },
  blocks: { dir: "blocks", mayImport: ["blocks-core", "core", "ui"] },
  "platform-node": { dir: "packages/platform-node", mayImport: ["blocks-core", "core"] },
  "app-main": {
    dir: "packages/app-main",
    mayImport: ["blocks-core", "core", "platform-node", "blocks"],
  },
  "app-renderer": {
    dir: "packages/app-renderer",
    mayImport: ["blocks-core", "core", "blocks", "ui"],
  },
  cli: { dir: "packages/cli", mayImport: ["blocks-core", "core", "platform-node", "blocks"] },
}

export function packageOf(file: string): PackageName | undefined {
  let found: PackageName | undefined
  for (const [name, { dir }] of Object.entries(PACKAGES) as [PackageName, Package][]) {
    if (!file.startsWith(`${dir}/`)) continue
    if (found === undefined || dir.length > PACKAGES[found].dir.length) found = name
  }
  return found
}
