import { QuickJSFFI } from '@jitl/quickjs-wasmfile-release-sync/ffi'
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type BorrowedHeapCharPointer,
  type JSContextPointer,
  type JSContextPointerPointer,
  type JSRuntimePointer,
  type JSValueConstPointer,
  type JSValuePointer,
  type QuickJSContext,
  type QuickJSEmscriptenModule,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core'

import type { LuaRuntime, LuaValue } from '../lua/index.ts'
import type { DatabaseConnection, DatabaseError } from '../db/client.ts'
import { NodeSqliteError, type Row, type StatementMode } from '../db/nodesqlite.ts'
import type { SqlValue } from '../db/sqlite.ts'
import { pack, unpackObject, type MsgpackObject, type PackedValue } from '../engine/msgpack.ts'
import { md5, sha1, sha2 } from '../db/hash.ts'
import { normalizePath } from '../engine/glob.ts'
import type { DirectValue } from '../natives/direct.ts'
import citizenSource from './js/citizen.js?raw'
import nodeSource from './js/node.js?raw'
import quickjsModule from './quickjs/emscripten-module.mjs'
import {
  unimplementedDiagnosis,
  type ResourceRuntime,
  type RuntimeMeasure,
  type ScriptHost,
  type StackFrame,
} from './runtime.ts'

export type { QuickJSWASMModule }

/** The stack that the scripts of a resource get, which Webpack's bundles go deep in. */
const STACK_SIZE = 4 * 1024 * 1024

/** The most memory that the scripts of a resource take, as a limit on what runs away. */
const MEMORY_LIMIT = 1024 * 1024 * 1024

const decoder = new TextDecoder()
const encoder = new TextEncoder()

let view: DataView = new DataView(new ArrayBuffer(0))

/** A view of the memory of a module, which the module replaces as it grows. */
function viewOf(heap: Uint8Array): DataView {
  if (view.buffer !== heap.buffer) view = new DataView(heap.buffer)
  return view
}

/** quickjs-emscripten's interface, with the scripts of bytecode of native/quickjs.c. */
class ScriptFFI extends QuickJSFFI {
  readonly QTS_CompileScript: (
    ctx: JSContextPointer,
    code: BorrowedHeapCharPointer,
    length: number,
    filename: string,
  ) => JSValuePointer
  readonly QTS_EvalScript: (ctx: JSContextPointer, bytecode: JSValueConstPointer) => JSValuePointer
  readonly QTS_NewCodec: (ctx: JSContextPointer) => JSValuePointer
  readonly QTS_NativeBuffer: (size: number) => number

  constructor(module: QuickJSEmscriptenModule) {
    super(module)
    this.QTS_CompileScript = module.cwrap('QTS_CompileScript', 'number', [
      'number',
      'number',
      'number',
      'string',
    ])
    this.QTS_EvalScript = module.cwrap('QTS_EvalScript', 'number', ['number', 'number'])
    this.QTS_NewCodec = module.cwrap('QTS_NewCodec', 'number', ['number'])
    this.QTS_NativeBuffer = module.cwrap('QTS_NativeBuffer', 'number', ['number'])
  }
}

/** QuickJS as scripts/build-wasm.ts builds it: its module, which loads quickjs.wasm, and its interface. */
const variant: QuickJSSyncVariant = {
  type: 'sync',
  importFFI: () => Promise.resolve(ScriptFFI),
  importModuleLoader: () => Promise.resolve(quickjsModule),
}

/** Loads QuickJS, which runs the scripts of JavaScript, from its compiled module, quickjs.wasm. */
export function loadJavaScript(wasm: WebAssembly.Module): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmModule: wasm }))
}

/** What evalCode gives: the value of the code, or what it threw. */
type ScriptResult = ReturnType<QuickJSContext['evalCode']>

/** The Emscripten module of QuickJS, with what native/quickjs.c calls of the host. */
interface ScriptModule {
  readonly HEAPU8: Uint8Array
  _malloc(size: number): number
  _free(pointer: number): void
  /** The runtimes of the contexts of the module, which run the natives that the contexts call. */
  runtimes?: Map<JSContextPointer, JavaScriptRuntime>
  invokeNative?: (ctx: JSContextPointer, id: number, count: number) => void
}

/** The tags of the values in the buffer of calls of natives, as native/quickjs.c has them. */
const Tag = {
  undefined: 0,
  null: 1,
  false: 2,
  true: 3,
  number: 4,
  text: 5,
  bytes: 6,
  array: 7,
  error: 8,
} as const

/** What quickjs-emscripten keeps private of a context, which runs the scripts of bytecode as it runs code. */
interface ContextInternals {
  readonly ctx: { readonly value: JSContextPointer }
  readonly rt: { readonly value: JSRuntimePointer }
  readonly module: ScriptModule
  readonly memory: {
    newHeapCharPointer(code: string): {
      consume<T>(fn: (pointer: { value: { ptr: BorrowedHeapCharPointer; strlen: number } }) => T): T
    }
    heapValueHandle(pointer: JSValuePointer): QuickJSHandle
  }
  success(value: QuickJSHandle): ScriptResult
  fail(error: QuickJSHandle): ScriptResult
}

