// Files main imports `with { type: "text" }`, as their contents: the
// installed `runbooks` launchers' templates (system/cli-launcher/). Bun
// loads them this way natively (bun test); the main build's moduleTypes in
// electron.vite.app.config.ts does the same for the build.
declare module "*.sh" {
  const text: string
  export default text
}

declare module "*.cmd" {
  const text: string
  export default text
}
