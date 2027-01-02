import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CANDIDATES,
  MANIFEST_PATH,
  checkCompatibilityMatrix,
  formatMatrix,
  loadHostEvaluator,
} from '../scripts/verify-compat.mjs'

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))

/** Locate an installed dsh-app-boot beside the running Node binary, if any. */
function installedAppBoot() {
  const prefix = join(dirname(dirname(process.execPath)), 'lib', 'node_modules')
  const candidates = [
    join(prefix, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-app-boot'),
    join(prefix, '@deepseek-ai', 'dsh-app-boot'),
  ]
  return candidates.find(dir => existsSync(join(dir, 'package.json'))) ?? null
}

test('the manifest declares the SemVer space-AND engines.dsh range covering the whole 0.4 line and no exemption', () => {
  // `>=0.4.0-0` includes every 0.4.0 prerelease (alpha/rc); `>=0.4.0` would have
  // excluded them while still accepting 0.4.1-alpha, which is inconsistent with
  // the grilllog goal of supporting the whole 0.4 series.
  assert.equal(manifest.engines?.dsh, '>=0.4.0-0 <0.5.0-0')
  // A valid SemVer range list uses spaces, never `&`.
  assert.equal(manifest.engines.dsh.includes('&'), false)
  assert.equal(manifest.dsh?.versionExemptions, undefined, 'no version exemptions are requested by the bundle')
  assert.equal(manifest.peerDependencies?.['@deepseek-ai/dsh'], undefined, 'engines.dsh decides compatibility alone')
})

test('the candidate matrix covers the lower bound, later 0.4.x and the 0.5 prerelease edge', () => {
  assert.deepEqual(CANDIDATES.map(row => row.version), [
    '0.3.9',
    '0.4.0-alpha.1',
    '0.4.0-rc.2',
    '0.4.0',
    '0.4.1-alpha.2',
    '0.4.1-rc.1',
    '0.4.9',
    '0.4.10',
    '0.5.0-rc.1',
    '0.5.0',
  ])
  // The whole 0.4 line, prereleases of 0.4.0 included; only pre-0.4 and 0.5+ are refused.
  for (const version of ['0.4.0-alpha.1', '0.4.0-rc.2', '0.4.0', '0.4.1-alpha.2', '0.4.1-rc.1', '0.4.9', '0.4.10']) {
    assert.equal(CANDIDATES.find(row => row.version === version).expected, 'accept', version)
  }
  for (const version of ['0.3.9', '0.5.0-rc.1', '0.5.0']) {
    assert.equal(CANDIDATES.find(row => row.version === version).expected, 'reject', version)
  }
})

test('the matrix checker passes a matching evaluator and fails a mismatching one', () => {
  // Independent oracle: the verdict table recorded in docs-internal/design/compatibility.md.
  const expected = Object.fromEntries(CANDIDATES.map(row => [row.version, row.expected]))
  const oracle = (_manifest, _exemptions, version) => (
    expected[version] === 'accept' ? undefined : { name: manifest.name, version: manifest.version, runtimeVersion: version, requirements: { 'engines.dsh': manifest.engines.dsh }, exempted: false }
  )
  const passing = checkCompatibilityMatrix(manifest, oracle)
  assert.equal(passing.ok, true)
  assert.equal(passing.failures.length, 0)
  assert.equal(passing.rows.length, CANDIDATES.length)
  assert.equal(formatMatrix(passing).includes('MISMATCH'), false)

  // A host range that wrongly admits the 0.5 prerelease is reported, not hidden.
  const tooWide = (_manifest, _exemptions, version) => (
    version === '0.5.0-rc.1' ? undefined : oracle(_manifest, _exemptions, version)
  )
  const failing = checkCompatibilityMatrix(manifest, tooWide)
  assert.equal(failing.ok, false)
  assert.deepEqual(failing.failures, [{ version: '0.5.0-rc.1', expected: 'reject', actual: 'accept' }])
  assert.match(formatMatrix(failing), /0\.5\.0-rc\.1.*MISMATCH/)

  // An evaluator that throws is a mismatch, never an accidental accept.
  const throwing = checkCompatibilityMatrix(manifest, () => { throw new Error('bad manifest') })
  assert.equal(throwing.ok, false)
  assert.equal(throwing.rows.every(row => row.actual === 'error'), true)
})

test('the installed DSH evaluator accepts the whole 0.4 line, prereleases included', { skip: installedAppBoot() === null ? 'no installed DSH found beside this node binary' : false }, async () => {
  const loaded = await loadHostEvaluator(installedAppBoot())
  const result = checkCompatibilityMatrix(manifest, loaded.evaluate)
  assert.equal(result.ok, true, JSON.stringify(result.failures))
  // The research runtime IS the target minor line: it must be accepted now.
  assert.equal(result.rows.find(row => row.version === '0.4.0-rc.2').actual, 'accept', '0.4.0-rc.2 is part of the supported 0.4 line')
  assert.equal(result.rows.find(row => row.version === '0.4.0-alpha.1').actual, 'accept')
  assert.equal(result.rows.find(row => row.version === '0.4.0').actual, 'accept')
  assert.equal(result.rows.find(row => row.version === '0.3.9').actual, 'reject')
  assert.equal(result.rows.find(row => row.version === '0.5.0-rc.1').actual, 'reject')
  assert.equal(result.rows.find(row => row.version === '0.5.0').actual, 'reject')
})