/**
 * Where a host keeps the bytecode of scripts from one process to the next, such as on its disk.
 * QuickJS runs what it gives without checks, so it gives back only what its build of QuickJS made.
 */
export interface ScriptStore {
  /** The key of a script, which tells its name and its source from all others. */
  key(name: string, source: string | Uint8Array): string
  load(key: string): Uint8Array | undefined
  /** Keeps the bytecode of a script, if it can. */
  save(key: string, bytecode: Uint8Array): void
}

let store: ScriptStore | undefined

/** Has the process take the bytecode of scripts from `kept`, and keep there what it compiles. */
export function keepScripts(kept: ScriptStore | undefined): void {
  store = kept
}

/** The length from which sources are worth keeping their bytecode in a store. */
const STORED_SOURCE = 4096

/**
 * The bytecode of the scripts that runtimes ran, by their names and sources, which each
 * process compiles once: parsing the bundles of resources takes QuickJS longer than running
 * them, and every server and client of a run loads the same ones.
 */
const scripts = new Map<string, Uint8Array>()
let scriptBytes = 0

/** The most bytes of bytecode that the cache keeps, the scripts that ran first going first. */
const SCRIPT_CACHE_LIMIT = 1024 * 1024 * 1024

/** Keeps the bytecode of a script for the runtimes of the process that load it next. */
function remember(key: string, bytecode: Uint8Array): void {
  scripts.set(key, bytecode)
  scriptBytes += bytecode.length
  for (const [old, bytes] of scripts) {
    if (scriptBytes <= SCRIPT_CACHE_LIMIT) break
    scripts.delete(old)
    scriptBytes -= bytes.length
  }
}

/** A value that node:sqlite binds, of what msgpack packed in the context: by position, or by name in one object. */
function bindingOf(object: MsgpackObject): SqlValue | Row {
  switch (object.type) {
    case 'nil':
      return null
    case 'boolean':
      return object.value ? 1 : 0
    case 'positive':
    case 'negative':
      return Number.isSafeInteger(Number(object.value)) ? Number(object.value) : object.value
    case 'float32':
    case 'float64':
      return object.value
    case 'str':
      return decoder.decode(object.bytes)
    case 'bin':
      return object.bytes
    case 'map':
      return Object.fromEntries(
        object.entries.map(([key, value]) => [
          key.type === 'str' ? decoder.decode(key.bytes) : String(bindingOf(key)),
          bindingOf(value) as SqlValue,
        ]),
      )
    default:
      throw new NodeSqliteError(
        'Provided value cannot be bound to SQLite parameter',
        25,
        'column index out of range',
      )
  }
}

/** A value of SQLite as msgpack packs it for the context, which has its integers as numbers. */
function packedOf(value: SqlValue): PackedValue {
  return typeof value === 'bigint' ? Number(value) : value
}

/** The digest of `bytes` in hexadecimal, by the name that Node's crypto gives its algorithm. */
function digestOf(algorithm: string, bytes: Uint8Array): string | undefined {
  if (algorithm === 'md5') return md5(bytes)
  if (algorithm === 'sha1') return sha1(bytes)
  const bits = /^sha(224|256|384|512)$/.exec(algorithm)?.[1]
  return bits === undefined ? undefined : sha2(bytes, Number(bits))
}

/** The bytes of a typed array as an ArrayBuffer of their own. */
function bufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer
}

/**
 * The JavaScript runtime of one resource on one side, set up like FiveM's: a
 * context of its own for the scripts of the resource, whose global scope they
 * share, with the natives, events, exports, timers and state bags of
 * js/citizen.js. It runs in QuickJS, on the host's WebAssembly, so that it
 * runs the same in Node and in a browser, and each tick runs the jobs of the
 * promises that scripts left.
 */
export class JavaScriptRuntime implements ResourceRuntime {
  readonly host: ScriptHost
  readonly #runtime: QuickJSRuntime
  readonly #vm: QuickJSContext
  readonly #ffi: ScriptFFI
  /** The functions that js/citizen.js gives the host. */
  #tick!: QuickJSHandle
  #event!: QuickJSHandle
  #callRef!: QuickJSHandle
  #duplicateRef!: QuickJSHandle
  #deleteRef!: QuickJSHandle
  #measure!: QuickJSHandle
  /** The functions that js/node.js gives the loader of ES modules, on servers. */
  #resolveImport: QuickJSHandle | undefined
  #builtinSource: QuickJSHandle | undefined
  /** The functions of SQL that node:sqlite defined, which SQLite calls as long as the runtime lives. */
  readonly #sqlFunctions: QuickJSHandle[] = []
  /** The connections of the database of the sockets of drivers, by the ids js/node.js has them by. */
  readonly #connections = new Map<number, DatabaseConnection>()
  #nextConnection = 1
  /**
   * How deep the host is in calls into the context, which re-enter it as scripts call exports
   * and events of others that call back. Jobs of promises run as the outermost call returns, as
   * V8 runs its microtasks once the stack is empty, and never in the middle of a script, such as
   * a module that is still evaluating.
   */
  #depth = 0
  /** How many times the host entered the context, which may have changed what its next tick does. */
  #entries = 0
  /**
   * When the next tick has something to do, by the clock of js/citizen.js, as the last tick
   * said, which holds while the host entered the context no more than `#idleEntries` times.
   */
  #nextDue = 0
  #idleEntries = -1
  /** Natives without an implementation that the scripts called, by hash. */
  readonly #unimplemented = new Set<bigint>()
  /** The natives that the scripts loaded, by the ids they call them by. */
  readonly #natives: unknown[] = []

