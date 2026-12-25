import type { Engine } from '../core/engine/index.ts'
import type { DatabaseClient, DatabaseConnection } from '../core/db/client.ts'
import { unpackObject } from '../core/engine/msgpack.ts'
import type { MeasuredSite } from '../core/scripting/runtime.ts'

/** What the scripts of a resource of the server hold, and what they took since the measurement started. */
export interface ResourceMeasure {
  /** The bytes of their memory, once garbage was collected. */
  readonly heap: number
  readonly objects: number
  readonly timers: number
  readonly ticks: number
  readonly references: number
  readonly handlers: number
  /** Milliseconds that they took, by the clock of the host. */
  readonly cpu: number
  /** The most milliseconds that they took in one tick of the server. */
  readonly busiest: number
  /** The maps, sets and timers of JavaScript, by where the scripts created them. */
  readonly sites: readonly MeasuredSite[]
}

/** How often something came, and how large it was. */
export interface Traffic {
  count: number
  bytes: number
  largest: number
}

/** How often a statement ran, for how many milliseconds by the clock of the host, and how many rows it gave. */
export interface QueryMeasure {
  count: number
  ms: number
  rows: number
}

export interface TableMeasure {
  readonly rows: number
  /** The bytes of its rows as JSON, by the average of some of them. */
  readonly bytes: number
}

/** What a server holds as it is measured, with what happened since it was measured last. */
export interface Measure {
  readonly label: string
  /** Milliseconds that the server runs, by its clock. */
  readonly time: number
  readonly players: number
  readonly resources: Readonly<Record<string, ResourceMeasure>>
  /** The ticks of the server, and the milliseconds that its scripts took in them, by the clock of the host. */
  readonly ticks: { readonly count: number; readonly ms: number; readonly busiest: number }
  /** The events that clients sent, and those that clients got, one for each client. */
  readonly fromClients: Readonly<Record<string, Traffic>>
  readonly toClients: Readonly<Record<string, Traffic>>
  /** What clients got of state bags, by the kinds of the bags and their keys. */
  readonly bagsToClients: Readonly<Record<string, Traffic>>
  readonly queries: Readonly<Record<string, QueryMeasure>>
  readonly bags: number
  readonly entities: number
  readonly tables: Readonly<Record<string, TableMeasure>>
}

/** How many rows of a table tell how large its rows are. */
const SAMPLED_ROWS = 50

/** Counts the traffic, the queries and the time of the scripts of a server, for tests to measure it. */
export class Measurement {
  readonly #engine: Engine
  readonly #database: () => DatabaseClient | undefined
  #fromClients = new Map<string, Traffic>()
  #toClients = new Map<string, Traffic>()
  #bags = new Map<string, Traffic>()
  #queries = new Map<string, QueryMeasure>()
  #ticks = { count: 0, ms: 0, busiest: 0 }
  /** The time that the scripts of each resource took: when it was measured last, until the last tick, and in the busiest one. */
  readonly #cpu = new Map<string, { since: number; last: number; busiest: number }>()

