import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { NodeSqlite } from '../../src/core/db/nodesqlite.ts'
import { loadSqlite } from '../../src/core/db/sqlite.ts'
import type { DatabaseClient, DatabaseConnection } from '../../src/core/db/client.ts'
import { sqliteDatabase } from '../../src/core/engine/oxmysql.ts'
import { pack } from '../../src/core/engine/msgpack.ts'
import { clientOf, createProcess, runCommand, type TestProcess } from './helpers.ts'

const sqlite = WebAssembly.compile(
  readFileSync(
    new URL('../../node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm', import.meta.url),
  ),
)

/** Starts a resource of one server script of JavaScript. */
function start(process: TestProcess, source: string, name = 'js'): void {
  process
    .add(name, {
      'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.js'`,
      'main.js': source,
    })
    .start()
}

/** What a resource of one server script of JavaScript prints as it starts. */
function run(process: TestProcess, source: string): string[] {
  start(process, source)
  return printed(process)
}

function printed(process: TestProcess, name = 'js'): string[] {
  const prefix = `[script:${name}] `
  return process
    .take()
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length))
}

describe('Scripts of JavaScript', () => {
  it('run in a global scope that the scripts of their resource share', async () => {
    const server = await createProcess()
    server
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'
game 'gta5'
server_scripts { 'a.js', 'b.js' }`,
        'a.js': `var shared = 'var'
const lexical = 'const'
function hello() { return 'function' }`,
        'b.js': `console.log(shared, lexical, hello())`,
      })
      .start()
    expect(printed(server)).toEqual(['var const function'])
  })

  it('call natives by the names of their globals, with the values of JavaScript', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `console.log(GetCurrentResourceName(), IsDuplicityVersion(), GetConvar('missing', 'fallback'))
console.log(typeof GetCurrentResourceName, typeof NoSuchNative, GetHashKey('adder'))`,
      ),
    ).toEqual(['js true fallback', 'function undefined -1216765807'])
    expect(server.diagnostics).toEqual([])
  })

  it('format what the console prints, as FiveM does', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `console.log('%s is %d', 'one', 1, { a: [1, 2] })
console.info('info')
console.warn('warn')
console.error('error')
console.log(null, undefined, [1], new Map([[1, 2]]).size)`,
      ),
    ).toEqual([
      'one is 1 {',
      '  "a": [',
      '    1,',
      '    2',
      '  ]',
      '}',
      'Info: info',
      '^3Warning: warn^7',
      '^1Error: error^7',
      'null undefined [',
      '  1',
      '] 1',
    ])
  })

  it('wait with timers, by the clock of the process, and run the jobs of promises', async () => {
    const server = await createProcess()
    start(
      server,
      `const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
;(async () => {
  console.log('before')
  await delay(100)
  console.log('after', GetGameTimer())
})()
let ticks = 0
const tick = setTick(() => {
  if (++ticks === 2) {
    console.log('ticked twice')
    clearTick(tick)
  }
})
const every = setInterval(() => console.log('interval'), 50)
setTimeout(() => clearInterval(every), 120)`,
    )
    server.tickAt(10)
    server.tickAt(20)
    server.tickAt(60)
    server.tickAt(110)
    server.tickAt(130)
    server.tickAt(170)
    expect(server.take().filter((line) => line.startsWith('[script:js]'))).toEqual([
      '[script:js] before',
      '[script:js] ticked twice',
      '[script:js] interval',
      // The jobs of promises run once the timers of the tick did.
      '[script:js] interval',
      '[script:js] after 110',
    ])
  })

  it('run timers that events set between ticks that had nothing to run, on time', async () => {
    const server = await createProcess()
    start(
      server,
      `on('later', (ms) => setTimeout(() => console.log('later', GetGameTimer()), ms))
setTimeout(() => console.log('first', GetGameTimer()), 100)`,
    )
    server.tickAt(10)
    server.tickAt(20)
    server.manager.events.trigger('later', pack([15]))
    for (const time of [30, 35, 40, 90, 100]) server.tickAt(time)
    expect(printed(server)).toEqual(['later 35', 'first 100'])
  })

  it('report errors as FiveM does, without stopping what comes next', async () => {
    const server = await createProcess()
    start(
      server,
      `on('boom', () => { throw new Error('in a listener') })
on('boom', () => console.log('still here'))
emit('boom')`,
    )
    const lines = server.take().filter((line) => line.startsWith('[script:js]'))
    expect(lines[0]).toBe("[script:js] ^1SCRIPT ERROR in event `boom': Error: in a listener^7")
    expect(lines).toContain('[script:js] still here')
  })

  it('that fail to load say so', async () => {
    const server = await createProcess()
    start(server, `syntax error here`)
    expect(server.take().join('\n')).toContain('Failed to load script main.js.')
  })

  it('read dates by the wall clock of the process', async () => {
    const now = Date.UTC(2026, 9, 31, 22, 5, 7)
    const server = await createProcess({ wallClock: () => now })
    expect(
      run(
        server,
        `console.log(Date.now(), new Date().toISOString(), new Date(0).toISOString())
console.log(new Date() instanceof Date, new Date().constructor === Date, typeof Date())
console.log(new Date(2020, 1, 2).getFullYear(), Date.UTC(1970, 0, 2))`,
      ),
    ).toEqual([
      `${now} 2026-10-31T22:05:07.000Z 1970-01-01T00:00:00.000Z`,
      'true true string',
      '2020 86400000',
    ])
  })

  it('queue microtasks to run before timers, and report what they throw', async () => {
    const server = await createProcess()
    start(
      server,
      `setTimeout(() => console.log('timer'), 1)
queueMicrotask(() => console.log('microtask'))
queueMicrotask(() => { throw new Error('in a microtask') })
console.log('script')`,
    )
    server.tickAt(10)
    const lines = printed(server)
    expect(lines.slice(0, 3)).toEqual([
      'script',
      'microtask',
      '^1SCRIPT ERROR in microtask: Error: in a microtask^7',
    ])
    expect(lines.at(-1)).toBe('timer')
  })

  it('run the jobs of promises once the stack is empty, not in the events that scripts emit', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `on('ping', () => console.log('listener'))
Promise.resolve().then(() => console.log('job'))
emit('ping')
console.log('script')`,
      ),
    ).toEqual(['listener', 'script', 'job'])
  })

  it('have Intl, in English and in UTC', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `console.log(Intl.DateTimeFormat().resolvedOptions().timeZone)
console.log(new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short' }).format(Date.UTC(2026, 0, 1)))
console.log(new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(1234567.891))
console.log(['b', 'c', 'a'].sort(new Intl.Collator().compare).join())`,
      ),
    ).toEqual(['UTC', '1 January 2026 at 00:00', '1,234,567.89', 'a,b,c'])
  })

  it('stop after a job of a promise grew the memory of QuickJS', async () => {
    const server = await createProcess()
    const resource = server.add('js', {
      'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.js'`,
      'main.js': `Promise.resolve().then(() => {
  globalThis.kept = new Uint8Array(256 * 1024 * 1024)
  console.log('grew')
})`,
    })
    resource.start()
    resource.stop()
    expect(resource.runtimes).toHaveLength(0)
    expect(printed(server)).toEqual(['grew'])
  })
})

describe('Events of JavaScript', () => {
  it('reach Lua and come back, with their values', async () => {
    const server = await createProcess()
    server
      .add('lua', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.lua'`,
        'main.lua': `AddEventHandler('ping', function(number, text, list, map)
    print(number, text, #list, map.key, type(number))
    TriggerEvent('pong', { a = 1, b = { 2, 3 } }, 1.5, true)
end)`,
      })
      .start()
    start(
      server,
      `on('pong', (object, float, flag) => console.log(object.a, JSON.stringify(object.b), float, flag))
emit('ping', 42, 'text', [1, 2, 3], { key: 'value' })`,
    )
    expect(server.take().filter((line) => line.startsWith('[script:'))).toEqual([
      '[script:lua] 42\ttext\t3\tvalue\tnumber',
      '[script:js] 1 [2,3] 1.5 true',
    ])
  })

  it('go over the network, whose source is the player, to events that are safe for it', async () => {
    const test = await clientOf()
    test.server
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.js'`,
        'main.js': `onNet('safe', (value) => { console.log('safe', source, value); emitNet('answer', source, value * 2) })
on('unsafe', () => console.log('never'))`,
      })
      .start()
    test.client
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nclient_script 'main.js'`,
        'main.js': `onNet('answer', (value) => console.log('answer', value))
