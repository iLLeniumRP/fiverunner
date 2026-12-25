/*
 * FiveRunner's runtime of JavaScript resources, which runs in their QuickJS
 * contexts, before their scripts: the natives, which load as scripts first
 * name them, msgpack, function references, events, exports, timers, the
 * console and state bags, which behave as those of FiveM's JavaScript runtime
 * do, so that resources do not tell them apart.
 *
 * `host` has what the context gets of FiveRunner. The runtime gives it back
 * the functions that FiveRunner calls: tick, event and those of references.
 */
;(function (global, host) {
  'use strict'

  const EXT_VECTOR2 = 20
  const EXT_VECTOR3 = 21
  const EXT_VECTOR4 = 22
  const EXT_QUATERNION = 23
  const EXT_FUNCREF = 10
  const EXT_LOCALFUNCREF = 11
  const EXT_ENTITY = 41
  const EXT_PLAYER = 42

  const server = host.server

  /* Text. QuickJS has no TextEncoder or TextDecoder: native/quickjs.c has the codecs. */

  const { codec } = host
  const encodeText = (text) => new Uint8Array(codec.encodeText(text))
  const { decodeText } = codec

  global.TextEncoder = class TextEncoder {
    encoding = 'utf-8'
    encode(text = '') {
      return encodeText(String(text))
    }
  }

  global.TextDecoder = class TextDecoder {
    encoding = 'utf-8'
    decode(bytes) {
      if (bytes === undefined) return ''
      const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes
      return decodeText(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    }
  }

  /* Dates, by the wall clock of FiveRunner, which tests may set. */

  const MachineDate = Date
  MachineDate.now = () => host.wallClock()
  global.Date = new Proxy(MachineDate, {
    construct: (date, args, target) =>
      Reflect.construct(date, args.length === 0 ? [host.wallClock()] : args, target),
    apply: () => new MachineDate(host.wallClock()).toString(),
  })
  MachineDate.prototype.constructor = global.Date

  /*
   * Intl, which QuickJS lacks and resources read as they load, such as ox_core the time zone of
   * the server and ox_lib a format of dates. Dates of QuickJS are in UTC, so its time zone is UTC.
   *
   * shortcut: formats in English, in UTC or the zone of the date, with the fields that options
   * name; follow ECMA-402 for a resource that shows what it formats to tests.
   */
  if (global.Intl === undefined) {
    const MONTHS = [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ]
    const pad = (value) => String(value).padStart(2, '0')

    class DateTimeFormat {
      #locale
      #options
      constructor(locale, options = {}) {
        this.#locale = (Array.isArray(locale) ? locale[0] : locale) ?? 'en-US'
        this.#options = options
      }
      resolvedOptions() {
        return {
          locale: this.#locale,
          calendar: 'gregory',
          numberingSystem: 'latn',
          timeZone: this.#options.timeZone ?? 'UTC',
          ...this.#options,
        }
      }
      format(date = global.Date.now()) {
        const value = new MachineDate(date)
        const utc = (this.#options.timeZone ?? 'UTC').toUpperCase() === 'UTC'
        const get = (field) => value[`get${utc ? 'UTC' : ''}${field}`]()
        const { dateStyle, timeStyle } = this.#options
        const day = `${get('Date')} ${MONTHS[get('Month')]} ${get('FullYear')}`
        const time = `${pad(get('Hours'))}:${pad(get('Minutes'))}`
        if (dateStyle !== undefined && timeStyle !== undefined) return `${day} at ${time}`
        if (timeStyle !== undefined) return time
        if (dateStyle !== undefined) return day
        return `${pad(get('Date'))}/${pad(get('Month') + 1)}/${get('FullYear')}`
      }
      formatToParts(date) {
        return [{ type: 'literal', value: this.format(date) }]
      }
    }

    class NumberFormat {
      #options
      constructor(_locale, options = {}) {
        this.#options = options
      }
      resolvedOptions() {
        return { locale: 'en-US', numberingSystem: 'latn', ...this.#options }
      }
      format(number) {
        const { maximumFractionDigits, minimumFractionDigits } = this.#options
        const digits = maximumFractionDigits ?? minimumFractionDigits
        const text = digits === undefined ? String(number) : Number(number).toFixed(digits)
        const [whole, fraction] = text.split('.')
        const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
        return fraction === undefined ? grouped : `${grouped}.${fraction}`
      }
    }

    class Collator {
      compare(a, b) {
        return a < b ? -1 : a > b ? 1 : 0
      }
      resolvedOptions() {
        return { locale: 'en-US', usage: 'sort', sensitivity: 'variant' }
      }
    }

    // Intl's constructors also construct when called, as Intl.DateTimeFormat().resolvedOptions().
    const callable = (Class) =>
      new Proxy(Class, { apply: (target, _self, args) => new target(...args) })
    global.Intl = {
      DateTimeFormat: callable(DateTimeFormat),
      NumberFormat: callable(NumberFormat),
      Collator: callable(Collator),
      getCanonicalLocales: (locales) => (locales === undefined ? [] : [].concat(locales)),
    }
  }

  /* What V8 has of errors, which libraries read as they load. */

  /** A frame of a stack, as V8 gives them to Error.prepareStackTrace. */
  function callSite(line) {
    const [, name = null, file = null, row = 0, column = 0] =
      /^\s*at (?:(.*?) )?\(?(.*?)(?::(\d+))?(?::(\d+))?\)?$/.exec(line) ?? []
    return {
      getFileName: () => file,
      getLineNumber: () => Number(row),
      getColumnNumber: () => Number(column),
      getFunctionName: () => name,
      getMethodName: () => name,
      getTypeName: () => null,
      getThis: () => undefined,
      getFunction: () => undefined,
      getEvalOrigin: () => undefined,
      isNative: () => false,
      isToplevel: () => true,
      isEval: () => false,
      isConstructor: () => false,
      toString: () => line.trim().replace(/^at /, ''),
    }
  }

  Error.stackTraceLimit = 10
  Error.captureStackTrace = (object) => {
    const { stack = '' } = new Error()
    const prepare = Error.prepareStackTrace
    object.stack =
      typeof prepare === 'function'
        ? prepare(object, stack.split('\n').filter(Boolean).map(callSite))
        : stack
  }

  /* The natives, which are globals that load as scripts first name them. */

  /** The function of a native, as the natives of FiveM's JavaScript take and give values. */
  function loadNative(name) {
    const found = host.native(name)
    if (found === null) return undefined
    const [id, kinds, unpacksResult] = found
    const bits = (kind) => {
      let set = 0
      for (let i = 0; i < kinds.length; i++) if (kinds[i] === kind) set |= 1 << i
      return set
    }
    const invoke = (...args) => host.invoke(id, ...args)
    return codec.native(
      id,
      bits('f'),
      bits('o'),
      unpacksResult,
      referenceOf,
      binaryOf,
      extend,
      invoke,
    )
  }

  const prototype = Object.getPrototypeOf(global)
  const isNativeName = (key) => typeof key === 'string' && /^[A-Z_]/.test(key)
  Object.setPrototypeOf(
    global,
    new Proxy(prototype, {
      has(target, key) {
        if (key in target) return true
        return isNativeName(key) && host.hasNative(key)
      },
      get(target, key, receiver) {
        if (key in target || !isNativeName(key)) return Reflect.get(target, key, receiver)
        const native = loadNative(key)
        if (native !== undefined) global[key] = native
        return native
      },
    }),
  )

  /* msgpack, as msgpack-lite packs for FiveM's JavaScript runtime. */

  function unpack(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    return bytes.length === 0 ? undefined : codec.unpack(bytes, extend)
  }

  /** The value of an extension of `type`, or of binary data, which has none, in a buffer of its own. */
  function extend(type, buffer) {
    if (type !== undefined) return unpackExt(type, new Uint8Array(buffer))
    return global.Buffer === undefined ? buffer : global.Buffer.from(buffer)
  }

  /** The value of an extension, of those that FiveM's runtimes pack. */
  function unpackExt(type, body) {
    switch (type) {
      case EXT_FUNCREF:
      case EXT_LOCALFUNCREF:
        return proxyOfRef(decodeText(body))
      case EXT_VECTOR2:
      case EXT_VECTOR3:
      case EXT_VECTOR4:
      case EXT_QUATERNION: {
        const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
        const vector = []
        for (let i = 0; i + 4 <= body.length; i += 4) vector.push(view.getFloat32(i, true))
        return vector
      }
      case EXT_ENTITY:
        return global.Entity(NetworkGetEntityFromNetworkId(Number(decodeText(body))))
      case EXT_PLAYER:
        return global.Player(Number(decodeText(body)))
      default:
        return {}
    }
  }

  /** The bytes of a buffer or of a view of one, which msgpack packs as binary data, or undefined for other values. */
  function binaryOf(value) {
    if (value instanceof ArrayBuffer) return value
    if (!ArrayBuffer.isView(value)) return undefined
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
  }

  const referenceOf = (fn) => Citizen.makeRefFunction(fn)

  function pack(value) {
    return new Uint8Array(codec.pack(value, referenceOf, binaryOf))
  }

  global.msgpack_pack = pack
  global.msgpack_unpack = unpack

  /* The Citizen object. */

  const Citizen = {
    trace: host.trace,
    getTickCount: host.clock,
    getTimeZone: () => 'UTC',
    makeRefFunction,
    getRefFunction: (fn) => (typeof fn === 'function' ? makeRefFunction(fn) : null),
    canonicalizeRef,
    invokeFunctionReference: host.invokeFunctionReference,
    makeFunctionReference: (ref) => (args) => host.invokeFunctionReference(ref, args.buffer),
  }
  global.Citizen = Citizen

  /* The functions that other runtimes hold references to. */

  const references = new Map()
  let nextReference = 0

  function makeRefFunction(fn) {
    const index = nextReference++
    references.set(index, { fn, holders: 0, site: host.tracking ? siteOf() : '' })
    return canonicalizeRef(index)
  }

  /** How other runtimes name the reference at `index` of this one. */
  function canonicalizeRef(index) {
    return host.references + index
  }

  /** A function that calls the function of a reference of another runtime. */
  function proxyOfRef(ref) {
    const invoker = GetInvokingResource()
    DuplicateFunctionReference(ref)
    const proxy = function (...args) {
      let results = null
      try {
        const packed = host.invokeFunctionReference(ref, pack(args).buffer)
        results = packed === null ? null : unpack(packed)
      } catch {}
      if (results === null || results === undefined) {
        const resource = GetCurrentResourceName()
        let message = `Error in nested ref call for ${resource}. `
        if (invoker) {
          message += `${resource} tried to call a function reference in ${invoker} but the reference wasn't valid. `
          message +=
            GetResourceState(invoker) !== 'started'
              ? `And ${invoker} isn't started, was the resource restarted mid call?`
              : `(did ${invoker} restart recently?)`
        }
        throw new Error(message)
      }
      if (results.length === 0) return undefined
      if (results.length > 1) return results
      const [result] = results
      if (result && result.__cfx_async_retval) {
        return new Promise((resolve, reject) => {
          result.__cfx_async_retval((values, error) => {
            if (error !== null && error !== undefined) reject(error)
            else resolve(values.length === 1 ? values[0] : values.length === 0 ? undefined : values)
          })
        })
      }
      return result
    }
    held.register(proxy, ref)
    return proxy
  }

  /** Lets go of the references of proxies that were collected, as FiveM's runtime does. */
  const held = new FinalizationRegistry((ref) => DeleteFunctionReference(ref))

  host.callRef = (index, args) => {
    const reference = references.get(index)
    if (reference === undefined) {
      console.error('Invalid ref call attempt:', index)
      return pack([]).buffer
    }
    try {
      const result = reference.fn(...unpack(args))
      if (result instanceof Promise) {
        const later = (callback) => {
          result.then(
            (value) => callback?.([value], null),
            (error) =>
              callback?.(null, error?.message ? String(error.message) : String(error ?? '')),
          )
        }
        return pack([{ __cfx_async_retval: later }]).buffer
      }
      return pack([result]).buffer
    } catch (error) {
      printError('call ref', error)
      return pack(null).buffer
    }
  }

  host.duplicateRef = (index) => {
    const reference = references.get(index)
    if (reference === undefined) return -1
    reference.holders++
    return index
  }

  host.deleteRef = (index) => {
    const reference = references.get(index)
    if (reference !== undefined && --reference.holders <= 0) references.delete(index)
  }

  /* The console. */

  function formatValue(value) {
    if (value === null) return 'null'
    if (value === undefined) return 'undefined'
    if (value instanceof Error) return value.stack ? `${value}\n${value.stack}` : String(value)
    if (value instanceof Map) return `Map(${value.size}) ${formatValue([...value])}`
    if (value instanceof Set) return `Set(${value.size}) ${formatValue([...value])}`
    if (ArrayBuffer.isView(value)) return `${value.constructor.name}[ ${[...value].join(' ')} ]`
    if (typeof value === 'object') {
      const seen = new Set()
      return JSON.stringify(
        value,
        (_key, item) => {
          if (typeof item === 'object' && item !== null) {
            if (seen.has(item)) return undefined
            seen.add(item)
          }
          return item
        },
        2,
      )
    }
    return String(value)
  }

  /** What console.log writes, by the specifiers of its first argument, if it is a string. */
  function format(first, ...rest) {
    if (typeof first !== 'string') return [first, ...rest].map(formatValue).join(' ')
    let used = 0
    const text = first.replace(/%([sdifoOc%])/g, (whole, specifier) => {
      if (specifier === '%') return '%'
      if (used >= rest.length) return whole
      const value = rest[used++]
      switch (specifier) {
        case 'd':
        case 'i':
          return String(Math.trunc(Number(value)))
        case 'f':
          return String(Number(value))
        case 'c':
          return ''
        case 's':
          return typeof value === 'string' ? value : formatValue(value)
        default:
          return formatValue(value)
      }
    })
    return [text, ...rest.slice(used).map(formatValue)].join(' ')
  }

  const timers = new Map()
  const counters = new Map()
  const write = (text) => host.trace(`${text}\n`)
  const console = {
    log: (...args) => write(format(...args)),
    debug: (...args) => write(`Debug: ${format(...args)}`),
    info: (...args) => write(`Info: ${format(...args)}`),
    warn: (...args) => write(`^3Warning: ${format(...args)}^7`),
    error: (...args) => write(`^1Error: ${format(...args)}^7`),
    trace: (...args) => write(`Trace: ${format(...args)}\n${new Error().stack ?? ''}`),
    assert(condition, ...args) {
      if (!condition) console.error('Assertion failed:', ...args)
    },
    time: (label = 'default') => timers.set(label, host.clock()),
    timeEnd(label = 'default') {
      if (timers.has(label)) write(`${label}: ${host.clock() - timers.get(label)}ms`)
      timers.delete(label)
    },
    count(label = 'default') {
      counters.set(label, (counters.get(label) ?? 0) + 1)
      write(`${label}: ${counters.get(label)}`)
    },
    dir: (value) => write(formatValue(value)),
    group() {},
    groupCollapsed() {},
    groupEnd() {},
    table: (value) => write(formatValue(value)),
  }
  global.console = console

  function printError(where, error) {
    const stack = error?.stack ? `\n${error.stack}` : ''
    write(`^1SCRIPT ERROR in ${where}: ${error}^7${stack}`)
  }
  global.printError = printError

  /* Events. */

  const listeners = new Map()
  const rawListeners = new Map()
  const netSafe = new Set()

  const listenerOf = (table, name) => {
    let list = table.get(name)
    if (list === undefined) table.set(name, (list = []))
    return list
  }

  global.addEventListener = (name, callback, safe = false) => {
    if (safe) netSafe.add(name)
    RegisterResourceAsEventHandler(name)
    listenerOf(listeners, name).push(callback)
  }
  global.on = global.addEventListener
  global.AddEventHandler = global.addEventListener
  global.addNetEventListener = (name, callback) => global.addEventListener(name, callback, true)
  global.onNet = global.addNetEventListener
  global.addRawEventListener = (name, callback) => {
    RegisterResourceAsEventHandler(name)
    listenerOf(rawListeners, name).push(callback)
  }
  global.addRawEventHandler = global.addRawEventListener
  global.removeEventListener = (name, callback) => {
    const list = listeners.get(name)
    const index = list?.indexOf(callback) ?? -1
    if (index >= 0) list.splice(index, 1)
  }
  global.RemoveEventHandler = global.removeEventListener
  global.RegisterNetEvent = (name) => void netSafe.add(name)
  global.RegisterServerEvent = global.RegisterNetEvent
  global.setMaxEventListeners = () => {}
  global.setMaxRawEventListeners = () => {}

  global.emit = (name, ...args) => {
    const payload = pack(args)
    TriggerEventInternal(name, payload.buffer, payload.length)
  }
  global.TriggerEvent = global.emit

  if (server) {
    global.emitNet = (name, source, ...args) => {
      const payload = pack(args)
      TriggerClientEventInternal(name, source, payload.buffer, payload.length)
    }
    global.TriggerClientEvent = global.emitNet
    global.TriggerLatentClientEvent = (name, source, bps, ...args) => {
      const payload = pack(args)
      TriggerLatentClientEventInternal(name, source, payload.buffer, payload.length, bps)
    }
    const listOf = (count, item) => Array.from({ length: count }, (_, i) => item(i))
    global.getPlayerIdentifiers = (player) =>
      listOf(GetNumPlayerIdentifiers(player), (i) => GetPlayerIdentifier(player, i))
    global.getPlayerTokens = (player) =>
      listOf(GetNumPlayerTokens(player), (i) => GetPlayerToken(player, i))
    global.getPlayers = () => listOf(GetNumPlayerIndices(), (i) => GetPlayerFromIndex(i))
  } else {
    global.SendNUIMessage = (data) => SendNuiMessage(JSON.stringify(data))
    global.emitNet = (name, ...args) => {
      const payload = pack(args)
      TriggerServerEventInternal(name, payload.buffer, payload.length)
    }
    global.TriggerServerEvent = global.emitNet
    global.TriggerLatentServerEvent = (name, bps, ...args) => {
      const payload = pack(args)
      TriggerLatentServerEventInternal(name, payload.buffer, payload.length, bps)
    }
  }

  host.event = (name, payload, source) => {
    global.source = source
    if (source.startsWith('net')) {
      if ((listeners.get(name)?.length ?? 0) > 0 && !netSafe.has(name)) {
        console.error(`Event ${name} was not safe for net`)
        global.source = null
        return
      }
      global.source = parseInt(source.slice(4))
    } else if (server && source.startsWith('internal-net')) {
      global.source = parseInt(source.slice(13))
    }
    for (const listener of [...(rawListeners.get(name) ?? [])]) {
      try {
        listener(payload, source)
      } catch (error) {
        console.error('Unhandled error during running raw event listeners', error)
      }
    }
    const list = listeners.get(name)
    if (list === undefined || list.length === 0) {
      global.source = null
      return
    }
    const args = unpack(payload) ?? []
    if (!Array.isArray(args)) {
      global.source = null
      return
    }
    for (const listener of [...list]) {
      try {
        const result = listener.apply(null, args)
        if (result instanceof Promise) {
          result.catch((error) => console.error('Unhandled promise failure:', error))
        }
      } catch (error) {
        printError(`event \`${name}'`, error)
      }
    }
    global.source = null
  }

  /* Exports. */

  const exportedBy = {}
  const exportKey = server ? 'server_export' : 'export'
  const exportEvent = (resource, name) =>
    `__cfx_export_${resource === 'txAdmin' ? 'monitor' : resource}_${name}`

  global.addEventListener(`on${server ? 'Server' : 'Client'}ResourceStart`, (resource) => {
    if (resource !== GetCurrentResourceName()) return
    const count = GetNumResourceMetadata(resource, exportKey) || 0
    for (let i = 0; i < count; i++) {
      const name = GetResourceMetadata(resource, exportKey, i)
      global.addEventListener(exportEvent(resource, name), (give) => {
        if (global[name]) give(global[name])
      })
    }
  })
  global.addEventListener(`on${server ? 'Server' : 'Client'}ResourceStop`, (resource) => {
    exportedBy[resource] = {}
  })

  global.exports = new Proxy(() => {}, {
    get(_target, resource) {
      return new Proxy(
        {},
        {
          get(_exports, name) {
            const known = (exportedBy[resource] ??= {})
            if (!known[name]) {
              global.emit(exportEvent(resource, name), (fn) => {
                known[name] = fn
              })
              if (!known[name]) throw new Error(`No such export ${name} in resource ${resource}`)
            }
            return (...args) => {
              try {
                return known[name](...args)
              } catch {
                throw new Error(
                  `An error occurred while calling export ${name} of resource ${resource} - see above for details`,
                )
              }
            }
          },
          set() {
            throw new Error('cannot set values on an export resource')
          },
        },
      )
    },
    apply(_target, _this, args) {
      if (args.length !== 2) throw new Error('this needs 2 arguments')
      const [name, fn] = args
      global.addEventListener(exportEvent(GetCurrentResourceName(), name), (give) => give(fn))
    },
    set() {
      throw new Error('cannot set values on exports')
    },
  })

  /* State bags. */

  global.NewStateBag = (name) =>
    new Proxy(
      {},
      {
        get(_target, key) {
          if (key === 'set') {
            return (bagKey, value, replicated) => {
              const payload = pack(value)
              SetStateBagValue(name, bagKey, payload.buffer, payload.length, replicated)
            }
          }
          return GetStateBagValue(name, key)
        },
        set(_target, key, value) {
          const payload = pack(value)
          SetStateBagValue(name, key, payload.buffer, payload.length, server)
          return true
        },
      },
    )

  global.GlobalState = global.NewStateBag('global')

  const entityBag = (entity) => {
    if (server || NetworkGetEntityIsNetworked(entity)) {
      return `entity:${NetworkGetNetworkIdFromEntity(entity)}`
    }
    EnsureEntityStateBag(entity)
    return `localEntity:${entity}`
  }

  /** The object of an entity or a player, whose state is its state bag, which msgpack packs by its id. */
  const handleOf = (ext, id, bag) =>
    new Proxy(
      {},
      {
        get(_target, key) {
          if (key === '__ext') return ext
          if (key === '__pack') return () => String(id())
          return key === 'state' ? global.NewStateBag(bag()) : null
        },
        set() {
          throw new Error('Not allowed at this time.')
        },
      },
    )

  global.Entity = (entity) => {
    if (typeof entity !== 'number') return entity
    return handleOf(
      EXT_ENTITY,
      () => NetworkGetNetworkIdFromEntity(entity),
      () => {
        const bag = entityBag(entity)
        if (server) EnsureEntityStateBag(entity)
        return bag
      },
    )
  }

  global.Player = (player) => {
    if (typeof player !== 'number' && typeof player !== 'string') return player
    const id = Number(player)
    const serverId = () => (id === -1 ? GetPlayerServerId(PlayerId()) : id)
    return handleOf(
      EXT_PLAYER,
      () => id,
      () => `player:${serverId()}`,
    )
  }

  if (!server) global.LocalPlayer = global.Player(-1)

  /* NUI. */

  if (!server) {
    global.RegisterNuiCallback = (type, callback) => {
      RegisterNuiCallbackType(type)
      global.addEventListener(`__cfx_nui:${type}`, callback)
    }
    global.RegisterNUICallback = global.RegisterNuiCallback
  }

  /* Timers, by the clock of FiveRunner. */

  const pending = new Map()
  const tickers = new Map()
  let frames = []
  let nextTimer = 1
  let nextTicker = 1

  const delayOf = (delay) => Math.max(1, Math.min(2147483647, delay || 1)) | 0

  class Timeout {
    constructor(id) {
      this.id = id
    }
    ref() {
      return this
    }
    unref() {
      return this
    }
    hasRef() {
      return true
    }
    refresh() {
      const timer = pending.get(this.id)
      if (timer !== undefined) timer.last = host.clock()
      return this
    }
    [Symbol.toPrimitive]() {
      return this.id
    }
  }

  function schedule(callback, delay, args, once) {
    if (typeof callback !== 'function') {
      throw new TypeError(`Callback must be a function. Received ${callback}`)
    }
    const id = nextTimer++
    const timer = { callback, args, interval: delayOf(delay), last: host.clock(), once }
    if (host.tracking) timer.site = siteOf()
    pending.set(id, timer)
    return new Timeout(id)
  }

  function clearTimer(timer) {
    if (timer) pending.delete(typeof timer === 'object' ? timer.id : timer)
  }

  Object.assign(global, {
    setTimeout: (callback, delay, ...args) => schedule(callback, delay, args, true),
    setInterval: (callback, delay, ...args) => schedule(callback, delay, args, false),
    setImmediate: (callback, ...args) => schedule(callback, 0, args, true),
    clearTimeout: clearTimer,
    clearInterval: clearTimer,
    clearImmediate: clearTimer,
    queueMicrotask(callback) {
      Promise.resolve()
        .then(callback)
        .catch((error) => printError('microtask', error))
    },
    requestAnimationFrame: (callback) => void frames.push(callback),
    setTick(callback) {
      if (typeof callback !== 'function') {
        throw new TypeError(`Callback must be a function. Received ${callback}`)
      }
      const id = nextTicker++
      tickers.set(id, { callback, waiting: false })
      return id
    },
    clearTick: (id) => void tickers.delete(id),
  })

  /** Runs what is due at `now`, and gives when the next tick has something to do. */
  host.tick = (now) => {
    for (const [id, timer] of [...pending]) {
      if (now - timer.last < timer.interval || !pending.has(id)) continue
      timer.last = now
      if (timer.once) pending.delete(id)
      try {
        timer.callback(...timer.args)
      } catch (error) {
        printError('timer', error)
      }
    }
    for (const [id, ticker] of [...tickers]) {
      if (ticker.waiting || !tickers.has(id)) continue
      let result
      try {
        result = ticker.callback()
      } catch (error) {
        printError('ticker', error)
        continue
      }
      if (typeof result?.then === 'function') {
        ticker.waiting = true
        result
          .catch((error) => printError('ticker', error))
          .then(() => {
            ticker.waiting = false
          })
      }
    }
    const current = frames
    frames = []
    for (const frame of current) {
      try {
        frame()
      } catch (error) {
        printError('animationFrame', error)
      }
    }
    global.process?._tickCallback?.()
    // When the next tick has something to do: now while tickers or frames wait for it, else
    // when the first timer is due. What enters the context meanwhile may change it.
    if (frames.length > 0) return now
    for (const ticker of tickers.values()) if (!ticker.waiting) return now
    let next = Infinity
    for (const timer of pending.values()) next = Math.min(next, timer.last + timer.interval)
    return next
  }

  /* What the runner measures of the scripts of a resource. */

  /**
   * Has QuickJS collect cycles, which it does by itself once its allocations grew by half since it
   * last did: cycles that nothing holds make it, until the first of them is gone.
   */
  function collectGarbage() {
    const cycle = () => {
      const object = {}
      object.self = object
      return object
    }
    const first = new WeakRef(cycle())
    while (first.deref() !== undefined) for (let i = 0; i < 1000; i++) cycle()
  }

  host.measure = () => {
    collectGarbage()
    const count = (tables) => {
      let sum = 0
      for (const table of tables) for (const list of table.values()) sum += list.length
      return sum
    }
    const sites = new Map()
    const at = (kind, site) => {
      const key = `${kind} ${site}`
      if (!sites.has(key)) sites.set(key, { kind, site, count: 0, size: 0 })
      return sites.get(key)
    }
    if (host.tracking) {
      for (const [reference, { kind, site }] of tracked) {
        const collection = reference.deref()
        if (collection === undefined) {
          tracked.delete(reference)
          continue
        }
        const entry = at(kind, site)
        entry.count++
        entry.size += collection.size
      }
      for (const timer of pending.values()) {
        const entry = at(timer.once ? 'timeout' : 'interval', timer.site)
        entry.count++
        entry.size++
      }
      for (const { site } of references.values()) at('reference', site).count++
    }
    return JSON.stringify({
      timers: pending.size,
      ticks: tickers.size,
      references: references.size,
      handlers: count([listeners, rawListeners]),
      sites: [...sites.values()],
    })
  }

  /** The collections of the scripts, while the host tracks them, with where they were created. */
  const tracked = new Map()
  let purgeAt = 4096

  /** Where the scripts called what calls this: the first two frames that are theirs. */
  function siteOf() {
    const frames = []
    for (const line of new Error().stack.split('\n')) {
      if (line.includes('citizen:/') || !line.includes('(')) continue
      frames.push(line.trim().replace(/^at /, ''))
      if (frames.length === 2) break
    }
    return frames.join(' < ')
  }

  if (host.tracking) {
    for (const name of ['Map', 'Set']) {
      const Base = global[name]
      const Tracked = new Proxy(Base, {
        construct(target, args, newTarget) {
          const collection = Reflect.construct(target, args, newTarget)
          const site = siteOf()
          // Those of FiveRunner's own scripts are none of the resource.
          if (site === '') return collection
          tracked.set(new WeakRef(collection), { kind: name, site })
          if (tracked.size >= purgeAt) {
            for (const reference of tracked.keys()) {
              if (reference.deref() === undefined) tracked.delete(reference)
            }
            purgeAt = Math.max(4096, tracked.size * 2)
          }
          return collection
        },
      })
      Base.prototype.constructor = Tracked
      global[name] = Tracked
    }
  }

  global.global = global
})(globalThis, globalThis.__fiverunner)
