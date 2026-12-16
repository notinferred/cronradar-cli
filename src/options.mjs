import { usage } from './local.mjs'
import { validIdentifier, validSchedule } from './schedule.mjs'

const descriptions = {
  login: [
    '[--no-browser]',
    'Approve workspace access in your browser. Select write access to register jobs or set up a machine key.',
  ],
  'forget-key': [
    '[--yes]',
    'Remove the locally saved reporting key after confirmation. This stops local reporting. Revoke the key separately in the application.',
  ],
  logout: [
    '',
    'Disconnect the browser login. Scheduled jobs keep their independent reporting key.',
  ],
  whoami: ['', 'Show the connected workspace, access level and selected application.'],
  init: [
    '[--app NAME_OR_ID] [--no-browser] [--create-key]',
    'Sign in, choose an application and verify this machine. An admin can confirm creation of a private reporting key. --create-key confirms that step in advance.',
  ],
  apps: [
    '[create NAME [--environment ENV] [--timezone AREA/CITY]]',
    'List applications or create one. Default time zone for a new application is UTC.',
  ],
  jobs: [
    '[create KEY --schedule CRON | update KEY --schedule CRON] [--app NAME_OR_ID]',
    'Show job health, add a job or change the expected schedule.',
  ],
  job: ['KEY [--app NAME_OR_ID]', 'Inspect a job by its key or ID.'],
  pause: [
    'KEY [--until ISO_DATE] [--app NAME_OR_ID]',
    'Pause monitoring for a job, optionally until a future timestamp with a time zone.',
  ],
  resume: ['KEY [--app NAME_OR_ID]', 'Resume monitoring for a paused job.'],
  alerts: [
    'KEY [--limit N] [--app NAME_OR_ID]',
    'List recent alerts for a job, 20 by default and 100 at most.',
  ],
  history: [
    'KEY [--limit N] [--app NAME_OR_ID]',
    'List recent check-ins for a job, 20 by default and 100 at most.',
  ],
  integrations: ['[--app NAME_OR_ID]', 'See which destinations are connected and enabled.'],
  connect: [
    '[PROVIDER] [--app NAME_OR_ID] [--no-browser]',
    'Open provider setup for Slack, PagerDuty, Discord, email, Teams, Google Chat, Lark, Telegram, Opsgenie, Jira Service Management, Splunk On-Call, Datadog On-Call or a webhook. Confirm in the browser.',
  ],
  dashboard: ['[--app NAME_OR_ID] [--no-browser]', 'Open CronRadar in your browser.'],
  sdk: [
    '[STACK]',
    'Show setup commands and guides for the current directory or a specific stack. Choose hangfire, quartz, celery, laravel, node, bullmq, node-cron, dotnet, python, php, kubernetes or sidekiq. No files are changed.',
  ],
  list: [
    '[--file PATH] [--namespace NAME]',
    'Read your user crontab or a file (- for stdin). Show keys, schedules and skipped lines locally.',
  ],
  sync: [
    '[--file PATH] [--namespace NAME] [--app NAME_OR_ID] [--check | --apply] [--timezone AREA/CITY] [--output PATH | --install]',
    'Start with a local preview. --check compares with CronRadar. --apply creates missing monitors and updates changed schedules. Neither removes jobs.\n--output writes a new private file. --install wraps only the current user’s crontab after a private backup and a reporting key check. Use the actual cron host time zone for --timezone.',
  ],
  unsync: [
    '[--file PATH] [--output PATH | --install]',
    'Preview removal of generated wrappers. --output writes a separate file. --install backs up and restores the original commands. Remote monitors are kept.',
  ],
}
const booleanFlags = new Set([
  'json',
  'no-browser',
  'create-key',
  'check',
  'apply',
  'install',
  'yes',
])
const aliases = new Map([
  ['dash', 'dashboard'],
  ['status', 'whoami'],
  ['check-ins', 'history'],
  ['signup', 'login'],
])