emitNet('safe', 21)
emitNet('unsafe')`,
      })
      .start()
    test.session.tick()
    test.server.tickAt(test.server.time + 10)
    test.session.tick()
    test.client.tickAt(test.client.time + 10)
    expect(printed(test.server)).toEqual([
      `safe ${test.player.netId} 21`,
      '^1Error: Event unsafe was not safe for net^7',
    ])
    expect(printed(test.client)).toEqual(['answer 42'])
  })
})

describe('Exports of JavaScript', () => {
  it('go both ways with Lua, with the functions they take', async () => {
    const server = await createProcess()
    server
      .add('lua', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.lua'`,
        'main.lua': `exports('double', function(n) return n * 2 end)
exports('call', function(fn, n) return fn(n) + 1 end)
AddEventHandler('fromJs', function()
    print(exports.js:triple(5), exports.js:callBack(function(n) return n * 10 end))
end)`,
      })
      .start()
    start(
      server,
      `exports('triple', (n) => n * 3)
exports('callBack', (fn) => fn(4))
console.log(exports.lua.double(21), exports.lua.call((n) => n * 100, 2))
emit('fromJs')
try { exports.lua.missing() } catch (error) { console.log(error.message) }`,
    )
    expect(server.take().filter((line) => line.startsWith('[script:'))).toEqual([
      '[script:js] 42 201',
      '[script:lua] 15\t40',
      '[script:js] No such export missing in resource lua',
    ])
  })

  it('pack values as msgpack-lite packs them for FiveM, and unpack them', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `const hex = (value) => Buffer.from(msgpack_pack(value)).toString('hex')
console.log([null, undefined, true, false, 0, 127, 128, -32, -33, 2 ** 31, 1.5, 10n].map(hex).join(' '))
console.log(hex('h\u00e9 \u{1f600} \\ud800'), hex([]), hex({ b: 1, a: [2] }), hex(new Uint8Array([1, 2]).subarray(1)))
console.log(hex({ __ext: 41, __pack: () => '7' }), hex(new Map([[1, 2]])), hex('x'.repeat(40)).slice(0, 6))
const unpack = (...bytes) => msgpack_unpack(new Uint8Array(bytes))
console.log(unpack(0x82, 0xa1, 0x61, 0xcd, 1, 0, 1, 0xd1, 0xff, 0xfe), unpack(0xcf, 0, 0, 1, 0, 0, 0, 0, 0))
console.log(unpack(0xca, 0x3f, 0x80, 0, 0), unpack(0xd3, ...Array(8).fill(255)), unpack(0xc7, 1, 99, 0))
console.log([...unpack(0xa3, 0x80, 0xc3, 0xa9)].map((char) => char.codePointAt(0).toString(16)).join(' '))
console.log(Buffer.isBuffer(unpack(0xc4, 1, 5)), unpack(0xc4, 1, 5)[0])
for (const bytes of [[0xc1], [0x92, 1], [0xa5, 0x61], [0xcd, 1]]) {
  try { unpack(...bytes); console.log('no error') } catch (error) { console.log(error.name, error.message) }
}
const loop = []
loop.push(loop)
try { msgpack_pack(loop) } catch (error) { console.log(error.message) }
try { msgpack_pack({ get a() { throw new Error('getter') } }) } catch (error) { console.log(error.message) }`,
      ),
    ).toEqual([
      'c0 c0 c3 c2 00 7f d200000080 e0 d2ffffffdf cb41e0000000000000 cb3ff8000000000000 0a',
      'ac68c3a920f09f988020eda080 90 82a16201a1619102 c40102',
      'c7012937 80 d92878',
      '{',
      '  "1": -2,',
      '  "a": 256',
      '} 1099511627776',
      '1 -1 {}',
      '80 e9',
      'true 5',
      'Error Invalid msgpack type: 0xc1',
      'RangeError out of bound',
      'RangeError invalid code point',
      'RangeError out of bound',
      'stack overflow',
      'getter',
    ])
  })

  it('that are async give Lua what they resolve to', async () => {
    const server = await createProcess()
    server
      .add('lua', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.lua'`,
        'main.lua': `AddEventHandler('go', function()
    CreateThread(function() print('async', exports.js:later(20)) end)
end)`,
      })
      .start()
    start(
      server,
      `exports('later', (n) => new Promise((resolve) => setTimeout(() => resolve(n + 1), 10)))
setTimeout(() => emit('go'), 1)`,
    )
    server.tickAt(10)
    server.tickAt(20)
    server.tickAt(40)
    server.tickAt(60)
    expect(server.take()).toContain('[script:lua] async\t21')
  })
})

