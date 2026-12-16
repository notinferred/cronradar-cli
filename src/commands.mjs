import { clean, consoleUrl, localStore, openBrowser, Problem, usage } from './local.mjs'
import {
  chooseApplication,
  selectJob,
  summarizeApp,
  summarizeJob,
  workspace,
} from './workspace.mjs'
import { sourceOf, exportPlan, planCrontab, installPlan, syncJobs } from './crontab.mjs'
import { sdkChoices } from './sdk.mjs'
import { parseCommand } from './options.mjs'
import { ask, sessionCommand } from './setup.mjs'

const providers = new Set([
  'email',
  'slack',
  'discord',
  'webhook',
  'pagerduty',
  'microsoftteams',
  'googlechat',
  'lark',
  'telegram',
  'opsgenie',
  'jiraservicemanagement',
  'splunkoncall',
  'datadogoncall',
])
const aliases = new Map([
  ['teams', 'microsoftteams'],
  ['jira', 'jiraservicemanagement'],
  ['datadog', 'datadogoncall'],
  ['splunk', 'splunkoncall'],
  ['other', 'webhook'],
])

function getProvider(name) {
  if (!name) return null
  const normalized = name.toLowerCase().replace(/[ .-]/g, '')
  const id = aliases.get(normalized) ?? normalized
  if (!providers.has(id)) throw usage('Choose a destination from cronradar connect --help.')
  return id
}

async function application({ client, flags, store }, fallback) {
  const id = flags.app || fallback || store.account.read()?.applicationId
  return chooseApplication(await client.list('list_applications'), id)
}

async function openSetup(options) {
  const { name, flags, args, client, store, open } = options
  const provider = name === 'connect' ? getProvider(args[0]) : null
  const app =
    flags.app || (name === 'connect' && store.account.read()?.applicationId)
      ? await application(options)
      : null
  const target = new URL(
    name === 'connect'
      ? '/integrations'
      : app
        ? '/applications/' + encodeURIComponent(app.id)
        : '/',
    consoleUrl,
  )
  if (name === 'connect') {
    if (provider) target.searchParams.set('provider', provider)
    if (app) target.searchParams.set('applicationId', app.id)
    if (store.account.read()) {
      if (provider) {
        const setup = await client.call('connect_integration', {
          provider,
          ...(app && { applicationId: app.id }),
        })
        const serverUrl = new URL(setup.setupUrl)
        if (
          serverUrl.origin !== consoleUrl ||
          serverUrl.pathname !== '/integrations' ||
          serverUrl.searchParams.get('provider') !== provider
        )
          throw new Problem('The setup link could not be verified.', 'invalid_response')
        const team = serverUrl.searchParams.get('teamId')
        if (team) target.searchParams.set('teamId', team)
        if (setup.scope === 'workspace') target.searchParams.delete('applicationId')
      } else {
        const context = await client.call('get_context')
        target.searchParams.set('teamId', context.team.id)
      }
    }
  }
  const opened = !flags['no-browser'] && !flags.json && (await open(target.href))
  return {
    opened,
    url: target.href,
    message:
      (opened ? 'Opened ' : 'Open ') +
      target.href +
      (name === 'connect' ? '\nChoose a destination in the browser and send a test.' : ''),
  }
}

function timezone(value) {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    throw usage('Choose a valid IANA time zone, such as Europe/London or UTC.')
  }
}