  private constructor(
    runtime: QuickJSRuntime,
    vm: QuickJSContext,
    ffi: ScriptFFI,
    host: ScriptHost,
  ) {
    this.#runtime = runtime
    this.#vm = vm
    this.#ffi = ffi
    this.host = host
  }

  static create(module: QuickJSWASMModule, host: ScriptHost): JavaScriptRuntime {
    const runtime = module.newRuntime()
    runtime.setMaxStackSize(STACK_SIZE)
    runtime.setMemoryLimit(MEMORY_LIMIT)
    const vm = runtime.newContext()
    const script = new JavaScriptRuntime(runtime, vm, module.getFFI() as ScriptFFI, host)
    try {
      script.#init()
      return script
    } catch (error) {
      vm.dispose()
      runtime.dispose()
      throw error
    }
  }

  get lua(): LuaRuntime {
    throw new Error('A JavaScript runtime has no memory of Lua')
  }

  /**
   * Loads and runs a script file of the resource in the global scope of its
   * context, as FiveM does, with errors reported to the console. Returns
   * false if it failed to run. `path` is relative to the resource, or names
   * a file of another resource as @resource/file.
   */
  runFile(path: string, source: string | Uint8Array): boolean {
    const name = path.startsWith('@') ? path : `@${this.host.resource}/${path}`
    this.#entries++
    this.#depth++
    let result
    try {
      result = this.#evalScript(source, name)
    } finally {
      this.#depth--
    }
    if (result.error === undefined) {
      result.value.dispose()
      this.#runJobs()
      return true
    }
    this.#report(`Error loading script ${name} in resource ${this.host.resource}`, result.error)
    result.error.dispose()
    return false
  }

  evaluate(code: string): void {
    this.runFile(
      '@console',
      `Promise.resolve()
  .then(() => (0, eval)(${JSON.stringify(code)}))
  .then((value) => { if (value !== undefined) console.log(value) })
  .catch((error) => printError('console', error))`,
    )
  }

  /** Timers and ticks run as resume() does, by the clock of then, so nothing is taken here. */
  collect(): void {}