describe('State bags of JavaScript', () => {
  it('read and write what Lua reads and writes', async () => {
    const server = await createProcess()
    server
      .add('lua', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.lua'`,
        'main.lua': `AddEventHandler('look', function() print(GlobalState.fromJs) GlobalState.fromLua = 'lua' end)`,
      })
      .start()
    start(
      server,
      `GlobalState.fromJs = 'js'
emit('look')
console.log(GlobalState.fromLua, GlobalState.missing)`,
    )
    expect(server.take().filter((line) => line.startsWith('[script:'))).toEqual([
      '[script:lua] js',
      '[script:js] lua null',
    ])
  })

  it('take the bytes of typed arrays, as ox_lib sets them', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `for (const value of [0, 'text']) {
  const packed = msgpack_pack(value)
  SetStateBagValue('global', 'packed', packed, packed.length, true)
  console.log(GlobalState.packed)
}
const padded = new Uint8Array([9, 7, 9])
SetStateBagValue('global', 'packed', padded.subarray(1, 2), 1, true)
console.log(GlobalState.packed)`,
      ),
    ).toEqual(['0', 'text', '7'])
  })
})

describe('Natives of JavaScript', () => {
  it('stay what global variables of their names are, which FiveM has natives as', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `var GetConvar = globalThis.GetConvar || (() => 'fallback')
var GetConvarInt
var Missing = globalThis.Missing || (() => 'fallback')
function GetHashKey() { return 'own' }
console.log(GetConvar('missing', 'native'), GetConvarInt('missing', 3), Missing(), GetHashKey('a'))`,
      ),
    ).toEqual(['native 3 fallback own'])
  })

  it('take objects whose getters call natives, arrays, and texts that end at NUL', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `on('told', (...values) => console.log(JSON.stringify(values)))
emit('told', { get resource() { return GetCurrentResourceName() }, list: [1, -0.5, null], 'ü': true }, 2)
SetConvar('text', 'be' + String.fromCharCode(0) + 'hind')
console.log(GetConvar('text', ''), GetConvarInt('missing', 3), GetConvar('missing', 'ü€😀'))
console.log(GetConvar('missing', ['a', 'b']))
console.log(JSON.stringify(GetEntityCoords(12345)))`,
      ),
    ).toEqual([
      '[{"resource":"js","list":[1,-0.5,null],"ü":true},2]',
      'be 3 ü€😀',
      'a,b',
      '[0,0,0]',
    ])
  })
})

describe('Consoles of JavaScript', () => {
  it('run code in the global scope of a resource, and print what it gives', async () => {
    const server = await createProcess()
    const resource = server.add('js', {
      'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.js'`,
      'main.js': `const balance = 5`,
    })
    resource.start()
    const [runtime] = resource.runtimes
    const evaluate = (code: string) => resource.enter(() => runtime!.evaluate(code), runtime!)
    evaluate('balance + 1')
    evaluate('Promise.resolve(balance * 2)')
    evaluate('undefined')
    evaluate('balance.nope.nope')
    const lines = printed(server)
    expect(lines.slice(0, 2)).toEqual(['6', '10'])
    expect(lines[2]).toContain('SCRIPT ERROR in console: TypeError')
  })
})

describe('A resource of both languages', () => {
  it('has a runtime for each, which stop together', async () => {
    const server = await createProcess()
    const resource = server.add('both', {
      'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_scripts { 'a.lua', 'b.js' }`,
      'a.lua': `print('lua')\nAddEventHandler('onResourceStop', function() print('lua stops') end)`,
      'b.js': `console.log('js')\non('onResourceStop', () => console.log('js stops'))`,
    })
    resource.start()
    expect(resource.runtimes).toHaveLength(2)
    resource.stop()
    expect(resource.runtimes).toHaveLength(0)
    expect(printed(server, 'both')).toEqual(['lua', 'js', 'lua stops', 'js stops'])
  })
})

