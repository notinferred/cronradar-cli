import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import { planCrontab, exportPlan, sourceOf, installPlan, syncJobs } from '../src/crontab.mjs'
import { handle } from '../src/commands.mjs'

const literal = "echo 'a b' | sed 's/a/b/' && echo \"ok\""
const original =
  '# daily report\nSHELL=/bin/sh\n# cronradar: daily\n0  7 * * MON-FRI   ' +
  literal +
  '\n\n@hourly /opt/tools/sync --private never-print-this\n'
const temporary = (t) => {
  const path = mkdtempSync(join(tmpdir(), 'cronradar-commands-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('preview preserves tabs, comments, quotes, command pipelines and final newline', () => {
  for (const source of [
    original,
    original.replaceAll('\n', '\r\n'),
    original.trimEnd(),
    original.replaceAll(' ', '\t'),
  ]) {
    const result = planCrontab(source, { namespace: 'host' })
    assert.equal(result.jobs[0].key, 'host-daily')
    assert.equal(result.jobs[0].schedule, '0 7 * * MON-FRI')
    assert.match(result.jobs[1].key, /^host-sync-[a-z\d]{10}$/)
    assert.doesNotMatch(JSON.stringify(result.rows), /private|never-print-this|echo|\/opt/)
    const repeat = planCrontab(result.rendered)
    assert.equal(repeat.changed, false)
    assert.deepEqual(
      repeat.jobs.map((j) => j.state),
      ['managed', 'managed'],
    )
    assert.equal(planCrontab(result.rendered, { remove: true }).rendered, source)
  }
})

test(
  'shell quoting keeps the actual exit code and stdout even after uninstall',
  { skip: process.platform === 'win32' },
  () => {
    for (const bin of [undefined, "/nonexistent/cron radar's/bin"]) {
      const command = planCrontab('@daily ' + literal + '; exit 17\n', { bin }).rendered.slice(
        '@daily '.length,
      )
      const result = spawnSync('/bin/sh', ['-c', command], {
        env: { SHELL: '/bin/sh', PATH: process.env.PATH, CRONRADAR_API_KEY: '' },
        encoding: 'utf8',
      })
      assert.equal(result.status, 17)
      assert.equal(result.stdout, 'b b\nok\n')
    }
  },
)

test(
  'Homebrew upgrades keep standalone and npm crontab entries on the active installation',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = realpathSync(temporary(t))
    const table = '@daily echo daily\n'
    mkdirSync(join(root, 'opt'))
    for (const formula of ['cronradar', 'node', 'node@24']) {
      const executable = formula === 'cronradar' ? 'cronradar' : 'node'
      const bin = formula === 'cronradar' ? '' : '/global/cronradar.mjs'
      const opt = join(root, 'opt', formula)
      const first = join(root, 'Cellar', formula, '1.0.0')
      const second = join(root, 'Cellar', formula, '2.0.0_1')
      for (const location of [first, second]) {
        mkdirSync(join(location, 'bin'), { recursive: true })
        writeFileSync(join(location, 'bin', executable), '', { mode: 0o755 })
      }
      const oldNode = join(first, 'bin', executable)
      const newNode = join(second, 'bin', executable)
      const stable = join(opt, 'bin', executable)
      const old = planCrontab(table, { node: oldNode, bin })
      assert.ok(old.rendered.includes(oldNode))
      symlinkSync(first, opt)
      const upgraded = planCrontab(old.rendered, { node: oldNode, bin })
      assert.equal(upgraded.jobs[0].state, 'changed')
      assert.equal(upgraded.jobs[0].key, old.jobs[0].key)
      assert.ok(upgraded.rendered.includes(stable))
      assert.ok(!upgraded.rendered.includes('/Cellar/'))
      // Keep an explicitly selected keg if the opt link points elsewhere.
      assert.ok(planCrontab(table, { node: newNode, bin }).rendered.includes(newNode))
      unlinkSync(opt)
      symlinkSync(second, opt)
      rmSync(first, { recursive: true })
      const repeat = planCrontab(upgraded.rendered, { node: newNode, bin })
      assert.equal(repeat.changed, false)
      assert.equal(planCrontab(repeat.rendered, { remove: true }).rendered, table)
    }
  },
)

test('same command keeps its key on schedule changes and duplicates have unique keys', () => {
  const initial = planCrontab('0 1 * * * /usr/bin/backup\n@daily /usr/bin/backup\n')
  const [one, two] = initial.jobs
  assert.notEqual(one.key, two.key)
  const updated = planCrontab(initial.rendered.replace('0 1 * * *', '0 2 * * *'))
  assert.equal(updated.jobs[0].key, one.key)
  assert.equal(updated.jobs[0].state, 'changed')
  assert.equal(updated.jobs[1].state, 'managed')
  assert.throws(
    () => planCrontab('# cronradar: one\n@daily foo\n# cronradar: one\n@hourly bar\n'),
    { code: 'duplicate_job' },
  )
  assert.throws(() => planCrontab('invalid\0entry'), { code: 'invalid_crontab' })
})

test('unsupported entries, custom time zones, and manual instrumentation are unchanged', () => {
  const lines = [
    '@reboot /usr/bin/x',
    '@hourly echo 10%',
    '@weekly echo foo\\',
    '0 0 1 1 8 x',
    '*/0 * * * * echo hi',
    '@daily /opt/bin/cronradar run --job test -- hi',
    '# cronradar: skip',
    '@daily run',
    'SHELL=/bin/fish',
    '@daily echo no',
    'SHELL=/bin/sh',
    'CRON_TZ=America/Phoenix',
    '0 2 * * * do-not-touch',
  ]
  const result = planCrontab(lines.join('\n'))
  assert.equal(result.changed, false)
  assert.equal(result.jobs.length, 0)
  assert.equal(result.rows.length, 9)
  assert.throws(() => sourceOf('/etc/crontab'), { code: 'invalid_usage' })
})

