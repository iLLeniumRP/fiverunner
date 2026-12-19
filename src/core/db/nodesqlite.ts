import type { PreparedStatement, SqlValue as WasmValue } from '@sqlite.org/sqlite-wasm'

import type { Sqlite, SqliteDatabase, SqlValue } from './sqlite.ts'

/** A connection of node:sqlite's DatabaseSync to the database of a path. */
interface Connection {
  readonly db: SqliteDatabase
  readonly readOnly: boolean
}

/** What node:sqlite gives of a statement that ran: the rows it changed and the rowid it inserted last. */
export interface RunResult {
  readonly changes: number
  readonly lastInsertRowid: number
}

/** A row of a statement, by the names of its columns. */
export type Row = Record<string, SqlValue>

/** The error of SQLite that node:sqlite throws, as ERR_SQLITE_ERROR, with its code and its description. */
export class NodeSqliteError extends Error {
  readonly errcode: number
  readonly errstr: string

  constructor(message: string, errcode: number, errstr: string) {
    super(message)
    this.errcode = errcode
    this.errstr = errstr
  }
}

/** The ways of a statement that node:sqlite runs: run, get, all, and its columns. */
export type StatementMode = 'run' | 'get' | 'all' | 'columns'

/**
 * The databases of node:sqlite, for the JavaScript of servers, on FiveRunner's SQLite: each path
 * is a database in memory, which every connection to the path shares, as they share its file in
 * Node, and which goes with the server, as FiveRunner's database of oxmysql does.
 */
export class NodeSqlite {
  readonly #sqlite: Sqlite
  readonly #files = new Map<string, SqliteDatabase>()
  readonly #connections = new Map<number, Connection>()
  readonly #statements = new Map<
    number,
    { readonly connection: number; readonly statement: PreparedStatement }
  >()
  #next = 1

  constructor(sqlite: Sqlite) {
    this.#sqlite = sqlite
  }

  /** Opens a connection to the database of `path`, which `:memory:` gives one of its own. */
  open(path: string, readOnly: boolean): number {
    let db = path === ':memory:' ? undefined : this.#files.get(path)
    if (db === undefined) {
      db = new this.#sqlite.oo1.DB(':memory:', 'c')
      if (path !== ':memory:') this.#files.set(path, db)
    }
    const id = this.#next++
    this.#connections.set(id, { db, readOnly })
    return id
  }

  close(id: number): void {
    this.#connection(id)
    for (const [statementId, { connection, statement }] of this.#statements) {
      if (connection !== id) continue
      statement.finalize()
      this.#statements.delete(statementId)
    }
    this.#connections.delete(id)
  }

  /** Whether the connection's database is in a transaction. */
  inTransaction(id: number): boolean {
    const { db } = this.#connection(id)
    return this.#sqlite.capi.sqlite3_get_autocommit(db.pointer!) === 0
  }

  /**
   * Runs the statements of `sql`.
   *
   * shortcut: read-only connections refuse writes in prepare but not here, where SQLite runs the
   * statements of a script at once; enforce it here once a resource writes through exec on one.
   */
  exec(id: number, sql: string): void {
    const { db } = this.#connection(id)
    this.#guard(() => db.exec(sql))
  }

  prepare(id: number, sql: string): number {
    const connection = this.#connection(id)
    const statement = this.#guard(() => connection.db.prepare(sql))
    if (connection.readOnly && this.#sqlite.capi.sqlite3_stmt_readonly(statement.pointer!) === 0) {
      statement.finalize()
      throw new NodeSqliteError(
        'attempt to write a readonly database',
        8,
        'attempt to write a readonly database',
      )
    }
    const statementId = this.#next++
    this.#statements.set(statementId, { connection: id, statement })
    return statementId
  }

  /**
   * Runs a statement with `values`, as node:sqlite binds them: by position, or by name from the
   * one object that names them, with or without the prefix of each parameter.
   */
  statement(
    id: number,
    mode: StatementMode,
    values: readonly (SqlValue | Row)[],
  ): RunResult | Row | Row[] | string[] | undefined {
    const entry = this.#statements.get(id)
    if (entry === undefined)
      throw new NodeSqliteError(
        'statement has been finalized',
        21,
        'bad parameter or other API misuse',
      )
    const { statement } = entry
    const connection = this.#connection(entry.connection)
    if (mode === 'columns') return statement.getColumnNames()
    return this.#guard(() => {
      try {
        statement.reset(true)
        this.#bind(statement, values)
        if (mode === 'run') {
          while (statement.step()) {
            // node:sqlite's run steps through the rows of statements that give them.
          }
          const { capi } = this.#sqlite
          return {
            changes: connection.db.changes(),
            lastInsertRowid: Number(capi.sqlite3_last_insert_rowid(connection.db.pointer!)),
          }
        }
        const rows: Row[] = []
        while (statement.step()) {
          rows.push(numbersOf(statement.get({})))
          if (mode === 'get') return rows[0]
        }
        return mode === 'get' ? undefined : rows
      } finally {
        statement.reset()
      }
    })
  }

  /** Defines a function of SQL on the connection's database, which `call` answers. */
  defineFunction(
    id: number,
    name: string,
    deterministic: boolean,
    arity: number,
    call: (args: SqlValue[]) => SqlValue,
  ): void {
    const { db } = this.#connection(id)
    db.createFunction(name, (_context: number, ...args: WasmValue[]) => call(args.map(valueOf)), {
      deterministic,
      ...(arity > 0 ? { arity } : {}),
    })
  }

  #bind(statement: PreparedStatement, values: readonly (SqlValue | Row)[]): void {
    const [first] = values
    const named = values.length === 1 && isRow(first) ? first : undefined
    const positional = named === undefined ? (values as readonly SqlValue[]) : []
    const { capi } = this.#sqlite
    let position = 0
    for (let index = 1; index <= statement.parameterCount; index++) {
      const parameter = capi.sqlite3_bind_parameter_name(statement.pointer!, index)
      if (named !== undefined && parameter !== null) {
        const bare = parameter.slice(1)
        const value = Object.hasOwn(named, parameter) ? named[parameter] : named[bare]
        if (value === undefined) continue
        statement.bind(index, value)
      } else if (position < positional.length) {
        statement.bind(index, positional[position++]!)
      }
    }
  }

  #connection(id: number): Connection {
    const connection = this.#connections.get(id)
    if (connection === undefined)
      throw new NodeSqliteError('database is not open', 21, 'bad parameter or other API misuse')
    return connection
  }

  /** Runs `run`, with the errors of SQLite as node:sqlite throws them. */
  #guard<T>(run: () => T): T {
    try {
      return run()
    } catch (error) {
      if (!(error instanceof this.#sqlite.SQLite3Error)) throw error
      const message = error.message.replace(/^SQLITE_[A-Z_]+: sqlite3 result code \d+: /, '')
      throw new NodeSqliteError(
        message,
        error.resultCode,
        this.#sqlite.capi.sqlite3_errstr(error.resultCode),
      )
    }
  }
}

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !(value instanceof Uint8Array)
}

/** A value as node:sqlite gives it: blobs as bytes. */
function valueOf(value: WasmValue): SqlValue {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return value
}

/** A row with its integers as numbers, as node:sqlite gives them unless it reads BigInts. */
function numbersOf(row: Record<string, WasmValue>): Row {
  const values: Row = {}
  for (const [key, value] of Object.entries(row)) {
    values[key] = typeof value === 'bigint' ? Number(value) : valueOf(value)
  }
  return values
}
