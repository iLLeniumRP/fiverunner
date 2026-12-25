/**
 * Compiles CfxLua, FiveM's Lua 5.4 runtime, together with its msgpack and json
 * libraries and the FiveRunner bridge (native/fiverunner.cpp) to WebAssembly,
 * and QuickJS, with quickjs-emscripten's interface and the bytecode of scripts
 * (native/quickjs.c), to WebAssembly and its Emscripten module.
 *
 *   node scripts/build-wasm.ts
 *
 * Needs the Emscripten SDK (EMSDK set, as emsdk_env does) and the
 * native/vendor submodules. The output is committed, so only run this after
 * changing the bridge, the flags or the vendored sources.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Runs a command in the repository root, printing its output if it fails. */
async function run(command: string, args: string[]): Promise<void> {
  try {
    await execFileAsync(command, args, { cwd: root, maxBuffer: 64 * 1024 * 1024 })
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string }
    process.stderr.write(`${stdout ?? ''}${stderr ?? ''}`)
    throw new Error(`Command failed: ${[command, ...args].join(' ')}`, { cause: error })
  }
}

const root = resolve(import.meta.dirname, '..')
const vendor = 'native/vendor'
const build = 'native/build'
const output = 'src/core/lua/cfxlua.wasm'
/** quickjs-emscripten, whose version is that of the quickjs-emscripten-core that FiveRunner runs it with. */
const quickjsEmscripten = `${vendor}/quickjs-emscripten`
const quickjsOutput = 'src/core/scripting/quickjs'

/**
 * FiveM's defines for its Lua 5.4 runtime (vendor/lua.lua in citizenfx/fivem),
 * minus the profiler, NOMINMAX and the x86 SIMD flags. GRIT_POWER_CHRONO is
 * left out too: it only adds x86 timers to Lua's stock os library, which FiveM
 * replaces with its own. LUA_USE_LONGJMP is what the Windows build uses; here
 * longjmp runs on WebAssembly exceptions.
 */
const defines = [
  'MAKE_LIB',
  'LUA_USE_LONGJMP',
  'LUA_COMPAT_5_3',
  'LUA_SANDBOX',
  'LUA_C99_MATHLIB',
  'GRIT_POWER_COMPOUND',
  'GRIT_POWER_INTABLE',
  'GRIT_POWER_TABINIT',
  'GRIT_POWER_SAFENAV',
  'GRIT_POWER_CCOMMENT',
  'GRIT_POWER_DEFER_OLD',
  'GRIT_POWER_JOAAT',
  'GRIT_POWER_EACH',
  'GRIT_POWER_WOW',
  'GRIT_COMPAT_IPAIRS',
  'GRIT_POWER_BLOB',
  'GLM_ENABLE_EXPERIMENTAL',
  'GLM_FORCE_INLINE',
  'GLM_FORCE_Z_UP',
  'LUA_GLM_INCLUDE_ALL',
  'LUA_GLM_ALIASES',
  'LUA_GLM_GEOM_EXTENSIONS',
  'LUA_GLM_RECYCLE',
  'LUA_INCLUDE_LIBGLM',
  'LUA_COMPILED_AS_HPP',
  'LUACMSGPACK_COMPAT',
  'LUA_RAPIDJSON_SANITIZE_KEYS',
  'LUA_RAPIDJSON_ALLOCATOR',
  'MSGPACK_DLLEXPORT=',
  'NDEBUG',
]

const includes = [
  `${vendor}/lua`,
  `${vendor}/lua/libs/glm-binding`,
  `${vendor}/glm`,
  `${vendor}/lua-cmsgpack/src`,
  `${vendor}/lua-rapidjson/src`,
  `${vendor}/rapidjson/include`,
  `${vendor}/msgpack-c/include`,
  `${build}/gen`,
  `${build}/gen/msgpack`,
]

/** Warnings are silenced for vendored sources; ours must compile cleanly. */
const sources: { file: string; flags: string[] }[] = [
  { file: `${vendor}/lua/onelua.c`, flags: ['-w'] },
  // lua-cmsgpack picks the byte order of vector components per platform and has
  // no Emscripten case. Its Windows branch packs them little-endian, like FiveM.
  // It would take WebAssembly for a 32-bit Lua; see native/cmsgpack64.h.
  {
    file: `${vendor}/lua-cmsgpack/src/lua_cmsgpack.c`,
    flags: ['-w', '-D__WINDOWS__', '-include', 'native/cmsgpack64.h'],
  },
  // lua-rapidjson derives from std::unary_function, which libc++ drops in C++17.
  {
    file: `${vendor}/lua-rapidjson/src/lua_rapidjson.cpp`,
    flags: ['-w', '-D_LIBCPP_ENABLE_CXX17_REMOVED_UNARY_BINARY_FUNCTION'],
  },
  ...['objectc', 'unpack', 'version', 'vrefbuffer', 'zone'].map((name) => ({
    file: `${vendor}/msgpack-c/src/${name}.c`,
    flags: ['-w'],
  })),
  { file: 'native/fiverunner.cpp', flags: ['-Wall', '-Wextra', '-Werror'] },
]

