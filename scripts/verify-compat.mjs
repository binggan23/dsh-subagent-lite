// Compatibility verification for the dsh-subagent-lite bundle manifest.
//
// Evaluates this bundle's package.json against a fixed list of candidate DSH
// versions using the installed DSH's OWN compatibility evaluator
// (`evaluatePluginCompatibility` from `@deepseek-ai/dsh-app-boot`, which uses
// semver with `includePrerelease: true`). It never installs, enables or boots
// the plugin and requests no version exemptions.
//
// Usage:
//   node scripts/verify-compat.mjs --dsh <DSH installation directory>
//   node scripts/verify-compat.mjs --app-boot <dsh-app-boot directory>
//
// `<DSH installation directory>` is either the installed `@deepseek-ai/dsh`
// package root (with `node_modules/@deepseek-ai/dsh-app-boot` inside) or the
// `@deepseek-ai` directory that contains `dsh-app-boot`. Exits non-zero when
// any candidate verdict differs from the expected matrix.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const MANIFEST_PATH = resolve(HERE, '..', 'package.json')

/** Expected verdicts for the 0.4 line range `>=0.4.0-0 <0.5.0-0` (prereleases of 0.4.0 included). */
export const CANDIDATES = Object.freeze([
  Object.freeze({ version: '0.3.9', expected: 'reject' }),
  Object.freeze({ version: '0.4.0-alpha.1', expected: 'accept' }),
  Object.freeze({ version: '0.4.0-rc.2', expected: 'accept' }),
  Object.freeze({ version: '0.4.0', expected: 'accept' }),
  Object.freeze({ version: '0.4.1-alpha.2', expected: 'accept' }),
  Object.freeze({ version: '0.4.1-rc.1', expected: 'accept' }),
  Object.freeze({ version: '0.4.9', expected: 'accept' }),
  Object.freeze({ version: '0.4.10', expected: 'accept' }),
  Object.freeze({ version: '0.5.0-rc.1', expected: 'reject' }),
  Object.freeze({ version: '0.5.0', expected: 'reject' }),
])

/**
 * Run the matrix against an evaluator.
 * @param {object} manifest - parsed bundle package.json.
 * @param {(manifest: object, exemptions: Record<string, string[]>, version: string) => object | undefined} evaluate
 *   the host's own compatibility evaluator: a returned issue means "reject", undefined means "accept".
 * @param {readonly {version: string, expected: 'accept'|'reject'}[]} [candidates]
 * @returns {{rows: object[], ok: boolean, failures: object[]}}
 */
export function checkCompatibilityMatrix(manifest, evaluate, candidates = CANDIDATES) {
  const rows = []
  const failures = []
  for (const candidate of candidates) {
    let issue
    try {
      issue = evaluate(manifest, {}, candidate.version)
    } catch (error) {
      rows.push({ version: candidate.version, expected: candidate.expected, actual: 'error', ok: false, error: String(error?.message ?? error) })
      failures.push({ version: candidate.version, expected: candidate.expected, actual: 'error', error: String(error?.message ?? error) })
      continue
    }
    const actual = issue === undefined || issue === null ? 'accept' : 'reject'
    const row = {
      version: candidate.version,
      expected: candidate.expected,
      actual,
      ok: actual === candidate.expected,
      ...(issue === undefined || issue === null ? {} : { issue }),
    }
    rows.push(row)
    if (!row.ok) failures.push({ version: candidate.version, expected: candidate.expected, actual })
  }
  return { rows, ok: failures.length === 0, failures }
}

/**
 * Locate an installed `dsh-app-boot` directory from a DSH installation path.
 * @param {string} dshDir - DSH package root, `@deepseek-ai` directory, or an app-boot directory.
 * @returns {string} absolute directory containing the app-boot package.json.
 */
export function resolveAppBootDir(dshDir) {
  const base = resolve(dshDir)
  const candidates = [
    join(base, 'node_modules', '@deepseek-ai', 'dsh-app-boot'),
    join(base, 'dsh-app-boot'),
    join(base, 'node_modules', 'dsh-app-boot'),
    base,
  ]
  for (const dir of candidates) {
    const manifestPath = join(dir, 'package.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest?.name === '@deepseek-ai/dsh-app-boot') return dir
    } catch {
      // Keep looking.
    }
  }
  throw new Error(`No installed @deepseek-ai/dsh-app-boot was found under ${base}. Pass the DSH installation directory (the package root of @deepseek-ai/dsh) or the @deepseek-ai directory.`)
}

/**
 * Load the installed host's own compatibility evaluator. No dependency is added
 * to this bundle: this reads the DSH installation the caller points at.
 * @param {string} dshDir - see {@link resolveAppBootDir}.
 * @returns {Promise<{evaluate: Function, appBootDir: string, version: string}>}
 */
export async function loadHostEvaluator(dshDir) {
  const appBootDir = resolveAppBootDir(dshDir)
  const manifest = JSON.parse(readFileSync(join(appBootDir, 'package.json'), 'utf8'))
  const exported = manifest?.exports?.['.']
  const entry = typeof exported === 'string' ? exported : exported?.default ?? manifest?.main ?? './lib/index.js'
  const module = await import(pathToFileURL(resolve(appBootDir, entry)).href)
  if (typeof module.evaluatePluginCompatibility !== 'function') {
    throw new Error(`The installed @deepseek-ai/dsh-app-boot at ${appBootDir} does not export evaluatePluginCompatibility.`)
  }
  return {
    evaluate: module.evaluatePluginCompatibility,
    appBootDir,
    version: typeof manifest.version === 'string' ? manifest.version : 'unknown',
  }
}