test('only explicit output and installation write data, keep a private original and refuse stale edits', (t) => {
  const home = temporary(t)
  const dest = join(home, 'cron preview')
  const plan = planCrontab(original)
  exportPlan(dest, plan)
  assert.equal(sourceOf(dest), plan.rendered)
  assert.throws(() => exportPlan(dest, plan), { code: 'write_failed' })
  if (process.getuid) assert.equal(statSync(dest).mode & 0o777, 0o600)
  let value = original
  const system = (input) => (input === undefined ? value : (value = input))
  const backup = installPlan(original, plan, system, home)
  assert.equal(readFileSync(backup, 'utf8'), original)
  if (process.getuid) assert.equal(statSync(backup).mode & 0o777, 0o600)
  assert.equal(value, plan.rendered)
  assert.equal(installPlan(value, planCrontab(value), system, home), null)
  assert.throws(() => installPlan(original, plan, system, home), { code: 'crontab_changed' })
  const restore = planCrontab(value, { remove: true })
  installPlan(value, restore, system, home)
  assert.equal(value, original)
  let reads = 0
  assert.throws(
    () => installPlan(original, plan, () => (++reads === 1 ? original : 'concurrent edit'), home),
    { code: 'crontab_changed' },
  )
  assert.equal(reads, 2)
})

test('a local list or preview never authenticates, writes, or discloses command arguments', async (t) => {
  const cwd = temporary(t)
  const path = join(cwd, 'jobs')
  writeFileSync(path, original)
  for (const args of [
    ['list'],
    ['sync', '--file', path],
    ['sync', '--json'],
    ['unsync', '--json'],
  ]) {
    let result
    const code = await handle(
      args,
      {},
      {
        system: (input) => {
          assert.equal(input, undefined)
          return original
        },
        client: {},
        send: () => assert.fail(),
        store: {},
        output: (value) => (result = value),
      },
    )
    assert.equal(code, 0)
    assert.doesNotMatch(result, /never-print-this|\/opt|echo|--private/)
    if (args.includes('--json')) assert.equal(JSON.parse(result).ok, true)
  }
  assert.equal(sourceOf(path), original)
})

test('remote preview, apply and retry preserve unrelated jobs and local settings', async () => {
  const app = { id: 'app' }
  const requests = []
  const existing = [
    { id: 'first', monitorKey: 'daily', schedule: '@monthly' },
    { id: 'extra', monitorKey: 'unrelated' },
  ]
  const client = {
    list: async () => existing,
    call: async (name, args) => {
      if (name === 'get_context') return { permissions: { create: true, update: true } }
      requests.push({ name, args })
      if (name === 'update_job') existing[0].schedule = args.request.schedule
      if (name === 'create_job') existing.push({ ...args.request, id: 'third' })
    },
  }
  const jobs = planCrontab(original).jobs
  const preview = await syncJobs(client, app, jobs, false)
  assert.deepEqual(
    preview.map((row) => row.action),
    ['update', 'create'],
  )
  assert.equal(requests.length, 0)
  await syncJobs(client, app, jobs, true)
  assert.deepEqual(
    requests.map((r) => r.name),
    ['update_job', 'create_job'],
  )
  assert.deepEqual(requests[0].args, { jobId: 'first', request: { schedule: '0 7 * * MON-FRI' } })
  assert.doesNotMatch(JSON.stringify(requests), /never-print-this|private|\/opt|echo/)
  await syncJobs(client, app, jobs, true)
  assert.equal(requests.length, 2)
})

test('shortcuts already stored in expanded form are unchanged', async () => {
  const jobs = planCrontab('# cronradar: nightly\n@daily task\n').jobs
  const changes = await syncJobs(
    { list: async () => [{ monitorKey: 'nightly', schedule: '0 0 * * *' }] },
    { id: 'test' },
    jobs,
    false,
  )
  assert.equal(changes[0].action, 'unchanged')
})

test('missing permissions, partial sync, wrong time zone and mismatched apps block installation', async (t) => {
  const home = temporary(t)
  for (const issue of [
    'permission_denied',
    'partial_sync',
    'timezone_mismatch',
    'application_mismatch',
    'cron_environment',
  ]) {
    const writes = []
    let modified = 0,
      result
    const client = {
      list: async (name) =>
        name === 'list_applications' ? [{ id: 'project', timezone: 'UTC' }] : [],
      call: async (name) => {
        if (name === 'get_context')
          return { permissions: { create: issue !== 'permission_denied' } }
        if (++modified === 2) throw new Error('never-print-this')
      },
    }
    const exit = await handle(
      [
        'sync',
        '--apply',
        '--install',
        '--app',
        'project',
        '--timezone',
        issue === 'timezone_mismatch' ? 'Europe/Paris' : 'UTC',
        '--json',
      ],
      issue === 'cron_environment' ? { CRONRADAR_API_KEY: 'ck_app_example' } : {},
      {
        client,
        home,
        store: { monitor: { read: () => ({ key: 'local' }) } },
        system: (input) => (input === undefined ? original : writes.push(input)),
        reportingApplication: async () => (issue === 'application_mismatch' ? 'other' : 'project'),
        output: (value) => (result = JSON.parse(value)),
      },
    )
    assert.equal(exit, 1)
    assert.equal(result.code, issue)
    assert.equal(writes.length, 0)
    assert.equal(modified, issue === 'partial_sync' ? 2 : 0)
    assert.doesNotMatch(result.message, /never-print-this|private/)
  }
})