async function cronCommand(options) {
  const { flags, name, system, client, store, env, send, reportingApplication, home } = options
  const source = sourceOf(flags.file, system)
  const plan = planCrontab(source, { namespace: flags.namespace, remove: name === 'unsync' })
  const result = { items: plan.rows, changed: plan.changed, applied: false, installed: false }
  if (name === 'sync' && (flags.check || flags.apply || flags.install)) {
    let id
    if (flags.install) {
      if (
        env.CRONRADAR_CONFIG_DIR ||
        env.CRONRADAR_API_KEY !== undefined ||
        env.CRONRADAR_BASE_URL ||
        !store.monitor.read()?.key ||
        /^\s*(?:HOME|CRONRADAR_CONFIG_DIR|CRONRADAR_API_KEY|CRONRADAR_BASE_URL)\s*=/m.test(source)
      )
        throw new Problem(
          'Automatic installation needs the default local key from cronradar init and an unchanged cron home. Use --output for a custom scheduler environment.',
          'cron_environment',
        )
      if (/[/\\]_npx[/\\]/.test(import.meta.url))
        throw new Problem(
          'Install CronRadar globally before wrapping scheduled jobs.',
          'temporary_install',
        )
      id = await reportingApplication(env, send)
    }
    const app = await application(options, id)
    if (id && id !== app.id)
      throw new Problem(
        'The local reporting key belongs to a different application.',
        'application_mismatch',
      )
    if (timezone(flags.timezone) !== timezone(app.timezone))
      throw new Problem(
        'The cron host and application time zones differ. Check the application or specify the source host’s --timezone.',
        'timezone_mismatch',
      )
    result.application = summarizeApp(app)
    const changes = await syncJobs(client, app, plan.jobs, flags.apply)
    const actions = new Map(changes.map((c) => [c.line, c.action]))
    for (const row of result.items) if (row.key) row.action = actions.get(row.line)
    result.applied = !!flags.apply
  }
  if (flags.output) {
    exportPlan(flags.output, plan)
    result.output = clean(flags.output)
  }
  if (flags.install) {
    result.backup = installPlan(source, plan, system, home)
    result.installed = !!result.backup
  }
  const notes = [plan.jobs.length + ' jobs, ' + (plan.rows.length - plan.jobs.length) + ' skipped.']
  if (result.applied) notes.push('Remote changes applied.')
  if (result.output) notes.push('Private file written to ' + result.output + '.')
  if (result.installed) notes.push('Crontab installed. Backup at ' + result.backup + '.')
  else if (flags.install) notes.push('Crontab is up to date.')
  else if (!result.output && !result.applied) notes.push('Preview only.')
  if (name === 'sync' && !flags.install)
    notes.push('Use --apply to register monitors or --install to wrap this user’s commands.')
  if (name === 'unsync')
    notes.push('Remote monitors are unchanged. Pause them before stopping check-ins.')
  result.message = notes.join(' ')
  return result
}

async function remoteCommand(options) {
  const { client, name, args, flags, create, store } = options
  if (name === 'apps') {
    if (create) {
      const request = {
        name: args[1],
        environment: flags.environment,
        timezone: timezone(flags.timezone || 'UTC'),
      }
      return {
        items: [summarizeApp(await client.call('create_application', { request }))],
        message: 'Application created. Run cronradar init to verify reporting.',
      }
    }
    return {
      items: (await client.list('list_applications')).map(summarizeApp),
      message: 'Use --app with a name or ID to select an application.',
    }
  }
  if (name === 'integrations') {
    const app = flags.app || store.account.read()?.applicationId ? await application(options) : null
    const integrations = await client.call(
      'list_integrations',
      app ? { applicationId: app.id } : {},
    )
    const items = integrations.items.map((item) => ({
      id: clean(item.id),
      ...(item.label && { label: clean(item.label) }),
      ...(item.provider && item.label && { provider: clean(item.provider) }),
      configured: item.configured,
      enabled: item.enabled,
    }))
    return {
      scope: integrations.scope,
      items,
      message:
        integrations.scope === 'application'
          ? 'Run cronradar connect PROVIDER --app ' +
            clean(app?.id ?? 'ID') +
            ' to add a destination for this application.'
          : 'Run cronradar connect PROVIDER to add a destination for this workspace.',
    }
  }
  const app = await application(options)
  const applicationId = app.id
  if (name === 'jobs' && create) {
    const job = await client.call('create_job', {
      applicationId,
      request: { monitorKey: args[1], name: args[1], schedule: flags.schedule },
    })
    return {
      items: [summarizeJob(job)],
      message: 'Job created. Verify its first run with cronradar doctor --job KEY.',
    }
  }
  const jobs = await client.list('list_jobs', { applicationId })
  if (options.update) {
    const job = selectJob(jobs, args[1])
    const updated = await client.call('update_job', {
      jobId: job.id,
      request: { schedule: flags.schedule },
    })
    return {
      items: [summarizeJob(updated)],
      message: 'Expected schedule updated. Keep your scheduler in sync.',
    }
  }
  if (name === 'jobs')
    return {
      application: summarizeApp(app),
      items: jobs.map(summarizeJob),
      message: clean(app.name) + ' · ' + jobs.length + ' jobs.',
    }
  const job = selectJob(jobs, args[0])
  const jobId = job.id
  if (name === 'history' || name === 'alerts') {
    const batch = await client.call(name === 'history' ? 'list_check_ins' : 'list_alerts', {
      jobId,
      limit: Number(flags.limit || 20),
      offset: 0,
    })
    const items = batch.items.map((item) =>
      name === 'history'
        ? { receivedAt: item.receivedAt, type: clean(item.type), attempt: item.attempt }
        : {
            triggeredAt: item.triggeredAt,
            type: clean(item.type),
            status: clean(item.status),
            downtimeSeconds: item.downtimeSeconds,
          },
    )
    return {
      job: summarizeJob(job),
      items,
      message:
        clean(job.monitorKey) +
        ' · ' +
        items.length +
        (name === 'alerts' ? ' alerts.' : ' check-ins.'),
    }
  }
  const current =
    name === 'job'
      ? job
      : await client.call(name + '_job', {
          jobId,
          ...(flags.until && { until: new Date(flags.until).toISOString() }),
        })
  return { application: summarizeApp(app), items: [summarizeJob(current)] }
}