  /**
   * Runs the timers and the ticks that are due, then the jobs of promises. A tick with nothing
   * due does nothing, so the host skips it: until the time the last tick gave, as long as
   * nothing entered the context since and no job is pending.
   */
  resume(): void {
    const clock = this.host.clock() / 1000
    // A timer is due once now - last >= interval: the margin keeps rounding from skipping it.
    if (
      this.#entries === this.#idleEntries &&
      clock < this.#nextDue - 1e-6 &&
      !this.#runtime.hasPendingJob()
    ) {
      return
    }
    const now = this.#vm.newNumber(clock)
    let next: QuickJSHandle | undefined
    try {
      next = this.#call(this.#tick, 'tick', now)
    } finally {
      now.dispose()
    }
    const jobs = this.#runJobs()
    this.#nextDue = 0
    if (next !== undefined) {
      // Jobs that ran may have set timers, which the next tick then counts.
      if (jobs === 0 && this.#vm.typeof(next) === 'number') this.#nextDue = this.#vm.getNumber(next)
      next.dispose()
    }
    this.#idleEntries = this.#entries
  }

  /** Gives the listeners of an event its msgpack payload, with its source. */
  triggerEvent(name: string, payload: Uint8Array, source: string): void {
    const vm = this.#vm
    const handles = [vm.newString(name), vm.newArrayBuffer(bufferOf(payload)), vm.newString(source)]
    try {
      this.#call(this.#event, 'event', ...handles)
    } finally {
      for (const handle of handles) handle.dispose()
    }
    this.#runJobs()
  }

  /** Calls the function of the reference at `index` with arguments that msgpack packed, and gives its results packed. */
  callRef(index: number, args: Uint8Array): Uint8Array | null {
    const vm = this.#vm
    const handles = [vm.newNumber(index), vm.newArrayBuffer(bufferOf(args))]
    try {
      const result = this.#call(this.#callRef, 'call reference', ...handles)
      if (result === undefined) return null
      try {
        return this.#bytes(result)
      } finally {
        result.dispose()
      }
    } finally {
      for (const handle of handles) handle.dispose()
      this.#runJobs()
    }
  }

  /** Counts another holder of the reference at `index`, and gives the index it keeps. */
  duplicateRef(index: number): number {
    const handle = this.#vm.newNumber(index)
    try {
      const result = this.#call(this.#duplicateRef, 'system ref duplication', handle)
      if (result === undefined) return -1
      const kept = this.#vm.getNumber(result)
      result.dispose()
      return kept
    } finally {
      handle.dispose()
    }
  }

  /** Takes a holder of the reference at `index` away. */
  deleteRef(index: number): void {
    const handle = this.#vm.newNumber(index)
    try {
      this.#call(this.#deleteRef, 'system ref deletion', handle)?.dispose()
    } finally {
      handle.dispose()
    }
  }

  walkStack(): StackFrame[] {
    return []
  }

  measure(): RuntimeMeasure {
    const vm = this.#vm
    const counted = this.#call(this.#measure, 'measure')
    // The references that the collection let go of are deleted by jobs.
    this.#runJobs()
    const { ctx, rt, memory } = vm as unknown as ContextInternals
    const usage = memory.heapValueHandle(
      this.#ffi.QTS_RuntimeComputeMemoryUsage(rt.value, ctx.value),
    )
    try {
      // QuickJS cannot tell the size of its allocations as it makes them, but adds up what it uses.
      const { memory_used_size: heap, obj_count: objects } = vm.dump(usage) as Record<
        string,
        number
      >
      const counts = JSON.parse(vm.getString(counted!)) as Omit<RuntimeMeasure, 'heap' | 'objects'>
      return { heap: heap!, objects: objects!, ...counts }
    } finally {
      usage.dispose()
      counted?.dispose()
    }
  }

  deserialize(): LuaValue {
    throw new Error('A JavaScript runtime deserializes its objects itself')
  }

  trace(text: string): void {
    this.host.log('citizen-scripting-core', text)
  }

  diagnose(message: string): void {
    this.host.diagnose(message)
  }

  emitWarning(channel: string, message: string): void {
    this.host.warn(`[${channel}] ${message}`)
  }

  unimplemented(name: string, hash: bigint): void {
    if (this.#unimplemented.has(hash)) return
    this.#unimplemented.add(hash)
    this.host.diagnose(unimplementedDiagnosis(name))
  }

  close(): void {
    for (const handle of [
      this.#tick,
      this.#event,
      this.#callRef,
      this.#duplicateRef,
      this.#deleteRef,
      this.#measure,
      ...this.#sqlFunctions,
    ]) {
      handle.dispose()
    }
    this.#resolveImport?.dispose()
    this.#builtinSource?.dispose()
    // The database closes the connections of a resource that stops, rolling back their transactions.
    for (const connection of this.#connections.values()) connection.release()
    this.#connections.clear()
    const { ctx, module } = this.#vm as unknown as ContextInternals
    module.runtimes!.delete(ctx.value)
    this.#vm.dispose()
    this.#runtime.dispose()
  }

  #init(): void {
    const vm = this.#vm
    const { host } = this
    const bridge = vm.newObject()
    const define = (
      name: string,
      fn: (...args: QuickJSHandle[]) => QuickJSHandle | { error: QuickJSHandle } | void,
    ) => {
      const handle = vm.newFunction(name, fn)
      vm.setProp(bridge, name, handle)
      handle.dispose()
    }
    vm.setProp(bridge, 'server', host.natives.client ? vm.false : vm.true)
    vm.setProp(bridge, 'tracking', host.tracking === true ? vm.true : vm.false)
    const { ctx, memory, module } = vm as unknown as ContextInternals
    const runtimes = (module.runtimes ??= new Map())
    runtimes.set(ctx.value, this)
    module.invokeNative ??= (ctx, id, count) => runtimes.get(ctx)!.#invokeNative(id, count)
    const codec = memory.heapValueHandle(this.#ffi.QTS_NewCodec(ctx.value))
    vm.setProp(bridge, 'codec', codec)
    codec.dispose()
    define('trace', (text) => host.trace(vm.getString(text)))
    define('clock', () => vm.newNumber(host.clock() / 1000))
    define('wallClock', () => vm.newNumber(host.wallClock()))
    define('hasNative', (name) => (host.natives.find(vm.getString(name)) ? vm.true : vm.false))
    define('native', (name) => this.#loadNative(vm.getString(name)))
    define('invoke', (id, ...args) => this.#invoke(vm.getNumber(id), args))
    define('invokeFunctionReference', (ref, args) => {
      const results = host.invokeFunctionReference(vm.getString(ref), this.#bytes(args))
      if (results === undefined)
        throw new Error('Execution of function reference in script host failed: ')
      return results === null ? vm.null : vm.newArrayBuffer(bufferOf(results))
    })
    const pathOf = (path: QuickJSHandle) => normalizePath(vm.getString(path))
    define('readPath', (path) => {
      const bytes = host.files.read(pathOf(path))
      return bytes === undefined ? vm.undefined : vm.newArrayBuffer(bufferOf(bytes))
    })
    define('writePath', (path, data) => {
      host.files.write(pathOf(path), this.#bytes(data))
    })
    define('fileSize', (path) => {
      const size = host.files.size(pathOf(path))
      return size === undefined ? vm.undefined : vm.newNumber(size)
    })
    define('listDirectory', (path) => {
      const entries = host.files.list(pathOf(path))
      return entries === undefined
        ? vm.undefined
        : this.#write(entries.map(({ name }) => name) as unknown as DirectValue)
    })
    define('makeDirectory', (path) => host.files.makeDirectory(pathOf(path)))
    define('removePath', (path) => {
      host.files.remove(pathOf(path))
    })
    define('digest', (algorithm, bytes) => {
      const digest = digestOf(vm.getString(algorithm), this.#bytes(bytes))
      return digest === undefined ? vm.undefined : vm.newString(digest)
    })
    // Each socket of a driver is a connection of the database of its own, with its session and its
    // transactions, as MariaDB gives them, until the socket closes.
    define('openDatabase', () => {
      const client = host.database?.()
      if (client === undefined) return vm.undefined
      const id = this.#nextConnection++
      this.#connections.set(id, client.connection())
      return vm.newNumber(id)
    })
    define('closeDatabase', (id) => {
      const connection = this.#connections.get(vm.getNumber(id))
      this.#connections.delete(vm.getNumber(id))
      connection?.release()
    })
    define('runStatement', (id, sql, values) => {
      const connection = this.#connections.get(vm.getNumber(id))
      if (connection === undefined) throw new Error('The connection is closed')
      const given = JSON.parse(vm.getString(values)) as unknown[]
      try {
        return vm.newString(JSON.stringify(connection.statement(vm.getString(sql), given)))
      } catch (error) {
        const { message, errno, sqlState } = error as DatabaseError
        return vm.newString(JSON.stringify({ error: { message, errno, sqlState } }))
      }
    })
    define('statementBlocked', (id, sql) =>
      this.#connections.get(vm.getNumber(id))?.blocked(vm.getString(sql)) === true
        ? vm.true
        : vm.false,
    )
    define('evalModule', (path, source) =>
      this.#evalModule(vm.getString(path), vm.getString(source)),
    )
    /** What node:sqlite's calls give the context: { value } or { error }, packed. */
    const sqlite = (run: (sqlite: NonNullable<ScriptHost['sqlite']>) => PackedValue) => {
      let reply: PackedValue
      try {
        if (host.sqlite === undefined)
          throw new NodeSqliteError(
            'FiveRunner opens databases of node:sqlite only with its SQLite, sqlite3.wasm',
            14,
            'unable to open database file',
          )
        // A get that finds no row gives undefined, which msgpack has as nil.
        reply = { value: run(host.sqlite) ?? null }
      } catch (error) {
        if (!(error instanceof NodeSqliteError)) throw error
        reply = { error: { message: error.message, errcode: error.errcode, errstr: error.errstr } }
      }
      return vm.newArrayBuffer(bufferOf(pack(reply)))
    }
    define('sqliteOpen', (path, readOnly) =>
      sqlite((db) => db.open(vm.getString(path), vm.dump(readOnly) === true)),
    )
    define('sqliteClose', (id) => sqlite((db) => (db.close(vm.getNumber(id)), null)))
    define('sqliteTransaction', (id) => sqlite((db) => db.inTransaction(vm.getNumber(id))))
    define('sqliteExec', (id, sql) =>
      sqlite((db) => (db.exec(vm.getNumber(id), vm.getString(sql)), null)),
    )
    define('sqlitePrepare', (id, sql) =>
      sqlite((db) => db.prepare(vm.getNumber(id), vm.getString(sql))),
    )
    define('sqliteStatement', (id, mode, values) =>
      sqlite((db) => {
        const packed = unpackObject(this.#bytes(values))
        const bindings = packed.type === 'array' ? packed.items.map(bindingOf) : []
        return db.statement(
          vm.getNumber(id),
          vm.getString(mode) as StatementMode,
          bindings,
        ) as PackedValue
      }),
    )
    define('sqliteFunction', (id, name, deterministic, arity, fn) =>
      sqlite((db) => {
        const callback = fn.dup()
        this.#sqlFunctions.push(callback)
        db.defineFunction(
          vm.getNumber(id),
          vm.getString(name),
          vm.dump(deterministic) === true,
          vm.getNumber(arity),
          (args) => this.#callSqlFunction(callback, args),
        )
        return null
      }),
    )
    const references = vm.newString(`${host.resource}:${host.instanceId}:`)
    vm.setProp(bridge, 'references', references)
    references.dispose()
    const resourcePath = vm.newString(host.resourcePath)
    vm.setProp(bridge, 'resourcePath', resourcePath)
    resourcePath.dispose()
    vm.setProp(vm.global, '__fiverunner', bridge)
    try {
      this.#run(citizenSource, 'citizen:/scripting/js/citizen.js')
      if (!host.natives.client) this.#run(nodeSource, 'citizen:/scripting/js/node.js')
      this.#tick = vm.getProp(bridge, 'tick')
      this.#event = vm.getProp(bridge, 'event')
      this.#callRef = vm.getProp(bridge, 'callRef')
      this.#duplicateRef = vm.getProp(bridge, 'duplicateRef')
      this.#deleteRef = vm.getProp(bridge, 'deleteRef')
      this.#measure = vm.getProp(bridge, 'measure')
      if (!host.natives.client) {
        this.#resolveImport = vm.getProp(bridge, 'resolveImport')
        this.#builtinSource = vm.getProp(bridge, 'builtinSource')
        this.#runtime.setModuleLoader(
          (name) => this.#moduleSource(name),
          (base, request) => this.#resolveModule(base, request),
        )
      }
    } finally {
      bridge.dispose()
    }
    this.#run('delete globalThis.__fiverunner', 'citizen:/scripting/js/end.js')
  }

  /**
   * Evaluates the ES module of `path`, which require loads as Node 22 does, and gives its
   * namespace, or throws what it threw. A module that awaits at its top level is refused, as
   * Node refuses it with ERR_REQUIRE_ASYNC_MODULE.
   */
  #evalModule(path: string, source: string): QuickJSHandle | { error: QuickJSHandle } {
    const vm = this.#vm
    const result = vm.evalCode(source, path, { type: 'module' })
    if (result.error !== undefined) return { error: result.error }
    const state = vm.getPromiseState(result.value)
    if (state.type === 'fulfilled' && state.notAPromise === true) return state.value
    result.value.dispose()
    if (state.type === 'fulfilled') return state.value
    if (state.type === 'rejected') return { error: state.error }
    return {
      error: vm.newError({
        name: 'Error',
        message: `require() cannot be used on an ESM graph with top-level await. Use import() instead. From ${path}`,
      }),
    }
  }

  /** The name of the module that `request` imports from `base`: node:builtin, or the path of its file. */
  #resolveModule(base: string, request: string): string | { error: QuickJSHandle } {
    const vm = this.#vm
    const args = [vm.newString(request), vm.newString(base)]
    try {
      const result = vm.callFunction(this.#resolveImport!, vm.undefined, ...args)
      if (result.error !== undefined) return { error: result.error }
      const name = vm.getString(result.value)
      result.value.dispose()
      return name
    } finally {
      for (const handle of args) handle.dispose()
    }
  }

  /** The source of the module `name`, which #resolveModule gave. */
  #moduleSource(name: string): string | { error: Error } {
    const vm = this.#vm
    if (name.startsWith('node:')) {
      const handle = vm.newString(name.slice('node:'.length))
      try {
        const source = vm.unwrapResult(vm.callFunction(this.#builtinSource!, vm.undefined, handle))
        const text = vm.getString(source)
        source.dispose()
        return text
      } finally {
        handle.dispose()
      }
    }
    const bytes = this.host.files.read(normalizePath(name))
    return bytes === undefined
      ? { error: new Error(`Cannot find module '${name}'`) }
      : decoder.decode(bytes)
  }

  /** Calls a function of SQL that a script defined with node:sqlite, with what SQLite gave it. */
  #callSqlFunction(callback: QuickJSHandle, args: SqlValue[]): SqlValue {
    const vm = this.#vm
    const input = vm.newArrayBuffer(bufferOf(pack(args.map(packedOf))))
    this.#entries++
    try {
      const result = vm.unwrapResult(vm.callFunction(callback, vm.undefined, input))
      try {
        const value = bindingOf(unpackObject(this.#bytes(result)))
        if (typeof value === 'object' && value !== null && !(value instanceof Uint8Array)) {
          throw new Error('A function of SQL gave an object, which SQLite cannot hold')
        }
        return value
      } finally {
        result.dispose()
      }
    } finally {
      input.dispose()
    }
  }

  /** Runs one of FiveRunner's own scripts, which do not fail. */
  #run(source: string, name: string): void {
    this.#vm.unwrapResult(this.#evalScript(source, name)).dispose()
  }

  /**
   * Runs a script in the global scope of the context, as evalCode does with its type global,
   * from its bytecode, which it compiles the first time the process runs the script, unless
   * the host kept it.
   */
  #evalScript(source: string | Uint8Array, name: string): ScriptResult {
    const vm = this.#vm
    const { ctx, memory } = vm as unknown as ContextInternals
    const kept = source.length < STORED_SOURCE ? undefined : store
    const text = () => (typeof source === 'string' ? source : decoder.decode(source))
    const key = kept === undefined ? `${name}\0${text()}` : kept.key(name, source)
    let bytecode = scripts.get(key)
    if (bytecode === undefined) {
      bytecode = kept?.load(key)
      if (bytecode !== undefined) remember(key, bytecode)
    }
    if (bytecode === undefined) {
      const compiled = this.#resultOf(
        memory
          .newHeapCharPointer(text())
          .consume(({ value }) =>
            this.#ffi.QTS_CompileScript(ctx.value, value.ptr, value.strlen, name),
          ),
      )
      if (compiled.error !== undefined) return compiled
      bytecode = this.#bytes(compiled.value)
      compiled.value.dispose()
      remember(key, bytecode)
      kept?.save(key, bytecode)
    }
    const buffer = vm.newArrayBuffer(bytecode.buffer as ArrayBuffer)
    try {
      return this.#resultOf(
        this.#ffi.QTS_EvalScript(ctx.value, buffer.value as JSValueConstPointer),
      )
    } finally {
      buffer.dispose()
    }
  }

  /** The value or the exception that a call of the interface gave, as evalCode gives them. */
  #resultOf(pointer: JSValuePointer): ScriptResult {
    const internals = this.#vm as unknown as ContextInternals
    const { ctx, memory } = internals
    const ffi = this.#ffi
    const error = ffi.QTS_ResolveException(ctx.value, pointer)
    if (error) {
      ffi.QTS_FreeValuePointer(ctx.value, pointer)
      return internals.fail(memory.heapValueHandle(error))
    }
    return internals.success(memory.heapValueHandle(pointer))
  }

  /** What js/citizen.js needs of a native to load it: its id, the kinds of its arguments, and whether it gives an object. */
  #loadNative(name: string): QuickJSHandle {
    const vm = this.#vm
    const native = this.host.natives.find(name)
    if (native === undefined) return vm.null
    this.#natives.push(native.native)
    const array = vm.newArray()
    const id = vm.newNumber(this.#natives.length - 1)
    const kinds = vm.newString(native.kinds)
    vm.setProp(array, 0, id)
    vm.setProp(array, 1, kinds)
    vm.setProp(array, 2, native.object ? vm.true : vm.false)
    id.dispose()
    kinds.dispose()
    return array
  }

  /**
   * Runs a native with the arguments that native/quickjs.c left in its buffer, and leaves what the
   * script gets there. The native may run scripts that call others, which take the buffer meanwhile.
   */
  #invokeNative(id: number, count: number): void {
    let result: DirectValue | DirectValue[] | Error
    try {
      const results = this.host.natives.invokeDirectly(
        this,
        this.#natives[id],
        this.#nativeArguments(count),
      )
      result = results.length === 1 ? results[0] : results.length === 0 ? undefined : results
    } catch (error) {
      result = error instanceof Error ? error : new Error(String(error))
    }
    this.#writeNative(result, 0)
  }

  #nativeArguments(count: number): DirectValue[] {
    const { module } = this.#vm as unknown as ContextInternals
    let at = this.#ffi.QTS_NativeBuffer(0)
    const heap = module.HEAPU8
    const view = viewOf(heap)
    const values: DirectValue[] = []
    for (let i = 0; i < count; i++) {
      const tag = heap[at++]!
      switch (tag) {
        case Tag.null:
          values.push(null)
          break
        case Tag.false:
        case Tag.true:
          values.push(tag === Tag.true)
          break
        case Tag.number:
          values.push(view.getFloat64(at, true))
          at += 8
          break
        case Tag.text:
        case Tag.bytes: {
          const length = view.getUint32(at, true)
          at += 4
          const bytes = heap.subarray(at, at + length)
          values.push(tag === Tag.text ? decoder.decode(bytes) : bytes.slice())
          at += length
          break
        }
        default:
          values.push(undefined)
      }
    }
    return values
  }

  /** Writes a result of a native, or what it threw, in the buffer of its call from `at`, and gives where it ends. */
  #writeNative(value: DirectValue | DirectValue[] | Error, at: number): number {
    const { module } = this.#vm as unknown as ContextInternals
    const size =
      typeof value === 'string' ? value.length * 3 : value instanceof Uint8Array ? value.length : 8
    const start = this.#ffi.QTS_NativeBuffer(at + 5 + size) + at
    const heap = module.HEAPU8
    const tag = (tag: number) => {
      heap[start] = tag
      return at + 1
    }
    const counted = (kind: number, length: number) => {
      viewOf(heap).setUint32(start + 1, length, true)
      return tag(kind) + 4
    }
    switch (typeof value) {
      case 'undefined':
        return tag(Tag.undefined)
      case 'boolean':
        return tag(value ? Tag.true : Tag.false)
      case 'number':
        viewOf(heap).setFloat64(start + 1, value, true)
        return tag(Tag.number) + 8
      case 'string': {
        const { written } = encoder.encodeInto(value, heap.subarray(start + 5, start + 5 + size))
        return counted(Tag.text, written) + written
      }
      default:
        break
    }
    if (value === null) return tag(Tag.null)
    if (value instanceof Uint8Array) {
      heap.set(value, start + 5)
      return counted(Tag.bytes, value.length) + value.length
    }
    if (value instanceof Error) {
      return this.#writeNative(value.message, this.#writeNative(value.name, tag(Tag.error)))
    }
    let end = counted(Tag.array, (value as readonly DirectValue[]).length)
    for (const item of value as readonly DirectValue[]) end = this.#writeNative(item, end)
    return end
  }

  /** Runs a native with what a script passed, where some of it goes through handles, and gives what the script gets. */
  #invoke(id: number, args: QuickJSHandle[]): QuickJSHandle {
    const values = args.map((handle) => this.#read(handle))
    const results = this.host.natives.invokeDirectly(this, this.#natives[id], values)
    return this.#write(
      results.length === 1 ? results[0] : results.length === 0 ? undefined : results,
    )
  }

  #read(handle: QuickJSHandle): DirectValue {
    const vm = this.#vm
    switch (vm.typeof(handle)) {
      case 'number':
        return vm.getNumber(handle)
      case 'string':
        return vm.getString(handle)
      case 'object': {
        const bytes = this.#tryBytes(handle)
        return bytes ?? (vm.dump(handle) as DirectValue)
      }
      default:
        return vm.dump(handle) as DirectValue
    }
  }

