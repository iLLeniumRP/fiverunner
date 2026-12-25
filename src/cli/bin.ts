import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import { keepScripts } from '../core/scripting/javascript.ts'
import { DiskScripts } from '../node/scripts.ts'
import { main } from './main.ts'

const quickjs = () => readFileSync(new URL('quickjs.wasm', import.meta.url))
keepScripts(
  new DiskScripts(process.env.FIVERUNNER_CACHE ?? join(tmpdir(), 'fiverunner-scripts'), quickjs),
)

/** V8 frees the memories of wasm late, as it hardly counts them: the servers of tests would pile up. */
setFlagsFromString('--expose-gc')
const collect = runInNewContext('gc') as () => void

process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  input: process.stdin,
  color: process.stdout.isTTY === true && process.env.NO_COLOR === undefined,
  // The build puts cfxlua.wasm next to the tool.
  cfxlua: () => WebAssembly.compile(readFileSync(new URL('cfxlua.wasm', import.meta.url))),
  wasm: () => readFileSync(new URL('cfxlua.wasm', import.meta.url)),
  sqlite: () => WebAssembly.compile(readFileSync(new URL('sqlite3.wasm', import.meta.url))),
  quickjs: () => WebAssembly.compile(quickjs()),
  collect: () => collect(),
  // The build puts the dev UI next to it too.
  assets: fileURLToPath(new URL('dev/', import.meta.url)),
  interrupted: () =>
    new Promise((resolve) => {
      process.once('SIGINT', () => resolve())
      process.once('SIGTERM', () => resolve())
    }),
  now: () => performance.now(),
})
