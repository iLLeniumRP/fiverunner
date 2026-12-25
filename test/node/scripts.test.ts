import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DiskScripts } from '../../src/node/scripts.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fiverunner-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const build = () => new Uint8Array([1, 2, 3])
const bytecode = new Uint8Array(100).fill(7)

describe('DiskScripts', () => {
  it('keeps bytecode for the processes that come next', () => {
    const first = new DiskScripts(join(root, 'cache'), build)
    const key = first.key('@bank/server.js', 'let a = 1')
    expect(first.load(key)).toBeUndefined()
    first.save(key, bytecode)
    const next = new DiskScripts(join(root, 'cache'), build)
    const loaded = next.load(next.key('@bank/server.js', new TextEncoder().encode('let a = 1')))
    expect(loaded).toEqual(bytecode)
    expect(loaded!.buffer.byteLength).toBe(bytecode.length)
  })

  it('has other bytecode for another source, another name and another build of QuickJS', () => {
    const scripts = new DiskScripts(root, build)
    scripts.save(scripts.key('@bank/server.js', 'let a = 1'), bytecode)
    expect(scripts.load(scripts.key('@bank/server.js', 'let a = 2'))).toBeUndefined()
    expect(scripts.load(scripts.key('@shop/server.js', 'let a = 1'))).toBeUndefined()
    const rebuilt = new DiskScripts(root, () => new Uint8Array([1, 2, 4]))
    expect(rebuilt.load(rebuilt.key('@bank/server.js', 'let a = 1'))).toBeUndefined()
  })

  it('does not run files that were cut short or never reached the disk', () => {
    const scripts = new DiskScripts(root, build)
    const key = scripts.key('@bank/server.js', 'let a = 1')
    scripts.save(key, bytecode)
    const file = join(root, readdirSync(root)[0]!)
    const whole = readFileSync(file)
    writeFileSync(file, whole.subarray(0, 60))
    expect(scripts.load(key)).toBeUndefined()
    writeFileSync(file, Buffer.alloc(whole.length))
    expect(scripts.load(key)).toBeUndefined()
    scripts.save(key, bytecode)
    expect(scripts.load(key)).toEqual(bytecode)
  })

  it('makes room by removing what ran longest ago', () => {
    const filled = new DiskScripts(root, build)
    const keys = ['a', 'b', 'c', 'd'].map((source) => filled.key('@bank/server.js', source))
    for (const [index, key] of keys.entries()) {
      filled.save(key, bytecode)
      const time = Date.now() / 1000 - 1000 + index
      utimesSync(join(root, `${key}.qjsc`), time, time)
    }
    const next = new DiskScripts(root, build, 400)
    next.save(next.key('@bank/server.js', 'e'), bytecode)
    expect(keys.map((key) => next.load(key) !== undefined)).toEqual([false, false, true, true])
  })
})
