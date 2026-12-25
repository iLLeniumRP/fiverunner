import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import type { FileSource } from '../core/engine/index.ts'
import { compareUtf8 } from '../core/libc.ts'
import { findTestFiles, openProject, type LocalProject } from '../node/project.ts'
import { watchProject } from '../node/watch.ts'
import { Coverage, fullName, runFile, type FileResult, type RunOptions } from '../runner/index.ts'
import { junitReport } from './junit.ts'
import type { CliHost } from './main.ts'
import { Reporter } from './report.ts'

const USAGE = `Usage: fiverunner test [paths...]

Runs the tests of the project in this directory: the *.test.lua files in
the paths given, or in the whole project. The project is a resource when
the directory has an fxmanifest.lua or a __resource.lua, and a server when
it has a resources directory, whose server.cfg, if there is one, starts
the resources of the server.

Options:
  -t, --test <text>  Run only the tests whose full name, such as bank > deposits, has the text in it
  -w, --watch        Run the tests again as files of the project change, until Ctrl+C
  --junit <file>     Write a JUnit report of the tests to the file
  --cfg <file>       On a server, run this file of the project instead of server.cfg
  --measure <file>   Let tests call fiverunner.measure, and write what it measures to the file, a line of JSON each
  --coverage         Write the lines of Lua that the tests ran to coverage/lcov.info
  -h, --help         Show this help
`

/** Where the report of coverage goes, in the project. */
const LCOV = 'coverage/lcov.info'

/** What the options of the command ask of each run. */
interface Reports {
  readonly junit: string | undefined
  readonly coverage: boolean
  /** The file that measurements go to. */
  readonly measure: string | undefined
  /** The file of the project that servers exec in place of server.cfg. */
  readonly cfg: string | undefined
  /** What the full names of the tests that run have in them. */
  readonly named: string | undefined
}

/** Takes `--name <value>` out of the arguments: its value (undefined when absent, null when the value is missing). */
function option(args: string[], name: string): string | undefined | null {
  const at = args.indexOf(name)
  if (at === -1) return undefined
  const value = args[at + 1]
  args.splice(at, 2)
  return value === undefined || value.startsWith('-') ? null : value
}

/** What the arguments of the command ask for that the project does not have. */
class UsageError extends Error {}

/**
 * Runs the tests of the project in the directory that the tool runs in,
 * and again as its files change, when it watches, until it is interrupted,
 * and returns the exit code of the last run: 0 if they passed, 1 if any
 * failed, or if there were none, and 2 if the arguments make no sense to
 * it, or there is no project.
 */
export async function test(args: readonly string[], host: CliHost): Promise<number> {
  if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
    host.stdout(USAGE)
    return 0
  }
  const watching = args.some((arg) => arg === '-w' || arg === '--watch')
  const paths = args.filter((arg) => !['-w', '--watch', '--coverage'].includes(arg))
  const junit = option(paths, '--junit')
  const cfg = option(paths, '--cfg')
  const measure = option(paths, '--measure')
  const long = option(paths, '--test')
  const named = long === undefined ? option(paths, '-t') : long
  for (const [name, value, needs] of [
    ['--junit', junit, 'a file'],
    ['--cfg', cfg, 'a file'],
    ['--measure', measure, 'a file'],
    ['--test', named, 'a text'],
  ] as const) {
    if (value === null) {
      host.stderr(`fiverunner: ${name} needs ${needs}\n\n${USAGE}`)
      return 2
    }
  }
  const unknown = paths.find((arg) => arg.startsWith('-'))
  if (unknown !== undefined) {
    host.stderr(`fiverunner: unknown option ${unknown}\n\n${USAGE}`)
    return 2
  }
  const reports = {
    junit: junit ?? undefined,
    coverage: args.includes('--coverage'),
    cfg: cfg ?? undefined,
    measure: measure ?? undefined,
    named: named ?? undefined,
  }
  if (!watching) return runTests(paths, reports, host)
  const interrupted = host.interrupted().then(() => false)
  for (;;) {
    // What changes as the tests run runs them again too.
    let stop = () => {}
    const changed = new Promise<boolean>((resolve) => {
      stop = watchProject(host.cwd, () => resolve(true))
    })
    const code = await runTests(paths, reports, host)
    if (code === 2) {
      stop()
      return code
    }
    host.stdout('\nWatching the files of the project, until Ctrl+C\n')
    const again = await Promise.race([changed, interrupted])
    stop()
    if (!again) return code
    host.stdout('\nFiles changed: running the tests again\n\n')
  }
}

