import { createHash, randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { ScriptStore } from '../core/scripting/javascript.ts'

/** What files of bytecode start and end with, which one that was cut short, or never reached the disk, lacks. */
const MARK = Buffer.from('fiverunner-qjs-1')

/** The most bytes that the directory keeps, those that ran last. */
const LIMIT = 4 * 1024 ** 3

/** Milliseconds after which a file that ran counts as run anew. */
const FRESH = 60 * 60 * 1000

/**
 * The bytecode of scripts in the files of a directory, which any number of processes share, by
 * the digests of `build`, the bytes of quickjs.wasm that makes and runs it, and of the names and
 * the sources of the scripts: a script that changes has another file. Files that cannot be read
 * or written are compiled again.
 */
export class DiskScripts implements ScriptStore {
  readonly #directory: string
  readonly #build: () => Uint8Array
  readonly #limit: number
  #salt: Buffer | undefined
  /** Whether the process made room in the directory, which it does before it first writes to it. */
  #ready = false

  constructor(directory: string, build: () => Uint8Array, limit = LIMIT) {
    this.#directory = directory
    this.#build = build
    this.#limit = limit
  }

  key(name: string, source: string | Uint8Array): string {
    this.#salt ??= createHash('sha256').update(this.#build()).digest()
    return createHash('sha256').update(this.#salt).update(`${name}\0`).update(source).digest('hex')
  }

  load(key: string): Uint8Array | undefined {
    const path = this.#path(key)
    try {
      const bytes = readFileSync(path)
      const end = bytes.length - MARK.length
      if (end < MARK.length) return undefined
      if (!bytes.subarray(0, MARK.length).equals(MARK) || !bytes.subarray(end).equals(MARK)) {
        return undefined
      }
      const now = Date.now()
      if (now - statSync(path).mtimeMs > FRESH) utimesSync(path, now / 1000, now / 1000)
      // Bytecode is the whole of its buffer, which QuickJS takes.
      return new Uint8Array(bytes.subarray(MARK.length, end))
    } catch {
      return undefined
    }
  }

  save(key: string, bytecode: Uint8Array): void {
    const draft = join(this.#directory, `${randomUUID()}.tmp`)
    try {
      this.#makeRoom()
      writeFileSync(draft, Buffer.concat([MARK, bytecode, MARK]))
      renameSync(draft, this.#path(key))
    } catch {
      // Another process may read the file that this would replace, which then has the same bytes.
      rmSync(draft, { force: true })
    }
  }

  #path(key: string): string {
    return join(this.#directory, `${key}.qjsc`)
  }

  /** Creates the directory, and removes the files that ran longest ago while it holds more than its limit. */
  #makeRoom(): void {
    if (this.#ready) return
    this.#ready = true
    mkdirSync(this.#directory, { recursive: true })
    const files = readdirSync(this.#directory).flatMap((name) => {
      const path = join(this.#directory, name)
      const stats = statSync(path, { throwIfNoEntry: false })
      return stats === undefined ? [] : [{ path, size: stats.size, time: stats.mtimeMs }]
    })
    let size = files.reduce((sum, file) => sum + file.size, 0)
    if (size <= this.#limit) return
    // Room for what runs add until the next one makes room.
    files.sort((a, b) => a.time - b.time)
    for (const file of files) {
      if (size <= this.#limit * 0.75) break
      try {
        rmSync(file.path, { force: true })
        size -= file.size
      } catch {
        // Another process reads it.
      }
    }
  }
}