  #write(value: DirectValue | DirectValue[]): QuickJSHandle {
    const vm = this.#vm
    if (value === undefined) return vm.undefined
    if (value === null) return vm.null
    switch (typeof value) {
      case 'number':
        return vm.newNumber(value)
      case 'string':
        return vm.newString(value)
      case 'boolean':
        return value ? vm.true : vm.false
      default:
        break
    }
    if (value instanceof Uint8Array) return vm.newArrayBuffer(bufferOf(value))
    const array = vm.newArray()
    ;(value as readonly DirectValue[]).forEach((item, index) => {
      const handle = this.#write(item)
      vm.setProp(array, index, handle)
      handle.dispose()
    })
    return array
  }

  /** The bytes of an ArrayBuffer of the context. */
  #bytes(handle: QuickJSHandle): Uint8Array {
    const lifetime = this.#vm.getArrayBuffer(handle)
    try {
      return lifetime.value.slice()
    } finally {
      lifetime.dispose()
    }
  }

  /** The bytes of a value, if it is an ArrayBuffer. */
  #tryBytes(handle: QuickJSHandle): Uint8Array | undefined {
    try {
      return this.#bytes(handle)
    } catch {
      return undefined
    }
  }

  /** Calls a function of js/citizen.js, and reports what it threw. */
  #call(fn: QuickJSHandle, routine: string, ...args: QuickJSHandle[]): QuickJSHandle | undefined {
    this.#entries++
    this.#depth++
    let result
    try {
      result = this.#vm.callFunction(fn, this.#vm.undefined, ...args)
    } finally {
      this.#depth--
    }
    if (result.error === undefined) return result.value
    this.#report(
      `Error running ${routine} function for resource ${this.host.resource}`,
      result.error,
    )
    result.error.dispose()
    return undefined
  }

  /**
   * Runs the jobs of the promises that scripts left, as V8 runs its microtasks, and gives how
   * many ran, if it knows.
   *
   * Not by QuickJSRuntime.executePendingJobs: it reads the context of the last job through a view
   * of the memory taken before the jobs ran, which a job that grows the memory detaches. It then
   * reads no context and makes a new one in the runtime, which nothing frees, and JS_FreeRuntime
   * aborts on it when the resource stops. Every job runs in the one context of the runtime, so
   * what the jobs gave is read in it.
   */
  #runJobs(): number | undefined {
    if (this.#depth > 0) return 0
    const { rt, module, memory } = this.#vm as unknown as ContextInternals
    const lastContext = module._malloc(4)
    this.#depth++
    let pointer: JSValuePointer
    try {
      pointer = this.#ffi.QTS_ExecutePendingJob(
        rt.value,
        -1,
        lastContext as JSContextPointerPointer,
      )
    } finally {
      this.#depth--
      module._free(lastContext)
    }
    const result = memory.heapValueHandle(pointer)
    if (this.#vm.typeof(result) === 'number') {
      const ran = this.#vm.getNumber(result)
      result.dispose()
      return ran
    }
    this.#report(`Error running a job of resource ${this.host.resource}`, result)
    result.dispose()
    return undefined
  }

  #report(where: string, error: QuickJSHandle): void {
    const dumped = this.#vm.dump(error) as { name?: string; message?: string; stack?: string }
    const message =
      typeof dumped === 'object' && dumped !== null
        ? `${dumped.name ?? 'Error'}: ${dumped.message ?? ''}\n${dumped.stack ?? ''}`
        : String(dumped)
    this.host.trace(`${where}: ${message}\n`)
  }
}
