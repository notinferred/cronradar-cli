import { isSea } from 'node:sea'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clean, Problem, usage } from './local.mjs'
import { expandedSchedule, validSchedule } from './schedule.mjs'

const limit = 2 * 1024 * 1024
const binary = isSea() ? '' : fileURLToPath(new URL('../bin/cronradar.mjs', import.meta.url))
const safeName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const tag = / # cronradar:v1 ([a-zA-Z0-9_.-]{1,100})$/
const special = /[\0\r\n%]/
const printableName = (value) =>
  safeName.test(value) && !/(?:ck_app_|cr_agent_|github_pat_|^sk_)/i.test(value)
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 10)

// Node resolves symlinks before setting execPath. Homebrew removes old
// Cellar versions during upgrades, but keeps the opt link on the active one.
function stableExecutable(executable) {
  const match = /^(\/.*)\/Cellar\/(cronradar|node(?:@\d+)?)\/[^/]+\/bin\/(cronradar|node)$/.exec(
    executable,
  )
  if (!match) return executable
  const [, prefix, formula, name] = match
  if (formula.split('@')[0] !== name) return executable
  const candidate = join(prefix, 'opt', formula, 'bin', name)
  try {
    if (realpathSync(candidate) === executable) return candidate
  } catch {
    // An unlinked installation must keep the exact path the user chose.
  }
  return executable
}

function wrap(command, key, schedule, node, bin) {
  // Keep the original shell command as a single argument. If the executable
  // has gone away, the scheduler still invokes the job through its own shell.
  const binaryCheck = bin ? ' && [ -r ' + quote(bin) + ' ]' : ''
  const commandLine = quote(node) + (bin ? ' ' + quote(bin) : '')
  const prefix =
    'if [ -x ' +
    quote(node) +
    ' ]' +
    binaryCheck +
    '; then set -- ' +
    commandLine +
    ' run --job ' +
    quote(key) +
    ' --schedule ' +
    quote(schedule) +
    ' --; else set --; fi; '
  return prefix + 'exec "$@" "${SHELL:-/bin/sh}" -c ' + quote(command) + ' # cronradar:v1 ' + key
}

function unwrap(command) {
  const marker = tag.exec(command)
  if (!marker) return null
  const end = '; else set --; fi; exec "$@" "${SHELL:-/bin/sh}" -c '
  const cut = command.indexOf(end)
  if (!command.startsWith('if [ -x ') || cut < 0) return null
  const original = command.slice(cut + end.length, marker.index)
  if (!original.startsWith("'") || !original.endsWith("'")) return null
  const decoded = original.slice(1, -1).replaceAll("'\\''", "'")
  if (
    quote(decoded) !== original ||
    !command.slice(0, cut).includes(' run --job ' + quote(marker[1]) + ' --schedule ')
  )
    return null
  return { key: marker[1], command: decoded }
}

