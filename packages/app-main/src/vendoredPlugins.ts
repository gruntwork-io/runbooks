import path from "node:path"
import type { VendoredPlugins } from "@runbooks/platform-node/layers/NodeCredentialProviders"

/**
 * The app's credential plugins, in `resources`: the binaries in bin, the
 * lock that pins them in plugins.lock. A packaged app's are beside
 * app.asar (`process.resourcesPath`), where electron-builder's
 * extraResources puts resources/bin and resources/plugins.lock; else the
 * repository's resources/, where `just fetch-plugins` puts the binaries.
 */
export function appPlugins(resources: string, packaged: boolean): VendoredPlugins {
  return {
    binDir: path.join(resources, "bin"),
    lockFile: path.join(resources, "plugins.lock"),
    whenMissing: packaged
      ? "Runbooks is installed with it there: reinstall Runbooks."
      : "Run `just fetch-plugins` in the repository, which puts it there.",
  }
}