  constructor(engine: Engine, database: () => DatabaseClient | undefined, skip: string) {
    this.#engine = engine
    this.#database = database
    engine.server.events.onTrigger.connect((name, payload, source) => {
      if (source.startsWith('net:') && !name.startsWith(`${skip}:`)) {
        count(this.#fromClients, name, payload.length)
      }
    })
    engine.session.onSendStateBag.connect((bag, key, data) => {
      count(this.#bags, `${bag.split(':', 1)[0]}.${key}`, data.length)
    })
  }

  /** Counts an event that a client got from the server. */
  received(name: string, payload: Uint8Array): void {
    count(this.#toClients, eventOf(name, payload), payload.length)
  }

  /** Counts the time that the scripts took since the last tick. */
  ticked(): void {
    let sum = 0
    for (const { name, cpuTime } of this.#engine.server.resources) {
      let cpu = this.#cpu.get(name)
      if (cpu === undefined) this.#cpu.set(name, (cpu = { since: 0, last: 0, busiest: 0 }))
      const took = cpuTime - cpu.last
      if (took === 0) continue
      cpu.last = cpuTime
      if (took > cpu.busiest) cpu.busiest = took
      sum += took
    }
    this.#ticks.count++
    this.#ticks.ms += sum
    if (sum > this.#ticks.busiest) this.#ticks.busiest = sum
  }

  /** `client`, whose connections count the statements that run on them. */
  counting(client: DatabaseClient): DatabaseClient {
    const run = <T>(sql: string, fn: () => T): T => {
      const start = performance.now()
      const result = fn()
      const text = sql
        .replace(/\s+/g, ' ')
        .replace(/\?(?: ?, ?\?)+/g, '?, ...')
        .trim()
      let query = this.#queries.get(text)
      if (query === undefined) this.#queries.set(text, (query = { count: 0, ms: 0, rows: 0 }))
      query.count++
      query.ms += performance.now() - start
      if (Array.isArray(result)) query.rows += result.length
      return result
    }
    return {
      version: client.version,
      seeded: client.seeded,
      seed: (files) => client.seed(files),
      connection: (): DatabaseConnection => {
        const connection = client.connection()
        return {
          query: (sql, values) => run(sql, () => connection.query(sql, values)),
          execute: (sql, values) => run(sql, () => connection.execute(sql, values)),
          statement: (sql, values) => run(sql, () => connection.statement(sql, values)),
          blocked: (sql) => connection.blocked(sql),
          release: () => connection.release(),
        }
      },
    }
  }

  /** Measures the server, and counts from 0 again what happens from then on. */
  take(label: string): Measure {
    const { server, session, clock } = this.#engine
    const resources: Record<string, ResourceMeasure> = {}
    for (const resource of server.resources) {
      const runtimes = resource.measure()
      if (runtimes.length === 0) continue
      const sum = (of: 'heap' | 'objects' | 'timers' | 'ticks' | 'references' | 'handlers') =>
        runtimes.reduce((total, runtime) => total + runtime[of], 0)
      const cpu = this.#cpu.get(resource.name)
      resources[resource.name] = {
        heap: sum('heap'),
        objects: sum('objects'),
        timers: sum('timers'),
        ticks: sum('ticks'),
        references: sum('references'),
        handlers: sum('handlers'),
        cpu: cpu === undefined ? 0 : cpu.last - cpu.since,
        busiest: cpu?.busiest ?? 0,
        sites: runtimes.flatMap(({ sites }) => sites),
      }
      // What measuring took is no time of the scripts.
      if (cpu !== undefined) {
        cpu.since = cpu.last = resource.cpuTime
        cpu.busiest = 0
      }
    }
    const measure: Measure = {
      label,
      time: clock.now,
      players: [...session.players].length,
      resources,
      ticks: this.#ticks,
      fromClients: Object.fromEntries(this.#fromClients),
      toClients: Object.fromEntries(this.#toClients),
      bagsToClients: Object.fromEntries(this.#bags),
      queries: Object.fromEntries(this.#queries),
      bags: [...server.states.bags].length,
      entities: [...(server.gameState?.entities ?? [])].length,
      tables: this.#tables(),
    }
    this.#ticks = { count: 0, ms: 0, busiest: 0 }
    this.#fromClients = new Map()
    this.#toClients = new Map()
    this.#bags = new Map()
    this.#queries = new Map()
    return measure
  }

  #tables(): Record<string, TableMeasure> {
    const connection = this.#database()?.connection()
    if (connection === undefined) return {}
    const rowsOf = (sql: string) => connection.query(sql) as Record<string, unknown>[]
    try {
      const tables: Record<string, TableMeasure> = {}
      const names = rowsOf(
        'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME',
      )
      for (const { name } of names) {
        const table = `\`${String(name)}\``
        const rows = Number(rowsOf(`SELECT COUNT(*) AS n FROM ${table}`)[0]!.n)
        const sample = rows === 0 ? [] : rowsOf(`SELECT * FROM ${table} LIMIT ${SAMPLED_ROWS}`)
        const bytes = sample.reduce(
          (total, row) => total + JSON.stringify(Object.values(row)).length,
          0,
        )
        tables[String(name)] = {
          rows,
          bytes: sample.length === 0 ? 0 : Math.round((bytes / sample.length) * rows),
        }
      }
      return tables
    } finally {
      connection.release()
    }
  }
}

const decoder = new TextDecoder()

/**
 * The name that an event counts by: its own, but for the answers of the callbacks of ox_lib, which
 * share an event of each resource, and come with the key of the call, the name of the callback and
 * a number.
 */
function eventOf(name: string, payload: Uint8Array): string {
  if (!name.startsWith('__ox_cb_')) return name
  const args = unpackObject(payload)
  const key = args.type === 'array' ? args.items[0] : undefined
  if (key?.type !== 'str') return name
  return `answer ${decoder.decode(key.bytes).replace(/:[^:]*$/, '')}`
}

function count(traffic: Map<string, Traffic>, name: string, bytes: number): void {
  let entry = traffic.get(name)
  if (entry === undefined) traffic.set(name, (entry = { count: 0, bytes: 0, largest: 0 }))
  entry.count++
  entry.bytes += bytes
  if (bytes > entry.largest) entry.largest = bytes
}
