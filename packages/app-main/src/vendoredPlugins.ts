import path from "node:path"
import type { VendoredPlugins } from "@runbooks/platform-node/layers/NodeCredentialProviders"

export function appPlugins(resources: string, packaged: boolean): VendoredPlugins {
  return {
    binDir: path.join(resources, "bin"),
    lockFile: path.join(resources, "plugins.lock"),
    whenMissing: packaged
      ? "Runbooks is installed with it there: reinstall Runbooks."
      : "Run `just fetch-plugins` in the repository, which puts it there.",
  }
}