// Only the schedule and a safe, stable key leave the host. Keep the rendered
// crontab out of summaries and never evaluate input while reading a schedule.
export function planCrontab(
  source,
  { node = process.execPath, bin = binary, namespace = '', remove = false } = {},
) {
  if (Buffer.byteLength(source) > limit || source.includes('\0') || source.includes('\ufffd'))
    throw new Problem('Expected a UTF-8 crontab of at most 2 MB.', 'invalid_crontab')
  if (namespace && (!printableName(namespace) || namespace.length > 32))
    throw usage('Choose a short alphanumeric --namespace.')
  if ([node, bin].some((value) => special.test(value)))
    throw new Problem('The CLI location cannot be represented in a crontab.', 'invalid_path')
  const executable = stableExecutable(node)
  const rows = []
  const counts = new Map()
  const lines = source.split('\n')
  let directive
  let timezone = false
  let invalidShell = false
  const rendered = lines
    .map((input, i) => {
      const line = input.replace(/\r$/, '')
      const suffix = input.slice(line.length)
      const number = i + 1
      const comment = /^\s*#\s*cronradar:\s*(\S+)\s*$/i.exec(line)
      if (comment) {
        directive = comment[1]
        return input
      }
      if (!line.trim() || /^\s*#/.test(line)) return input
      const assignment = /^\s*([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line)
      if (assignment) {
        const value = assignment[2].trim().replace(/^['"]|['"]$/g, '')
        if (assignment[1] === 'CRON_TZ') timezone = !!value
        if (assignment[1] === 'SHELL')
          invalidShell = !/^\/(?:[a-z0-9._-]+\/)*(?:bash|sh|dash|ksh|zsh)$/.test(value)
        return input
      }
      const custom = directive
      directive = undefined
      const skip = (reason) => {
        rows.push({ line: number, state: 'skipped', reason })
        return input
      }
      if (!remove && custom === 'skip') return skip('excluded by comment')
      const fields = /^(\s*(?:@\w+|\S+(?:[ \t]+\S+){4})[ \t]+)(.+)$/.exec(line)
      if (!fields) return skip('unknown entry')
      const [, prefix, current] = fields
      const schedule = prefix.trim().replace(/[ \t]+/g, ' ')
      const previous = unwrap(current)
      if (remove && previous) {
        rows.push({ line: number, key: previous.key, schedule, state: 'unwrapped' })
        return prefix + previous.command + suffix
      }
      if (remove) return input
      if (
        !validSchedule(schedule) ||
        schedule.length > 100 ||
        /\/(?:-|\+?0+(?:$|\D))/.test(schedule)
      )
        return skip('unsupported schedule')
      if (timezone) return skip('CRON_TZ requires an application time zone review')
      if (invalidShell) return skip('non-POSIX shell')
      if (special.test(current) || /\\\s*$/.test(current))
        return skip('cron input or multiline command')
      if (
        !previous &&
        (/\bcronradar(?:\.mjs)?['"]?\s+(?:exec|run|ping)\b/i.test(current) || tag.test(current))
      )
        return skip('already instrumented')
      const command = previous?.command ?? current
      const program = basename(command.trim().split(/\s+/)[0])
      const stem =
        /^[a-z][a-z0-9._-]{0,31}$/i.test(program) && printableName(program) ? program : 'job'
      const duplicates = (counts.get(command) || 0) + 1
      counts.set(command, duplicates)
      const name = stem + '-' + fingerprint(command) + (duplicates > 1 ? '-' + duplicates : '')
      const key = previous?.key ?? (namespace ? namespace + '-' : '') + (custom || name)
      if (!printableName(key)) return skip('invalid key comment')
      const next = prefix + wrap(command, key, schedule, executable, bin)
      if (Buffer.byteLength(next) > 990) return skip('line would exceed cron limits')
      rows.push({
        line: number,
        key,
        schedule,
        state: next === line ? 'managed' : previous ? 'changed' : 'ready',
      })
      return next + suffix
    })
    .join('\n')
  const jobs = rows.filter((r) => r.key)
  if (new Set(jobs.map((job) => job.key)).size !== jobs.length)
    throw new Problem(
      'Duplicate job key. Put a unique # cronradar: NAME before each matching line.',
      'duplicate_job',
    )
  return { rows, jobs, rendered, changed: rendered !== source }
}

function systemCrontab(input) {
  try {
    return execFileSync('crontab', input === undefined ? ['-l'] : ['-'], {
      input,
      encoding: 'utf8',
      maxBuffer: limit,
      timeout: 10000,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch {
    throw new Problem(
      input === undefined
        ? 'Cannot read this user’s crontab. Supply a user crontab with --file PATH.'
        : 'Could not install the crontab. The local backup has been retained.',
      'crontab_failed',
    )
  }
}

export function sourceOf(file, system = systemCrontab) {
  if (!file) return system()
  if (
    file !== '-' &&
    (resolve(file) === '/etc/crontab' || resolve(file).startsWith('/etc/cron.d/'))
  )
    throw usage('Only per-user crontabs are supported. System tables have a separate user column.')
  try {
    if (file !== '-' && lstatSync(file).size > limit) throw new Error()
    return readFileSync(file === '-' ? 0 : file, 'utf8')
  } catch {
    throw new Problem('Could not read the crontab. Check the file path and size.', 'read_failed')
  }
}

export function exportPlan(path, plan) {
  try {
    writeFileSync(path, plan.rendered, { flag: 'wx', mode: 0o600 })
  } catch {
    throw new Problem(
      'Choose a new writable --output path. Existing files are never overwritten.',
      'write_failed',
    )
  }
}

// This function is reached only with an explicit --install. Refuse to
// overwrite concurrent edits or to replace a table with a different file.
export function installPlan(original, plan, system = systemCrontab, home = homedir()) {
  if (!plan.changed) return null
  if (!original.endsWith('\n'))
    throw new Problem('Fix the missing final newline before installing.', 'invalid_crontab')
  const directory = join(home, '.config', 'cronradar', 'backups')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (
    !info.isDirectory() ||
    (typeof process.getuid === 'function' && (info.uid !== process.getuid() || info.mode & 0o077))
  )
    throw new Problem(
      'The private crontab backup directory must belong to this user and be mode 0700.',
      'unsafe_backup',
    )
  const file = join(
    directory,
    'crontab-' + Date.now() + '-' + randomBytes(5).toString('hex') + '.bak',
  )
  if (system() !== original)
    throw new Problem('The crontab changed during review. Preview it again.', 'crontab_changed')
  writeFileSync(file, original, { mode: 0o600, flag: 'wx' })
  if (readFileSync(file, 'utf8') !== original || system() !== original)
    throw new Problem(
      'The crontab or its backup changed. No installation attempted.',
      'crontab_changed',
    )
  system(plan.rendered)
  if (system() !== plan.rendered)
    throw new Problem(
      'Could not verify the installed crontab. Check the latest backup in ~/.config/cronradar/backups.',
      'unverified_install',
    )
  return clean(file)
}

export async function syncJobs(client, app, jobs, apply) {
  const existing = await client.list('list_jobs', { applicationId: app.id })
  const byKey = new Map(existing.map((item) => [item.monitorKey, item]))
  const changes = jobs.map(({ line, key, schedule }) => {
    const saved = byKey.get(key)
    const action = !saved
      ? 'create'
      : expandedSchedule(saved.schedule) === expandedSchedule(schedule)
        ? 'unchanged'
        : 'update'
    return { line, key, schedule, action }
  })
  if (apply) {
    const context = await client.call('get_context')
    if (
      changes.some(
        (change) =>
          (change.action === 'create' && !context.permissions.create) ||
          (change.action === 'update' && !context.permissions.update),
      )
    )
      throw new Problem(
        'This sync requires write access. Updating a schedule requires an admin.',
        'permission_denied',
      )
    let applied = 0
    for (const change of changes) {
      if (change.action === 'unchanged') continue
      const { key, schedule } = change
      const saved = byKey.get(key)
      try {
        if (!saved)
          await client.call('create_job', {
            applicationId: app.id,
            request: { name: key, monitorKey: key, schedule },
          })
        else await client.call('update_job', { jobId: saved.id, request: { schedule } })
        applied++
      } catch (error) {
        throw new Problem(
          `Sync stopped at line ${change.line} after ${applied} monitor changes. No crontab was installed. Preview again before retrying. ${error instanceof Problem ? error.message : ''}`,
          'partial_sync',
        )
      }
    }
  }
  return changes
}