async function dispatch(options) {
  const { name, args, cwd } = options
  if (['login', 'logout', 'whoami', 'init', 'forget-key'].includes(name))
    return sessionCommand(options)
  if (['list', 'sync', 'unsync'].includes(name)) return cronCommand(options)
  if (['dashboard', 'connect'].includes(name)) return openSetup(options)
  if (name === 'sdk') {
    const choices = sdkChoices(args[0], cwd)
    const stack = choices.items.length === 1 ? choices.items[0].id : null
    return {
      ...choices,
      message:
        stack === 'kubernetes'
          ? "Check the first sync.\nkubectl logs --namespace cronradar deployment/cronradar-kubernetes | grep 'registry synced'"
          : stack === 'sidekiq'
            ? 'Set CRONRADAR_API_KEY for Sidekiq. Rails registers the gem automatically. In plain Ruby, call CronRadar::Sidekiq.setup. Restart Sidekiq and check the next scheduled run.'
            : 'Set CRONRADAR_API_KEY in your application environment. Run one scheduled job, then use cronradar doctor --job KEY to check it.',
    }
  }
  return remoteCommand(options)
}

function render(result, command) {
  const lines = []
  if (command === 'sdk') {
    for (const sdk of result.items) {
      lines.push(sdk.name + ' · ' + sdk.mode)
      if (sdk.prepare) {
        lines.push(
          'Check your kubectl context and set CRONRADAR_API_KEY for this cluster.',
          'Skip Secret creation if cronradar-api-key already exists.',
          sdk.prepare,
          '',
        )
      }
      lines.push(sdk.install, sdk.docs, '')
    }
    lines.push(result.message)
    return lines.join('\n')
  }
  if (result.items?.length) {
    const columns = [...new Set(result.items.flatMap((row) => Object.keys(row)))].filter((key) =>
      result.items.some((row) => row[key] != null),
    )
    const table = [
      columns.map((key) => key.replace(/[A-Z]/g, (match) => ' ' + match).toUpperCase()),
      ...result.items.map((row) => columns.map((key) => clean(row[key] ?? '–'))),
    ]
    const widths = columns.map((_, i) => Math.max(...table.map((row) => row[i].length)))
    for (const row of table)
      lines.push(
        row
          .map((value, i) => value.padEnd(widths[i]))
          .join('  ')
          .trimEnd(),
      )
  }
  if (result.message) lines.push(result.message)
  return lines.join('\n')
}

export async function handle(argv, env = process.env, settings = {}) {
  const {
    output = (value) => process.stdout.write(value + '\n'),
    info = (value) => process.stderr.write(value + '\n'),
    send = fetch,
    open = openBrowser,
    version,
  } = settings
  let command
  try {
    const parsed = parseCommand(argv)
    if (parsed.help || parsed.version) {
      output(parsed.help ?? version)
      return 0
    }
    command = parsed.name
    const store = settings.store ?? localStore(env)
    const client = settings.client ?? workspace(store, send)
    const result = await dispatch({
      ask,
      ...settings,
      ...parsed,
      store,
      client,
      env,
      send,
      open,
      info,
    })
    output(
      parsed.flags.json
        ? JSON.stringify({ schemaVersion: 1, command, ok: true, ...result })
        : render(result, command),
    )
    return 0
  } catch (error) {
    const problem =
      error instanceof Problem
        ? error
        : new Problem(
            'Could not finish this request. Check the local settings and workspace access.',
          )
    if (argv.includes('--json'))
      output(
        JSON.stringify({
          schemaVersion: 1,
          command,
          ok: false,
          code: problem.code,
          message: problem.message,
        }),
      )
    else info('[CronRadar] ' + problem.message)
    return problem.exit
  }
}
