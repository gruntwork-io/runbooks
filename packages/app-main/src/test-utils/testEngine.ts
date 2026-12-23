import path from "node:path"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { type AppEngineOptions, appEngine } from "../engine.ts"

/** The app's engine over `folder`'s `user data` folder, with the app's own services left out unless `own` gives them. */
export const testEngine = (folder: string, own: Partial<AppEngineOptions> = {}) =>
  appEngine({
    systemTrust: unchangedSystemTrust,
    boilerplate: { path: "/app/resources/bin/boilerplate", whenMissing: "Reinstall." },
    previewParserWorker: "/app/main/previewParserWorker.js",
    boilerplateWasm: {
      folder: "/app/resources/wasm",
      whenMissing: "Reinstall.",
      worker: "/app/main/wasmWorker.js",
    },
    userData: path.join(folder, "user data"),
    legacySettings: path.join(folder, "user data"),
    appVersion: "0.31.0",
    processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    watch: "off",
    packaged: true,
    plugins: {
      binDir: "/app/resources/bin",
      lockFile: "/app/resources/plugins.lock",
      whenMissing: "Reinstall.",
    },
    sessionCipher: testSessionCipher({ key: 1 }),
    ...own,
  })
