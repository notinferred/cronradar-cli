import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// Use the official Node distribution for the target OS, keeping the Node
// and bundled dependency licenses alongside the executable in each archive.
const [major, minor] = process.versions.node.split('.').map(Number)
assert(major > 26 || (major === 26 && minor >= 9), 'Use Node 26.9 or later to build an executable.')
const dist = resolve('dist')
const folder = join(dist, 'package')
const base = 'cronradar-' + process.platform + '-' + process.arch
const windows = process.platform === 'win32'
const filename = windows ? 'cronradar.exe' : 'cronradar'
const target = join(folder, filename)
const directory = dirname(process.execPath)
const license = [directory, dirname(directory)].map((dir) => join(dir, 'LICENSE')).find(existsSync)
assert(license, 'Use an official Node.js distribution including the LICENSE file.')
const assets = { 'package.json': 'package.json', 'bin/cronradar.mjs': 'bin/cronradar.mjs' }
for (const file of readdirSync('src'))
  if (file.endsWith('.mjs')) assets['src/' + file] = 'src/' + file
mkdirSync(folder, { recursive: true })
const entry = join(dist, 'entry.mjs')
writeFileSync(entry, "import './bin/cronradar.mjs'\n")
const path = join(dist, 'sea.json')
writeFileSync(
  path,
  JSON.stringify({
    main: entry,
    output: target,
    mainFormat: 'module',
    disableExperimentalSEAWarning: true,
    useVfs: true,
    assets,
    execArgvExtension: 'none',
  }),
)
execFileSync(process.execPath, ['--build-sea', path], { stdio: 'inherit' })
if (!windows) chmodSync(target, 0o755)
if (process.platform === 'darwin') execFileSync('codesign', ['--force', '--sign', '-', target])
const options = { cwd: folder, encoding: 'utf8', env: { ...process.env, CRONRADAR_API_KEY: '' } }
const run = (args, extra = {}) => execFileSync(target, args, { ...options, ...extra })
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
assert.equal(run(['--version']).trim(), version)
assert.match(run(['help', 'doctor']), /one read-only request/)
assert.match(run(['connect', 'pagerduty', '--no-browser']), /provider=pagerduty/)
const preview = JSON.parse(
  run(['list', '--file', '-', '--json'], { input: '@daily echo private\n' }),
)
assert.equal(preview.items[0].schedule, '@daily')
assert.doesNotMatch(JSON.stringify(preview), /private/)
const command = spawnSync(
  target,
  [
    'run',
    '--job',
    'sample',
    '--',
    process.execPath,
    '-e',
    'console.log("executed");process.exitCode=7',
  ],
  options,
)
assert.equal(command.status, 7)
assert.equal(command.stdout.trim(), 'executed')
if (!windows) {
  const output = join(dist, 'cron-' + process.pid)
  run(['sync', '--file', '-', '--output', output], { input: '@daily echo verified\n' })
  const cron = readFileSync(output, 'utf8')
  assert.ok(cron.includes(target))
  assert.ok(!cron.includes('cronradar.mjs'))
  assert.equal(
    execFileSync('/bin/sh', ['-c', cron.slice(7)], {
      ...options,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim(),
    'verified',
  )
}
copyFileSync(license, join(folder, 'LICENSE-node'))
copyFileSync('LICENSE', join(folder, 'LICENSE'))
copyFileSync('README.md', join(folder, 'README.md'))
const files = [filename, 'LICENSE', 'LICENSE-node', 'README.md']
const archive = join(dist, base + (windows ? '.zip' : '.tar.gz'))
execFileSync('tar', [windows ? '-acf' : '-czf', archive, ...files], { cwd: folder })
console.log('Verified ' + base + ' ' + version + ' · ' + archive)