export function parseCommand(argv) {
  let [word, ...rest] = argv
  const help = word === 'help'
  if (help) word = rest.shift()
  if (word === 'auth') {
    if (!rest.length || rest[0] === '--help' || rest[0] === '-h' || help)
      return { help: 'Usage: cronradar auth login | status | logout' }
    word = rest.shift()
    if (!['login', 'status', 'logout'].includes(word))
      throw usage('Use cronradar auth login, status or logout.')
  }
  const name = aliases.get(word) ?? word
  if (!Object.hasOwn(descriptions, name))
    throw usage('Unknown command. Use cronradar --help for examples.')
  const [syntax, summary] = descriptions[name]
  const hint = 'Use cronradar ' + name + ' --help for the supported syntax.'
  if (help || rest.some((flag) => flag === '--help' || flag === '-h'))
    return { help: 'Usage: cronradar ' + name + ' ' + syntax + ' [--json]\n\n' + summary }
  if (rest.length === 1 && ['--version', '-v'].includes(rest[0])) return { version: true }
  const allowed = new Set([
    'json',
    ...(syntax.match(/--[a-z-]+/g) ?? []).map((flag) => flag.slice(2)),
  ])
  const flags = Object.create(null)
  const args = []
  while (rest.length) {
    const input = rest.shift()
    if (!input.startsWith('-')) {
      if (!validIdentifier(input, 100)) throw usage('Choose a nonempty name up to 100 characters.')
      args.push(input)
      continue
    }
    const [key] = input.split('=', 1)
    const option = key.slice(2)
    if (!key.startsWith('--') || !allowed.has(option) || Object.hasOwn(flags, option))
      throw usage(hint)
    if (booleanFlags.has(option)) {
      if (key !== input) throw usage(hint)
      flags[option] = true
    } else {
      const value = key === input ? rest.shift() : input.slice(key.length + 1)
      if (
        !value ||
        value.startsWith('--') ||
        !validIdentifier(value, ['file', 'output'].includes(option) ? 4096 : 100)
      )
        throw usage('Missing or invalid option value. ' + hint)
      flags[option] = value
    }
  }
  const create = args.length === 2 && args[0] === 'create'
  const update = name === 'jobs' && args.length === 2 && args[0] === 'update'
  if (name === 'jobs' || name === 'apps') {
    if (
      (args.length && !create && !update) ||
      (!create && !update && (flags.schedule || flags.timezone || flags.environment))
    )
      throw usage(hint)
    if (name === 'jobs' && (create || update) && !validSchedule(flags.schedule))
      throw usage('Supply a five-field --schedule or a shortcut such as @daily.')
    if (flags.environment?.length > 50) throw usage(hint)
  } else if (['job', 'pause', 'resume', 'alerts', 'history'].includes(name)) {
    if (args.length !== 1) throw usage(hint)
  } else if (args.length > (['connect', 'sdk'].includes(name) ? 1 : 0)) throw usage(hint)
  if (flags.limit && (!/^\d+$/.test(flags.limit) || +flags.limit < 1 || +flags.limit > 100))
    throw usage('Choose a --limit from 1 to 100.')
  if (
    flags.until &&
    (!/T.+(?:Z|[+-]\d\d:\d\d)$/i.test(flags.until) || !(Date.parse(flags.until) > Date.now()))
  )
    throw usage('Supply a future --until timestamp with a time zone.')
  if (flags.install && (flags.file || flags.output || flags.check))
    throw usage('Use --install only with the current user’s crontab. Use --output for files.')
  if (flags.apply && flags.check) throw usage('Use --check to preview or --apply to register jobs.')
  if (
    name === 'sync' &&
    !flags.check &&
    !flags.apply &&
    !flags.install &&
    (flags.app || flags.timezone)
  )
    throw usage('Use --check to compare with an application, or --apply to register jobs.')
  return { name, flags, args, create, update }
}