/** Render the matrix as a plain-text table. */
export function formatMatrix(result) {
  const lines = ['version        expected  actual    verdict']
  for (const row of result.rows) {
    lines.push(`${row.version.padEnd(14)} ${row.expected.padEnd(9)} ${String(row.actual).padEnd(9)} ${row.ok ? 'OK' : 'MISMATCH'}`)
  }
  return lines.join('\n')
}

/**
 * CLI entry: parse arguments, run the matrix and return the process exit code.
 * @param {string[]} argv - arguments after the script name.
 * @returns {Promise<number>} 0 on a full match, 1 otherwise.
 */
export async function main(argv = process.argv.slice(2)) {
  let dshDir
  let appBootDir
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--dsh') {
      dshDir = argv[++index]
    } else if (arg.startsWith('--dsh=')) {
      dshDir = arg.slice('--dsh='.length)
    } else if (arg === '--app-boot') {
      appBootDir = argv[++index]
    } else if (arg.startsWith('--app-boot=')) {
      appBootDir = arg.slice('--app-boot='.length)
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write('usage: node scripts/verify-compat.mjs --dsh <DSH installation directory>\n')
      return 0
    } else {
      process.stderr.write(`verify-compat: unknown argument ${JSON.stringify(arg)}\n`)
      return 2
    }
  }
  const target = dshDir ?? appBootDir ?? installedDshBesideNode()
  if (typeof target !== 'string' || target === '') {
    // No host to evaluate against (CI, a bare checkout). Do NOT invent a
    // semver implementation: verify the manifest shape and report the matrix as
    // skipped, so a green check never claims a compatibility result it did not
    // measure.
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
    const problems = manifestRangeProblems(manifest)
    process.stdout.write(`bundle: ${manifest.name}@${manifest.version}\n`)
    process.stdout.write(`engines.dsh: ${JSON.stringify(manifest?.engines?.dsh ?? null)}\n`)
    if (problems.length > 0) {
      for (const problem of problems) process.stderr.write(`verify-compat: ${problem}\n`)
      return 1
    }
    process.stdout.write(`verify-compat: SKIPPED the ${CANDIDATES.length}-candidate matrix — no installed DSH found.\n`)
    process.stdout.write('verify-compat: pass --dsh <DSH installation directory> to evaluate it with the host evaluator.\n')
    process.stdout.write('verify-compat: manifest range is well-formed\n')
    return 0
  }
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
  let loaded
  try {
    loaded = await loadHostEvaluator(target)
  } catch (error) {
    process.stderr.write(`verify-compat: ${error?.message ?? error}\n`)
    return 2
  }
  const result = checkCompatibilityMatrix(manifest, loaded.evaluate)
  process.stdout.write(`bundle: ${manifest.name}@${manifest.version}\n`)
  process.stdout.write(`engines.dsh: ${JSON.stringify(manifest?.engines?.dsh ?? null)}\n`)
  process.stdout.write(`evaluator: ${loaded.appBootDir} (dsh-app-boot ${loaded.version}), exemptions: none\n`)
  process.stdout.write(`${formatMatrix(result)}\n`)
  const currentVerdict = result.rows.find(row => row.version === loaded.version)
  if (currentVerdict !== undefined) {
    process.stdout.write(`installed runtime ${loaded.version}: ${currentVerdict.actual}\n`)
  }
  if (!result.ok) {
    process.stderr.write(`verify-compat: ${result.failures.length} candidate(s) did not match the expected matrix\n`)
    return 1
  }
  process.stdout.write('verify-compat: matrix matches the expected verdicts\n')
  return 0
}

/**
 * Manifest checks that need no host: the range is a valid SemVer space-AND
 * expression, it is not the invalid `&` form, and the bundle asks for no
 * exemption. Deliberately does not judge individual versions — only a host
 * evaluator may do that.
 * @param {object} manifest - parsed bundle package.json.
 * @returns {string[]} problems, empty when the manifest is well-formed.
 */
export function manifestRangeProblems(manifest) {
  const problems = []
  const range = manifest?.engines?.dsh
  if (typeof range !== 'string' || range.trim() === '') {
    problems.push('engines.dsh must be a non-empty SemVer range string')
    return problems
  }
  if (range.includes('&')) problems.push('engines.dsh must not use "&"; SemVer range lists use spaces (AND)')
  if (/\bworkspace:/.test(range)) problems.push('engines.dsh must not use a workspace: range')
  if (!/^\s*(>=|>|\^|~|=)?\s*\d+\.\d+\.\d+/.test(range)) {
    problems.push(`engines.dsh ${JSON.stringify(range)} does not start with a version comparator`)
  }
  if (manifest?.dsh?.versionExemptions !== undefined) {
    problems.push('the bundle must not request version exemptions')
  }
  if (manifest?.peerDependencies?.['@deepseek-ai/dsh'] !== undefined) {
    problems.push('engines.dsh must decide compatibility alone; remove the @deepseek-ai/dsh peer range')
  }
  return problems
}

/** Locate an installed DSH beside the running Node binary, if any. */
export function installedDshBesideNode() {
  const prefix = join(dirname(dirname(process.execPath)), 'lib', 'node_modules')
  const candidates = [
    join(prefix, '@deepseek-ai', 'dsh'),
    join(prefix, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
  ]
  return candidates.find(dir => existsSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'))) ?? ''
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const code = await main()
  process.exitCode = code
}
