import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handle } from '../src/commands.mjs'
import { parseCommand } from '../src/options.mjs'
import { sdkChoices } from '../src/sdk.mjs'

const apps = [
  { id: 'one', name: 'Worker', environment: 'production', timezone: 'UTC' },
  { id: 'two', name: 'Worker', environment: 'staging', timezone: 'UTC' },
]
const jobs = [
  {
    id: 'job-id',
    monitorKey: 'invoices',
    name: 'Invoices',
    schedule: '@daily',
    status: 'healthy',
    isPaused: false,
  },
]
function fixture(applicationId) {
  const calls = []
  const client = {
    list: async (name, args) => {
      if (name === 'list_applications') return apps
      assert.equal(name, 'list_jobs')
      assert.equal(args.applicationId, 'one')
      return jobs
    },
    call: async (name, args) => {
      calls.push({ name, args })
      if (name === 'connect_integration')
        return {
          setupUrl:
            'https://app.cronradar.com/integrations?provider=' +
            args.provider +
            '&teamId=workspace',
          scope: 'workspace',
        }
      if (name === 'list_integrations')
        return { items: [{ id: 'email', enabled: true, configured: true, secret: 'private' }] }
      if (name === 'list_alerts' || name === 'list_check_ins')
        return { items: [{ type: 'test', message: 'private' }] }
      if (name === 'create_application') return apps[0]
      return { ...jobs[0], isPaused: name === 'pause_job', ...args.request }
    },
  }
  const store = { account: { read: () => ({ clientId: 'signed-in', applicationId }) } }
  async function invoke(...args) {
    let result
    const exit = await handle(
      [...args, '--json'],
      {},
      {
        client,
        store,
        open: () => assert.fail(),
        output: (value) => {
          assert.doesNotMatch(value, /private|ck_app/)
          result = JSON.parse(value)
        },
      },
    )
    return { ...result, exit }
  }
  return { invoke, client, calls }
}

test('workspace selection fails closed when names are ambiguous, then scopes all job commands by ID', async () => {
  const { invoke, calls } = fixture()
  assert.equal((await invoke('jobs')).code, 'application_required')
  assert.equal((await invoke('pause', 'invoices', '--app', 'Worker')).code, 'application_required')
  assert.equal(calls.length, 0)
  assert.equal((await invoke('job', 'invoices', '--app', 'one')).items[0].key, 'invoices')
  assert.equal((await invoke('pause', 'invoices', '--app', 'one')).items[0].status, 'paused')
  assert.equal((await invoke('resume', 'job-id', '--app=one')).items[0].status, 'healthy')
  assert.equal((await invoke('alerts', 'invoices', '--limit', '2', '--app', 'one')).exit, 0)
  assert.equal((await invoke('history', 'invoices', '--app', 'one')).exit, 0)
  assert.equal((await invoke('resume', 'unknown', '--app', 'one')).code, 'job_not_found')
  assert.deepEqual(
    calls.map((call) => call.name),
    ['pause_job', 'resume_job', 'list_alerts', 'list_check_ins'],
  )
  assert.deepEqual(calls[2].args, { jobId: 'job-id', limit: 2, offset: 0 })
})

test('job and app creation and targeted updates send only the requested values', async () => {
  const { invoke, calls } = fixture()
  await invoke('apps', 'create', 'Worker', '--environment', 'production')
  await invoke('jobs', 'create', 'backups', '--schedule', '0 2 * * *', '--app', 'one')
  await invoke('jobs', 'update', 'invoices', '--schedule', '@monthly', '--app', 'one')
  assert.deepEqual(calls, [
    {
      name: 'create_application',
      args: { request: { name: 'Worker', environment: 'production', timezone: 'UTC' } },
    },
    {
      name: 'create_job',
      args: {
        applicationId: 'one',
        request: { name: 'backups', monitorKey: 'backups', schedule: '0 2 * * *' },
      },
    },
    { name: 'update_job', args: { jobId: 'job-id', request: { schedule: '@monthly' } } },
  ])
})

test('connect always opens the trusted workspace and requires the user to finish in the browser', async () => {
  const { invoke, client, calls } = fixture()
  for (const provider of [
    'pagerduty',
    'slack',
    'discord',
    'email',
    'googlechat',
    'teams',
    'other',
    'telegram',
    'lark',
    'jira',
    'opsgenie',
    'splunk',
    'datadog',
  ]) {
    const result = await invoke('connect', provider, '--app', 'one')
    assert.equal(result.opened, false)
    const target = new URL(result.url)
    assert.equal(target.origin, 'https://app.cronradar.com')
    assert.equal(target.searchParams.has('applicationId'), false)
    assert.equal(target.searchParams.get('provider'), calls.at(-1).args.provider)
    assert.equal(target.searchParams.get('teamId'), 'workspace')
  }
  assert.equal((await invoke('integrations')).items[0].id, 'email')
  assert.equal((await invoke('connect', 'unknown')).exit, 2)
  client.call = async () => ({ setupUrl: 'https://unrelated.example/integrations?provider=slack' })
  assert.equal((await invoke('connect', 'slack')).code, 'invalid_response')
})