const optimize = '-O2'

function objectFile(source: string): string {
  return `${build}/obj/${source.replaceAll('/', '_')}.o`
}

/** em++, or emcc for C, as Python runs them. */
function emscripten(compiler: 'em++' | 'emcc' = 'em++'): {
  command: string
  prefix: string[]
  sdk: string
} {
  const sdk = process.env.EMSDK
  if (!sdk) {
    throw new Error('EMSDK is not set. Install the Emscripten SDK and run emsdk_env first.')
  }
  const script = join(sdk, 'upstream', 'emscripten', `${compiler}.py`)
  if (!existsSync(script)) throw new Error(`${compiler} not found at ${script}`)
  const python = process.env.EMSDK_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
  return { command: python, prefix: [script], sdk }
}

/**
 * QuickJS with quickjs-emscripten's interface, as its release variant of
 * separate .wasm files builds them, but optimized for speed, for Node and
 * browsers in one ES module, and with native/quickjs.c, which adds the
 * bytecode of scripts to the interface.
 */
async function buildQuickJS(): Promise<void> {
  const em = emscripten('emcc')
  const quickjs = `${quickjsEmscripten}/vendor/quickjs`
  const version = readFileSync(join(root, quickjs, 'VERSION'), 'utf8').trim()
  const common = [
    '-O3',
    '-flto',
    `-ffile-prefix-map=${root}=.`,
    `-ffile-prefix-map=${em.sdk}=/emsdk`,
  ]
  const sources = [
    ...[
      'native/quickjs-engine.c',
      ...['dtoa', 'libregexp', 'libunicode', 'cutils', 'quickjs-libc'].map(
        (name) => `${quickjs}/${name}.c`,
      ),
    ].map((file) => ({
      file,
      // Emscripten no longer defines EMSCRIPTEN, which QuickJS configures itself by.
      flags: [
        '-w',
        '-DEMSCRIPTEN',
        '-D_GNU_SOURCE',
        `-DCONFIG_VERSION="${version}"`,
        '-DCONFIG_STACK_CHECK',
      ],
    })),
    { file: 'native/quickjs.c', flags: ['-w', `-I${quickjsEmscripten}/c`] },
  ]
  mkdirSync(join(root, build, 'quickjs'), { recursive: true })
  const objectOf = (file: string) => `${build}/quickjs/${file.replaceAll('/', '_')}.o`
  await Promise.all(
    sources.map(async ({ file, flags }) => {
      await run(em.command, [...em.prefix, ...common, ...flags, '-c', file, '-o', objectOf(file)])
      console.log(`compiled ${file}`)
    }),
  )
  // The functions of quickjs-emscripten's interface, as its generate.ts finds them, and ours.
  const declaration = /^[\w()* ]+[\s*]+(QTS_\w+)\(.*?\) ?{$/gm
  const functions = [`${quickjsEmscripten}/c/interface.c`, 'native/quickjs.c'].flatMap((file) =>
    Array.from(
      readFileSync(join(root, file), 'utf8').matchAll(declaration),
      ([, name]) => `_${name}`,
    ),
  )
  const exported = join(root, build, 'quickjs', 'symbols.json')
  writeFileSync(exported, JSON.stringify([...functions, '_malloc', '_free']))
  mkdirSync(join(root, quickjsOutput), { recursive: true })
  const templates = `${quickjsEmscripten}/templates`
  await run(em.command, [
    ...em.prefix,
    ...common,
    '-sMODULARIZE=1',
    '-sIMPORTED_MEMORY=1',
    '-sEXPORT_NAME=QuickJSRaw',
    '-sINVOKE_RUN=0',
    '-sALLOW_MEMORY_GROWTH=1',
    '-sALLOW_TABLE_GROWTH=1',
    '-sSTACK_SIZE=5MB',
    '-sSUPPORT_ERRNO=0',
    '-sIGNORE_MISSING_MAIN=0',
    '--no-entry',
    '-sAUTO_JS_LIBRARIES=0',
    '-lccall.js',
    '-sAUTO_NATIVE_LIBRARIES=0',
    '-sAUTO_ARCHIVE_INDEXES=0',
    '-sDEFAULT_TO_CXX=0',
    '-sALLOW_UNIMPLEMENTED_SYSCALLS=0',
    // FiveRunner runs on Node 22 and later.
    '-sMIN_NODE_VERSION=220000',
    '-sNODEJS_CATCH_EXIT=0',
    `-sEXPORTED_RUNTIME_METHODS=@${quickjsEmscripten}/exportedRuntimeMethods.json`,
    '-sFILESYSTEM=0',
    '--pre-js',
    `${templates}/pre-extension.js`,
    '--pre-js',
    `${templates}/pre-wasmMemory.js`,
    '-sENVIRONMENT=node,web,worker',
    '-sEXPORT_ES6=1',
    `-sEXPORTED_FUNCTIONS=@${exported}`,
    ...sources.map(({ file }) => objectOf(file)),
    '-o',
    `${quickjsOutput}/emscripten-module.mjs`,
  ])
  for (const file of ['emscripten-module.mjs', 'emscripten-module.wasm']) {
    chmodSync(join(root, quickjsOutput, file), 0o644)
  }
  const wasm = readFileSync(join(root, quickjsOutput, 'emscripten-module.wasm'))
  const sha256 = createHash('sha256').update(wasm).digest('hex')
  console.log(
    `${quickjsOutput}/emscripten-module.wasm: ${(wasm.length / 1024).toFixed(0)} KiB, sha256 ${sha256}`,
  )
}

/** msgpack-c configures two headers with CMake; only the byte order is substituted. */
function generateMsgpackHeaders(): void {
  const dir = join(root, build, 'gen', 'msgpack')
  mkdirSync(dir, { recursive: true })
  for (const name of ['sysdep.h', 'pack_template.h']) {
    const template = readFileSync(join(root, vendor, 'msgpack-c', 'cmake', `${name}.in`), 'utf8')
    const header = template
      .replaceAll('@MSGPACK_ENDIAN_BIG_BYTE@', '0')
      .replaceAll('@MSGPACK_ENDIAN_LITTLE_BYTE@', '1')
    if (/@\w+@/.test(header)) throw new Error(`Unexpected placeholder in ${name}.in`)
    writeFileSync(join(dir, name), header)
  }
}

async function main(): Promise<void> {
  if (!existsSync(join(root, vendor, 'lua', 'onelua.c'))) {
    throw new Error('Vendored sources are missing. Run: git submodule update --init')
  }
  const em = emscripten()
  generateMsgpackHeaders()

  const common = [
    optimize,
    '-std=c++17',
    '-fwasm-exceptions',
    `-ffile-prefix-map=${root}=.`,
    `-ffile-prefix-map=${em.sdk}=/emsdk`,
  ]
  mkdirSync(join(root, build, 'obj'), { recursive: true })

  await Promise.all(
    sources.map(async ({ file, flags }) => {
      await run(em.command, [
        ...em.prefix,
        ...common,
        ...flags,
        ...defines.map((define) => `-D${define}`),
        ...includes.map((dir) => `-I${dir}`),
        '-x',
        'c++',
        '-c',
        file,
        '-o',
        objectFile(file),
      ])
      console.log(`compiled ${file}`)
    }),
  )

  await run(em.command, [
    ...em.prefix,
    ...common,
    '-sSTANDALONE_WASM=1',
    '--no-entry',
    '-sWASM_LEGACY_EXCEPTIONS=1',
    '-sSUPPORT_LONGJMP=wasm',
    '-sALLOW_MEMORY_GROWTH=1',
    `-sINITIAL_MEMORY=${4 * 1024 * 1024}`,
    `-sMAXIMUM_MEMORY=${2 * 1024 * 1024 * 1024}`,
    `-sSTACK_SIZE=${1024 * 1024}`,
    '-sABORTING_MALLOC=0',
    '-sFILESYSTEM=0',
    '-sEXPORTED_FUNCTIONS=_malloc,_free',
    ...sources.map(({ file }) => objectFile(file)),
    '-o',
    output,
  ])
  // Emscripten marks its output executable on POSIX systems; git records that.
  chmodSync(join(root, output), 0o644)

  const wasm = readFileSync(join(root, output))
  const sha256 = createHash('sha256').update(wasm).digest('hex')
  console.log(`${output}: ${(wasm.length / 1024).toFixed(0)} KiB, sha256 ${sha256}`)

  await buildQuickJS()
}

await main()
