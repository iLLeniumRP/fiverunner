import type { EmscriptenModuleLoader, QuickJSEmscriptenModule } from 'quickjs-emscripten-core'

/** The Emscripten module of QuickJS that scripts/build-wasm.ts builds, which loads emscripten-module.wasm. */
declare const QuickJSRaw: EmscriptenModuleLoader<QuickJSEmscriptenModule>
export default QuickJSRaw