test('invalid flags, credentials, unsafe names and contradictory sync requests fail before writes', () => {
  for (const args of [
    ['__proto__'],
    ['constructor'],
    ['sync', '--apply', '--check'],
    ['sync', '--install', '--file', 'jobs'],
    ['connect', 'slack', 'email'],
    ['jobs', 'create', 'one'],
    ['history', 'id', '--limit', '-1'],
    ['pause', 'id', '--until', '2024-03-10'],
    ['apps', 'create', 'ck_app_private'],
    ['resume', 'one', '--app', 'one', '--app=two'],
    ['whoami', '--json=yes'],
    ['sync', '--install', '--output', 'jobs'],
    ['init', '--app'],
    ['auth', 'unsupported'],
  ])
    assert.throws(() => parseCommand(args), { code: 'invalid_usage' })
})

test('SDK detection prefers scheduler packages without executing project code', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cronradar-sdk-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'pyproject.toml'), '[project]\ndependencies = ["celery"]\n')
  writeFileSync(join(dir, 'requirements.txt'), 'requests')
  writeFileSync(join(dir, 'package.json'), '{"scripts":{"install":"exit 1"}}')
  writeFileSync(join(dir, 'Worker.csproj'), '<PackageReference Include="Hangfire" />')
  writeFileSync(join(dir, 'composer.json'), '{"require":{"laravel/framework":"^13.0"}}')
  const result = sdkChoices(undefined, dir)
  assert.equal(result.detected, true)
  assert.deepEqual(
    result.items.map((item) => item.id),
    ['hangfire', 'celery', 'laravel', 'node'],
  )
  writeFileSync(join(dir, 'Gemfile'), 'gem "sidekiq-cron"')
  const ruby = sdkChoices('sidekiq', dir).items[0]
  assert.equal(ruby.install, 'bundle add cronradar-sidekiq')
  assert.deepEqual(
    sdkChoices(undefined, dir).items.find((item) => item.id === 'sidekiq'),
    ruby,
  )
  assert.equal(sdkChoices('Node.js', dir).items[0].id, 'node')
  assert.throws(() => sdkChoices('toString', dir), { code: 'invalid_usage' })
})

test('saved applications scope both destination listing and browser setup, with explicit overrides', async () => {
  const { invoke, calls } = fixture('one')
  assert.equal((await invoke('integrations')).exit, 0)
  const connect = await invoke('connect', 'slack')
  assert.equal(connect.exit, 0)
  assert.equal(new URL(connect.url).searchParams.has('applicationId'), false)
  assert.equal((await invoke('integrations', '--app', 'two')).exit, 0)
  assert.deepEqual(
    calls.map((call) => call.args.applicationId),
    ['one', 'one', 'two'],
  )
})

test('Node scheduler detection reads actual dependencies and shows one copyable command', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cronradar-node-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const scheduler of ['node-cron', 'bullmq']) {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { [scheduler]: '*' } }))
    const { items } = sdkChoices(undefined, dir)
    assert.deepEqual(items, sdkChoices(scheduler, dir).items)
    assert.equal(items[0].mode, 'discovery')
    assert.equal(items[0].id, 'node-discovery')
    assert.equal(items[0].install, 'npm install cronradar-node-discovery cronradar')
  }
  writeFileSync(
    join(dir, 'package.json'),
    '{"scripts":{"test":"bullmq"},"description":"node-cron"}',
  )
  assert.equal(sdkChoices(undefined, dir).items[0].id, 'node')
  assert.equal(
    sdkChoices('k8s', dir).items[0].docs,
    'https://docs.cronradar.com/integrations/kubernetes',
  )
  let text
  assert.equal(
    await handle(
      ['sdk', 'bullmq'],
      {},
      {
        cwd: dir,
        output: (line) => {
          text = line
        },
      },
    ),
    0,
  )
  assert.match(
    text,
    /\nnpm install cronradar-node-discovery cronradar\nhttps:\/\/docs.cronradar.com\/integrations\/node-discovery\n/,
  )
})

test('Kubernetes setup prints Secret and Helm commands without a build or credentials', async () => {
  const {
    items: [guide],
  } = sdkChoices('k8s')
  assert.match(guide.prepare, /kubectl create secret generic cronradar-api-key/)
  assert.match(guide.prepare, /--from-file=api-key=\/dev\/stdin/)
  assert.match(
    guide.install,
    /^helm upgrade --install cronradar-kubernetes https:\/\/github\.com\//,
  )
  assert.doesNotMatch(guide.install, /image\.repository|docker |CRONRADAR_API_KEY/)
  let text
  const exit = await handle(
    ['sdk', 'kubernetes'],
    { CRONRADAR_API_KEY: 'ck_app_local_fixture' },
    {
      output: (line) => {
        text = line
      },
    },
  )
  assert.equal(exit, 0)
  assert.ok(text.includes(guide.prepare) && text.includes(guide.install))
  assert.ok(text.indexOf(guide.prepare) < text.indexOf(guide.install))
  assert.doesNotMatch(text, /ck_app_local_fixture/)
  assert.match(text, /kubectl logs .*registry synced/)
})