describe('Node on servers', () => {
  it('requires what resources carry, and its own modules', async () => {
    const server = await createProcess()
    server
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.js'`,
        'main.js': `const one = require('./lib/one')
console.log(one.name, one.two(), require('./lib/one') === one)
console.log(require('./data.json').key, require('pkg'), require('dir'))
console.log(typeof require('node:path').join, typeof require('fs').readFileSync)
console.log(module.exports !== undefined, __filename, __dirname)
try { require('missing') } catch (error) { console.log(error.code, error.message) }`,
        'lib/one.js': `exports.name = __filename
exports.two = () => require('./two')`,
        'lib/two.js': `module.exports = 'two'`,
        'data.json': `{ "key": "value" }`,
        'node_modules/pkg/package.json': `{ "main": "lib/entry" }`,
        'node_modules/pkg/lib/entry.js': `module.exports = 'package'`,
        'node_modules/dir/index.js': `module.exports = 'directory'`,
      })
      .start()
    expect(printed(server)).toEqual([
      'resources/js/lib/one.js two true',
      'value package directory',
      'function function',
      'true resources/js/index.js resources/js',
      "MODULE_NOT_FOUND Cannot find module 'missing'",
    ])
  })

  it('has Buffer, as Node gives it', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `const text = Buffer.from('héllo')
console.log(text.length, text.toString('hex'), text.toString('base64'), text.toString('ascii'))
console.log(Buffer.from('aGk=', 'base64').toString(), Buffer.from('6869', 'hex').toString(), Buffer('hi').toString())
console.log(Buffer.concat([Buffer.from('a'), Buffer.from('b')]).toString(), Buffer.concat([Buffer.from('ab'), Buffer.from('c')], 1).toString())
const number = Buffer.alloc(8)
number.writeUInt16LE(513, 0)
number.writeUint32BE(1, 4)
console.log(Array.from(number).join(), number.readUInt8(1), number.readInt32BE(4), Buffer.isBuffer(number))
console.log(Buffer.alloc(5, 'ab').toString(), text.indexOf('llo'), text.includes('x'), text.indexOf(108), text.slice(1, 3).length)
console.log(Buffer.from('a').equals(Buffer.from('a')), Buffer.compare(Buffer.from('a'), Buffer.from('b')), JSON.stringify(Buffer.from([1])))
console.log(Buffer.alloc(70000, 'a').toString('latin1').length)`,
      ),
    ).toEqual([
      '6 68c3a96c6c6f aMOpbGxv hC)llo',
      'hi hi hi',
      'ab a',
      '1,2,0,0,0,0,0,1 2 1 true',
      'ababa 3 false 3 2',
      'true -1 {"type":"Buffer","data":[1]}',
      '70000',
    ])
  })

  it('keeps Buffer working for scripts that declare TextEncoder and TextDecoder of their own', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `var TextEncoder = class { encode() { return 'not bytes' } }
var TextDecoder = class { decode() { return 'not text' } }
console.log(Buffer.from('héllo').toString('hex'), Buffer.from([104, 105]).toString())`,
      ),
    ).toEqual(['68c3a96c6c6f hi'])
  })

  it('requires ES modules as Node 22 does, with the builtins and the files they import', async () => {
    const server = await createProcess()
    server
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.js'`,
        'main.js': `const esm = require('./lib/esm.mjs')
console.log(esm.default, esm.named, typeof esm.join, require('./lib/esm.mjs') === esm)
console.log(require('typed').kind, require('./lib/detected').detected)
require('./lib/dynamic.mjs').later.then((value) => console.log('dynamic', value))
try { require('./lib/awaits.mjs') } catch (error) { console.log(error.message) }`,
        'lib/esm.mjs': `import { join } from 'node:path'
import fs from 'fs'
import { two } from './two.mjs'
export const named = two + ' ' + typeof fs.readFileSync
export { join }
export default 'default'`,
        'lib/two.mjs': `export const two = 'two'`,
        'lib/detected.js': `export const detected = 'detected'`,
        'lib/dynamic.mjs': `export const later = import('./two.mjs').then((module) => module.two)`,
        'lib/awaits.mjs': `await Promise.resolve()\nexport const never = true`,
        'node_modules/typed/package.json': `{ "type": "module", "main": "index.js" }`,
        'node_modules/typed/index.js': `export const kind = 'package of modules'`,
      })
      .start()
    expect(printed(server)).toEqual([
      'default two function function true',
      'package of modules detected',
      'require() cannot be used on an ESM graph with top-level await. Use import() instead. From resources/js/lib/awaits.mjs',
      'dynamic two',
    ])
  })

  it('evaluates ES modules that emit events while they import themselves', async () => {
    const server = await createProcess()
    server
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.js'`,
        'main.js': `on('ping', () => console.log('listener'))
console.log(require('./self.mjs').value)`,
        'self.mjs': `import('./self.mjs').then((module) => console.log('imported', module.value))
emit('ping')
export const value = 'evaluated'`,
      })
      .start()
    expect(printed(server)).toEqual(['listener', 'evaluated', 'imported evaluated'])
  })

  it('has the methods of Node 22 in http and https', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `const { METHODS } = require('http')
console.log(METHODS.length, METHODS.includes('GET'), METHODS.includes('PATCH'), require('https').METHODS === METHODS)`,
      ),
    ).toEqual(['35 true true true'])
  })

  it('has events and streams, for classes old and new', async () => {
    const server = await createProcess()
    expect(
      run(
        server,
        `const EventEmitter = require('events')
const { Readable, Transform, Writable } = require('stream')
function Old() { EventEmitter.call(this) }
require('util').inherits(Old, EventEmitter)
const old = new Old()
old.once('one', (value) => console.log('once', value))
old.on('two', (value) => console.log('on', value))
console.log(old.emit('one', 1), old.emit('one', 2), old.emit('two', 3), old.listenerCount('two'))
class New extends EventEmitter {}
try { new New().emit('error', new Error('unhandled')) } catch (error) { console.log(error.message) }
const chunks = []
const out = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk.toString()); done() } })
const upper = new Transform({ transform(chunk, _encoding, done) { done(null, chunk.toString().toUpperCase()) } })
out.on('finish', () => console.log(chunks.join()))
const source = new Readable()
source.pipe(upper).pipe(out)
source.push('a')
source.push('b')
source.push(null)`,
      ),
    ).toEqual(['once 1', 'on 3', 'true false true 1', 'unhandled', 'A,B'])
  })

  it('reads and writes the files of the process', async () => {
    const server = await createProcess()
    start(
      server,
      `const fs = require('fs')
const path = require('path')
const root = path.join(GetResourcePath(GetCurrentResourceName()), 'out')
fs.mkdirSync(root, { recursive: true })
const file = path.join(root, 'file.txt')
fs.writeFileSync(file, 'one')
fs.appendFileSync(file, ' two')
console.log(fs.readFileSync(file, 'utf8'), fs.readFileSync(file).length, fs.existsSync(file), fs.existsSync(file + 'x'))
console.log(fs.readdirSync(root).join(), fs.statSync(root).isDirectory(), fs.statSync(file).size)
try { fs.readFileSync(file + 'x') } catch (error) { console.log(error.code) }
fs.promises.readFile(file, 'utf8').then((text) => console.log('promise', text))
fs.readFile(file, 'utf8', (error, text) => console.log('callback', error, text))`,
    )
    expect(printed(server)).toEqual([
      'one two 7 true false',
      'file.txt true 7',
      'ENOENT',
      'promise one two',
      'callback null one two',
    ])
  })

  it('hashes as its crypto does', async () => {
    const server = await createProcess()
    const hashes = ['md5', 'sha1', 'sha256', 'sha512']
    expect(
      run(
        server,
        `const crypto = require('crypto')
for (const name of ${JSON.stringify(hashes)}) {
  console.log(crypto.createHash(name).update('ab').update('c').digest('hex'))
  console.log(crypto.createHmac(name, 'key').update('abc').digest('base64'))
}
console.log(crypto.createHmac('sha256', 'k'.repeat(100)).update('abc').digest('hex'))
try { crypto.createHash('sha0') } catch (error) { console.log(error.message) }
console.log(crypto.randomBytes(4).length, crypto.randomUUID().length)`,
      ),
    ).toEqual([
      ...hashes.flatMap((name) => [
        createHash(name).update('abc').digest('hex'),
        createHmac(name, 'key').update('abc').digest('base64'),
      ]),
      createHmac('sha256', 'k'.repeat(100)).update('abc').digest('hex'),
      'Digest method not supported',
      '4 36',
    ])
  })

  it('stops at what reaches the machine', async () => {
    const server = await createProcess()
    start(
      server,
      `const socket = require('net').connect(6379, 'localhost')
socket.on('error', (error) => console.log(error.code))
try { require('http').request('http://localhost') } catch (error) { console.log(error.message) }`,
    )
    server.tickAt(10)
    expect(printed(server)).toEqual([
      'FiveRunner does not run http.request for JavaScript resources',
      'ECONNREFUSED',
    ])
  })

  it('opens databases of node:sqlite, which connections to the same path share', async () => {
    const server = await createProcess({
      nodeSqlite: new NodeSqlite(await loadSqlite(await sqlite)),
    })
    expect(
      run(
        server,
        `const { DatabaseSync } = require('node:sqlite')
const one = new DatabaseSync('data.db')
one.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, data BLOB)')
const insert = one.prepare('INSERT INTO t (name, data) VALUES (?, ?)')
console.log(JSON.stringify(insert.run('a', new Uint8Array([1, 2]))), JSON.stringify(insert.run('b', null)))
const two = new DatabaseSync('data.db')
const row = two.prepare('SELECT * FROM t WHERE name = $name').get({ $name: 'a' })
console.log(row.id, row.name, row.data instanceof Uint8Array, Array.from(row.data).join())
console.log(two.prepare('SELECT id FROM t WHERE name = :name').get({ name: 'b' }).id, two.prepare('SELECT id FROM t WHERE name = @name').all({ '@name': 'b' }).length)
console.log(two.prepare('SELECT * FROM t WHERE name = ?').get('c'), JSON.stringify(two.prepare('SELECT name FROM t ORDER BY id').all()))
const memory = new DatabaseSync(':memory:')
try { memory.prepare('SELECT * FROM t') } catch (error) { console.log(error.code, error.errcode, error.message) }
two.function('twice', { deterministic: true }, (value) => value * 2)
console.log(two.prepare('SELECT twice(id) AS v FROM t WHERE id = 2').get().v)
const reader = new DatabaseSync('data.db', { readOnly: true })
console.log(reader.prepare('SELECT COUNT(*) AS n FROM t').get().n)
try { reader.prepare('DELETE FROM t') } catch (error) { console.log(error.code, error.errcode, error.message) }`,
      ),
    ).toEqual([
      '{"changes":1,"lastInsertRowid":1} {"changes":1,"lastInsertRowid":2}',
      '1 a true 1,2',
      '2 1',
      'undefined [{"name":"a"},{"name":"b"}]',
      'ERR_SQLITE_ERROR 1 no such table: t',
      '4',
      '2',
      'ERR_SQLITE_ERROR 8 attempt to write a readonly database',
    ])
  })

  it('is on no client', async () => {
    const test = await clientOf()
    test.client
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nclient_script 'main.js'`,
        'main.js': `console.log(typeof require, typeof Buffer, typeof process, typeof module)`,
      })
      .start()
    expect(printed(test.client)).toEqual(['undefined undefined undefined undefined'])
  })
})

describe('The port of MySQL', () => {
  /**
   * What a resource prints that speaks the client end of the protocol of MySQL, with `talk` as its
   * conversation, while the server ticks every 50 ms until `until`, after `beside` runs on the
   * database, once it is open, with the time of the tick.
   */
  async function talk(
    conversation: string,
    connectionString: string,
    until = 3000,
    beside?: (database: DatabaseClient, time: number) => void,
  ): Promise<string[]> {
    const opened: Promise<DatabaseClient>[] = []
    let database: DatabaseClient | undefined
    const open = sqliteDatabase(await sqlite)
    const server = await createProcess({
      database: (options) => {
        const promise = open(options)
        opened.push(promise)
        return promise
      },
    })
    runCommand(
      server.manager,
      `set mysql_connection_string "${connectionString}"`,
      'system.console',
    )
    server
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.js'`,
        'main.js': `const net = require('net')
const { once } = require('events')
const packet = (sequence, ...parts) => {
  const payload = Buffer.concat(parts.map((part) => Buffer.from(part)))
  const header = Buffer.alloc(4)
  header.writeUInt16LE(payload.length)
  header[3] = sequence
  return Buffer.concat([header, payload])
}
const payloads = (data) => {
  const list = []
  for (let at = 0; at < data.length; at += 4 + data.readUInt16LE(at)) {
    list.push(data.subarray(at + 4, at + 4 + data.readUInt16LE(at)))
  }
  return list
}
const answer = async (socket) => payloads((await once(socket, 'data'))[0])
const ask = async (socket, data) => {
  socket.write(data)
  return answer(socket)
}
const collect = (socket, count) =>
  new Promise((resolve) => {
    const list = []
    const take = (data) => {
      list.push(...payloads(data))
      if (list.length < count) return
      socket.off('data', take)
      resolve(list)
    }
    socket.on('data', take)
  })
const connect = async () => {
  const socket = net.connect(3306, '127.0.0.1')
  await answer(socket)
  await ask(socket, packet(1, Buffer.alloc(40)))
  return socket
}
;(async () => {
  try {
    ${conversation}
  } catch (error) {
    console.log(error.stack)
  }
})()`,
      })
      .start()
    for (let time = 50; time < until; time += 50) {
      for (const result of await Promise.allSettled(opened.splice(0))) {
        if (result.status === 'fulfilled') database = result.value
      }
      if (database !== undefined) beside?.(database, time)
      server.tickAt(time)
    }
    return printed(server)
  }

  it("answers with FiveRunner's database, in text and in binary rows", async () => {
    const lines = await talk(
      `const socket = net.connect(3306, '127.0.0.1')
const [greeting] = await answer(socket)
console.log(greeting[0], greeting.subarray(1, greeting.indexOf(0, 1)).toString())
console.log((await ask(socket, packet(1, Buffer.alloc(40))))[0][0])
console.log((await ask(socket, packet(0, [3], 'CREATE TABLE app (id INT, name TEXT, born DATETIME, price DECIMAL(5,2), ok TINYINT(1))')))[0][0])
console.log((await ask(socket, packet(0, [3], "INSERT INTO app VALUES (7, 'seven', '2000-01-02 03:04:05', 1.5, 1), (8, NULL, NULL, NULL, NULL)")))[0][1])
const text = await ask(socket, packet(0, [3], 'SELECT id, name, born, price, ok FROM app ORDER BY id'))
console.log(text[0][0], text.length, text[1][text[1].length - 6], text[7].toString('latin1'), Array.from(text[8]).join())
const [failed] = await ask(socket, packet(0, [3], 'SELECT * FROM missing'))
console.log(failed[0], failed.readUInt16LE(1))
const [prepared] = await ask(socket, packet(0, [0x16], 'SELECT id, name, born, price, ok, TIME("26:03:04") AS time, 0.5e0 AS half FROM app WHERE id = ?'))
console.log(prepared.readUInt16LE(7))
const execute = [[0x17], prepared.subarray(1, 5), [0, 1, 0, 0, 0], [0, 1, 3, 0, 7, 0, 0, 0]]
const binary = await ask(socket, packet(0, ...execute))
console.log(binary[0][0], binary.length, Array.from(binary[9]).join())`,
      'mysql://root:secret@localhost/app',
    )
    expect(lines).toEqual([
      '10 11.4.0-MariaDB-FiveRunner',
      '0',
      '0',
      '2',
      // Of the column of the int, 3 is the type. Rows of text have text, and 251 for null.
      '5 10 3 \x017\x05seven\x132000-01-02 03:04:05\x041.50\x011 1,56,251,251,251,251',
      '255 1146',
      '1',
      `7 11 ${[
        '0,0,0', // The head of a row, and no nulls among its 7 columns.
        '7,0,0,0', // INT
        '5,115,101,118,101,110', // TEXT
        '7,208,7,1,2,3,4,5', // DATETIME
        '4,49,46,53,48', // DECIMAL
        '1', // TINYINT
        '8,0,1,0,0,0,2,3,4', // TIME
        '0,0,0,0,0,0,224,63', // DOUBLE
      ].join()}`,
    ])
  })

  it('executes the statement prepared last for the id 0xffffffff, as MariaDB pipelines them', async () => {
    const lines = await talk(
      `const socket = await connect()
const collected = collect(socket, 8)
socket.write(Buffer.concat([
  packet(0, [0x16], 'SELECT ? AS v'),
  packet(0, [0x17], [0xff, 0xff, 0xff, 0xff], [0, 1, 0, 0, 0], [0, 1, 3, 0, 7, 0, 0, 0]),
]))
const replies = await collected
console.log(replies[0][0], replies[3][0], Array.from(replies[6]).join())`,
      'mysql://root@localhost/app',
    )
    expect(lines).toEqual(['0 1 0,0,7,0,0,0,0,0,0,0'])
  })

  it('gives each socket a session of its own, whose rollback leaves the transactions of others', async () => {
    const lines = await talk(
      `const a = await connect()
const b = await connect()
await ask(a, packet(0, [3], 'CREATE TABLE t (x INT)'))
await ask(a, packet(0, [3], 'START TRANSACTION'))
await ask(a, packet(0, [3], 'INSERT INTO t VALUES (1)'))
// b's write waits for a's transaction, which a's rollback ends without touching b.
const waiting = ask(b, packet(0, [3], 'INSERT INTO t VALUES (2)'))
await ask(a, packet(0, [3], 'ROLLBACK'))
await waiting
const [, , , row] = await ask(a, packet(0, [3], 'SELECT GROUP_CONCAT(x) FROM t'))
console.log(row.toString('utf8', 1))`,
      'mysql://root@localhost/app',
    )
    expect(lines).toEqual(['2'])
  })

  it('tells in its OK and EOF packets whether a transaction is open, as drivers commit by it', async () => {
    const lines = await talk(
      `const socket = await connect()
const status = async (sql) => {
  const replies = await ask(socket, packet(0, [3], sql))
  const last = replies[replies.length - 1]
  return last[0] === 0xfe ? last.readUInt16LE(3) : last.readUInt16LE(last.length - 4)
}
console.log(await status('START TRANSACTION'), await status('SELECT 1'), await status('COMMIT'), await status('SELECT 1'))`,
      'mysql://root@localhost/app',
    )
    // SERVER_STATUS_IN_TRANS is 1, SERVER_STATUS_AUTOCOMMIT 2.
    expect(lines).toEqual(['3 3 2 2'])
  })

  it('keeps statements waiting for the transactions of other connections, for 50 seconds at most', async () => {
    let other: DatabaseConnection | undefined
    const lines = await talk(
      `const socket = await connect()
await ask(socket, packet(0, [3], 'CREATE TABLE t (x INT)'))
const insert = async (value) => {
  const [reply] = await ask(socket, packet(0, [3], \`INSERT INTO t VALUES (\${value})\`))
  console.log(value, reply[0], reply[0] === 255 ? reply.readUInt16LE(1) : '', GetGameTimer())
}
setTimeout(() => insert(2).then(() => setTimeout(() => insert(4), 1000)), 1200)`,
      'mysql://root@localhost/app',
      55_000,
      (database, time) => {
        // Another connection writes in transactions from 1000 to 1500, and from 2000 on.
        if (time === 1000 || time === 2000) {
          other = database.connection()
          other.query('BEGIN')
          other.query(`INSERT INTO t VALUES (${time / 1000})`)
        }
        if (time === 1500) other!.query('COMMIT')
      },
    )
    expect(lines).toEqual(['2 0  1550', '4 255 1205 52600'])
  })

  it("gives the lengths of columns, and MariaDB's extended metadata to the clients that ask for it", async () => {
    const lines = await talk(
      `const greet = async (capabilities, extended) => {
  const socket = net.connect(3306, '127.0.0.1')
  const [greeting] = await answer(socket)
  const response = Buffer.alloc(40)
  response.writeUInt32LE(capabilities, 0)
  response.writeUInt32LE(extended, 28)
  await ask(socket, packet(1, response))
  return [socket, greeting]
}
// What a column definition says: the format of its extended metadata, if it has it, and its length.
const definition = (bytes, extended) => {
  let at = 0
  for (let i = 0; i < 6; i++) at += 1 + bytes[at]
  let format = 'none'
  if (extended) {
    const end = at + 1 + bytes[at]
    for (at++; at < end; at += 2 + bytes[at + 1]) {
      if (bytes[at] === 1) format = bytes.toString('utf8', at + 2, at + 2 + bytes[at + 1])
    }
  }
  return \`\${format} \${bytes.readUInt32LE(at + 3)}\`
}
// mariadb's driver sends no CLIENT_MYSQL and asks for extended metadata; mysql2 sends CLIENT_MYSQL and its filler.
const [mariadb, greeting] = await greet(0x200, 8)
const [mysql2] = await greet(0x201, 8)
const capabilities = greeting.indexOf(0, 1) + 14
console.log(greeting.readUInt16LE(capabilities) & 1, greeting.readUInt32LE(capabilities + 14))
// doc is JSON as ox_core writes it: LONGTEXT with a CHECK of JSON_VALID of it, which MariaDB's JSON is.
await ask(mariadb, packet(0, [3], 'CREATE TABLE t (data JSON, flag TINYINT(1), name VARCHAR(20), doc LONGTEXT CHECK (JSON_VALID(doc)))'))
for (const [socket, extended] of [[mariadb, true], [mysql2, false]]) {
  const replies = collect(socket, 8)
  socket.write(packet(0, [3], "SELECT data, flag, name, doc, JSON_OBJECT('a', 1) AS object FROM t"))
  console.log((await replies).slice(1, 6).map((bytes) => definition(bytes, extended)).join(', '))
  const prepared = collect(socket, 3)
  socket.write(packet(0, [0x16], 'SELECT ? AS v'))
  // The definition of the parameter, with an empty extended metadata for mariadb's.
  console.log((await prepared)[1].length)
}`,
      'mysql://root@localhost/app',
    )
    expect(lines).toEqual([
      '0 8',
      'json 4294967295, none 1, none 60, json 4294967295, json 4294967295',
      '25',
      'none 4294967295, none 1, none 60, none 4294967295, none 4294967295',
      '24',
    ])
  })

  it('is the one that the connection string names', async () => {
    const lines = await talk(
      `const [greeting] = await answer(net.connect({ port: 3307, host: 'db.example' }))
console.log(greeting[0])
net.connect(3306).on('error', (error) => console.log(error.code))`,
      'mysql://root:3306@db.example:3307/app',
    )
    expect(lines).toEqual(['10', 'ECONNREFUSED'])
  })
})

