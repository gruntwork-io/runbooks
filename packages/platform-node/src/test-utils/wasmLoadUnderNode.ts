import { loadWasm } from "../layers/wasmLoad.ts"

const engine = await loadWasm({ folder: process.argv[2]!, whenMissing: "" })
const rendered = engine.boilerplateRenderTemplate("{{ .word }}", '{"word":"rendered"}')
console.log(String(rendered))