/** Runs the tests of the project in the directory that the tool runs in, in `paths`, as test does once. */
async function runTests(
  args: readonly string[],
  { junit, coverage, cfg, measure, named }: Reports,
  host: CliHost,
): Promise<number> {
  const opened = openProject(host.cwd)
  if (opened === undefined) {
    host.stderr(
      'fiverunner: there is no FiveM project here: a resource has an fxmanifest.lua or a __resource.lua, and a server a resources directory\n',
    )
    return 2
  }
  let project = opened
  if (cfg !== undefined) {
    const file = relative(host.cwd, resolve(host.cwd, cfg)).split(sep).join('/')
    if (
      opened.kind !== 'server' ||
      file.startsWith('../') ||
      isAbsolute(file) ||
      !existsSync(join(host.cwd, file))
    ) {
      host.stderr(`fiverunner: --cfg needs a file of the server project: ${cfg}\n`)
      return 2
    }
    project = { ...opened, commands: [`exec "${file}"`] }
  }
  let paths: string[]
  try {
    paths = testFiles(project, args, host.cwd)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    host.stderr(`fiverunner: ${error.message}\n`)
    return 2
  }
  if (paths.length === 0) {
    host.stderr(
      'fiverunner: there are no test files, whose names end in .test.lua: fiverunner init adds one\n',
    )
    return 1
  }
  const start = host.now()
  const [cfxlua, sqlite, quickjs] = await Promise.all([
    host.cfxlua(),
    host.sqlite(),
    host.quickjs?.(),
  ])
  const reporter = new Reporter(host)
  const results: FileResult[] = []
  const lines = coverage ? new Coverage() : undefined
  const measured = measure === undefined ? undefined : resolve(host.cwd, measure)
  if (measured !== undefined) {
    mkdirSync(dirname(measured), { recursive: true })
    writeFileSync(measured, '')
  }
  for (const path of paths) {
    if (results.length > 0) host.collect?.()
    const result = await run(project, path, {
      cfxlua,
      sqlite,
      ...(quickjs === undefined ? {} : { quickjs }),
      ...(lines === undefined ? {} : { coverage: lines }),
      ...(named === undefined ? {} : { named }),
      ...(host.collect === undefined ? {} : { collect: host.collect }),
      ...(measured === undefined
        ? {}
        : {
            onMeasure: (measure) =>
              appendFileSync(measured, `${JSON.stringify({ file: path, ...measure })}\n`),
          }),
    })
    results.push(result)
    reporter.file(result)
  }
  if (junit !== undefined) {
    const file = resolve(host.cwd, junit)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, junitReport(results))
  }
  let code = reporter.end(host.now() - start)
  if (
    named !== undefined &&
    results.every(({ tests }) => tests.every(({ names }) => !fullName(names).includes(named)))
  ) {
    host.stderr(`fiverunner: no test has ${JSON.stringify(named)} in its full name\n`)
    code = 1
  }
  if (lines !== undefined) {
    const file = join(host.cwd, LCOV)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, lines.lcov(project.mount))
    const { hit, found } = lines.totals
    const share = found === 0 ? 0 : (hit / found) * 100
    host.stdout(`Coverage: ${share.toFixed(1)}% of ${found} lines of Lua, in ${LCOV}\n`)
  }
  return code
}

/** Runs the test file at `path` in the project, which fails with what the runner threw, if it did. */
async function run(
  project: LocalProject,
  path: string,
  options: Omit<RunOptions, 'project'>,
): Promise<FileResult> {
  try {
    return await runFile({ path, source: project.source.read(path) }, { ...options, project })
  } catch (error) {
    const message = `FiveRunner failed to run the file: ${error instanceof Error ? error.message : String(error)}`
    return { path, tests: [], failure: { message, frames: [] }, output: [] }
  }
}

/**
 * The test files in `paths`, which are relative to `cwd`, the directory
 * of the project, or in the whole project without paths, in the order of
 * their bytes.
 */
function testFiles(project: LocalProject, paths: readonly string[], cwd: string): string[] {
  const { source } = project
  if (paths.length === 0) return findTestFiles(source)
  const found = new Set<string>()
  for (const given of paths) {
    const path = relative(cwd, resolve(cwd, given)).split(sep).join('/')
    if (path === '..' || path.startsWith('../') || isAbsolute(path)) {
      throw new UsageError(`${given} is not in the project`)
    }
    const kind = kindOf(source, path)
    if (kind === undefined) throw new UsageError(`there is no ${given}`)
    if (kind === 'directory') {
      for (const file of findTestFiles(source, path)) found.add(file)
    } else if (path.endsWith('.test.lua')) {
      found.add(path)
    } else {
      throw new UsageError(`${given} is no test file, as the names of test files end in .test.lua`)
    }
  }
  return [...found].sort(compareUtf8)
}

/** Whether there is a file or a directory at `path` in a source, if there is anything. */
function kindOf(source: FileSource, path: string): 'file' | 'directory' | undefined {
  if (path === '') return 'directory'
  const slash = path.lastIndexOf('/')
  const parent = slash === -1 ? '' : path.slice(0, slash)
  if (kindOf(source, parent) !== 'directory') return undefined
  const entry = source.list(parent).find(({ name }) => name === path.slice(slash + 1))
  if (entry === undefined) return undefined
  return entry.directory ? 'directory' : 'file'
}