describe('Natives of JavaScript on clients', () => {
  it('give vectors as arrays, and what they write through pointers', async () => {
    const test = await clientOf()
    test.client
      .add('js', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nclient_script 'main.js'`,
        'main.js': `const ped = PlayerPedId()
SetEntityCoords(ped, 1.5, 2.5, 3.5, false, false, false, false)
console.log(JSON.stringify(GetEntityCoords(ped, false)))
console.log(JSON.stringify(GetGroundZFor_3dCoord(1.0, 2.0, 35.5, false)))
console.log(typeof window, typeof global, GetEntityModel(ped) === GetHashKey('player_zero'))`,
      })
      .start()
    expect(printed(test.client)).toEqual(['[1.5,2.5,3.5]', '[true,35.5]', 'undefined object true'])
    expect(test.client.diagnostics).toEqual([])
  })
})

describe('Natives of JavaScript on servers', () => {
  it("are Lua's, which read what clients synced of peds, and know the peds of players", async () => {
    const test = await clientOf()
    const { netId } = test.player
    test.server
      .add('lua', {
        'fxmanifest.lua': `fx_version 'cerulean'\ngame 'gta5'\nserver_script 'main.lua'`,
        'main.lua': `local ped = CreatePed(4, 'mp_m_freemode_01', 1.0, 2.0, 3.0, 0.0, true, false)
RegisterCommand('lua', function()
    for _, entity in ipairs({ ped, GetPlayerPed('${netId}') }) do
        print(GetEntityHealth(entity), IsPedAPlayer(entity), GetPedMaxHealth(entity), GetEntitySpeed(entity), IsPedRagdoll(entity))
    end
end, false)`,
      })
      .start()
    start(
      test.server,
      `const ped = CreatePed(4, 'mp_m_freemode_01', 1.0, 2.0, 3.0, 0.0, true, false)
RegisterCommand('js', () => {
  for (const entity of [ped, GetPlayerPed('${netId}')]) {
    console.log(GetEntityHealth(entity), IsPedAPlayer(entity), GetPedMaxHealth(entity), GetEntitySpeed(entity), IsPedRagdoll(entity))
  }
}, false)`,
    )
    const read = () => {
      runCommand(test.server.manager, 'lua')
      runCommand(test.server.manager, 'js')
      return test.server.take().filter((line) => line.startsWith('[script:'))
    }
    // The server created the peds, whose trees have no health until the client that they are handed to syncs them.
    expect(read()).toEqual([
      '[script:lua] 0\tfalse\t0\t0.0\tfalse',
      '[script:lua] 200\t1\t200\t0.0\tfalse',
      '[script:js] 0 false 0 0 false',
      '[script:js] 200 true 200 0 false',
    ])
    test.client.manager.world!.input.keyDown('W')
    for (let i = 0; i < 3; i++) {
      test.server.tickAt(test.server.time + 10)
      test.client.tickAt(test.client.time + 10)
    }
    test.server.tickAt(test.server.time + 10)
    expect(read()).toEqual([
      '[script:lua] 200\tfalse\t200\t0.0\tfalse',
      '[script:lua] 200\t1\t200\t5.0\tfalse',
      '[script:js] 200 false 200 0 false',
      '[script:js] 200 true 200 5 false',
    ])
    expect(test.server.diagnostics).toEqual([])
  })
})
