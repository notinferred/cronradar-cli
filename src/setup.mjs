import { createInterface } from 'node:readline/promises'
import { stdin, stderr } from 'node:process'
import { signIn, revoke, signOut } from './oauth.mjs'
import { clean, Problem } from './local.mjs'
import { chooseApplication, summarizeApp } from './workspace.mjs'
import { validIdentifier } from './schedule.mjs'

export async function ask(prompt) {
  if (!stdin.isTTY || !stderr.isTTY) return ''
  const io = createInterface({ input: stdin, output: stderr })
  try {
    return (await io.question(prompt + ' ')).trim()
  } finally {
    io.close()
  }
}

async function login({ store, send, open, flags, info }) {
  const previous = store.account.read()
  const auth = await signIn({ send, open, noBrowser: flags['no-browser'], info })
  try {
    await store.exclusive(async () => {
      const existing = store.account.read()
      if (existing?.clientId !== previous?.clientId)
        throw new Problem(
          'A different connection was saved while signing in. Run cronradar whoami.',
          'session_changed',
        )
      if (existing) await revoke(existing, send)
      store.account.write(auth)
    })
  } catch (error) {
    await revoke(auth, send).catch(() => {})
    throw error
  }
}

async function selectForInit({ client, flags, ask, info }, previous, context) {
  const applications = await client.list('list_applications')
  if (flags.app || applications.length === 1) return chooseApplication(applications, flags.app)
  if (previous && applications.some((app) => app.id === previous))
    return chooseApplication(applications, previous)
  if (!applications.length && context.permissions.create) {
    const name = await ask(
      'No applications yet. Name your first application or press Enter to cancel.',
    )
    if (validIdentifier(name, 100)) {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      const answer = await ask(
        'Create ' + clean(name) + ' with the ' + timezone + ' time zone? [y/N]',
      )
      if (/^y(es)?$/i.test(answer))
        return client.call('create_application', { request: { name, timezone } })
    }
  }
  if (!applications.length) return chooseApplication(applications)
  for (const [index, app] of applications.entries())
    info(index + 1 + '. ' + clean(app.name) + '  ' + clean(app.environment) + '  ' + clean(app.id))
  const choice = await ask('Choose an application number or ID.')
  return chooseApplication(
    applications,
    /^\d+$/.test(choice) ? applications[Number(choice) - 1]?.id : choice,
  )
}

function requireMatch(applicationId, app) {
  if (applicationId !== app.id)
    throw new Problem(
      'The reporting key belongs to another application. Choose that application with --app, or use a separate reporting environment.',
      'application_mismatch',
    )
}

export async function sessionCommand(options) {
  const { name, client, store, info, env, send, flags, ask, reportingApplication } = options
  if (name === 'forget-key') {
    if (
      !flags.yes &&
      !/^y(es)?$/i.test(
        await ask('Remove the local reporting key? Jobs using it will stop reporting. [y/N]'),
      )
    )
      throw new Problem(
        'No change. Use cronradar forget-key --yes to remove the local key.',
        'confirmation_required',
      )
    await store.exclusive(async () => store.monitor.remove(), 'monitor')
    return {
      message:
        'Removed local reporting credentials. Revoke the key in the application to disable every copy.',
    }
  }
  if (name === 'logout') {
    await signOut(store, send)
    return { message: 'Disconnected. Reporting keys stay active until revoked in the application.' }
  }
  if (name === 'login' || (name === 'init' && !store.account.read())) {
    if (name === 'init')
      info('Choose write access if you want to create an application or a local reporting key.')
    await login(options)
  }
  const account = store.account.read()
  const context = await client.call('get_context')
  const team = clean(context.team.name)
  const access = context.permissions.create ? 'read and write' : 'read only'
  if (name !== 'init') {
    const applicationId = account?.applicationId ?? null
    return {
      message:
        'Connected to ' +
        team +
        ' (' +
        access +
        ').' +
        (applicationId
          ? ' Selected application ' + clean(applicationId) + '.'
          : ' Run cronradar init to connect a machine.'),
      team,
      teamId: context.team.id,
      access,
      applicationId,
    }
  }
  const app = await selectForInit(options, account.applicationId, context)
  const fromEnv = env.CRONRADAR_API_KEY !== undefined
  const saved = fromEnv ? null : store.monitor.read()
  if (saved) requireMatch(saved.applicationId, app)
  if (flags['create-key'] && fromEnv)
    throw new Problem(
      'A reporting key is already supplied by the environment. Run init without --create-key to verify it.',
      'key_conflict',
    )
  if (!fromEnv && !saved) {
    if (env.CRONRADAR_BASE_URL && !/^https:\/\/cron\.life\/?$/.test(env.CRONRADAR_BASE_URL))
      throw new Problem(
        'A custom check-in service requires CRONRADAR_API_KEY in the environment.',
        'custom_server',
      )
    if (!context.permissions.createIngestionKey)
      throw new Problem(
        'Provide CRONRADAR_API_KEY or sign in with an admin account and approve write access.',
        'permission_denied',
      )
    if (
      !flags['create-key'] &&
      !/^y(es)?$/i.test(
        await ask(
          'Create a private reporting key for ' +
            clean(app.name) +
            ' on this machine? It stays active after logout. [y/N]',
        ),
      )
    )
      throw new Problem(
        'No key created. Provide CRONRADAR_API_KEY or run cronradar init --create-key for this machine.',
        'confirmation_required',
      )
    // Lock separately from OAuth refresh to avoid holding a credential lock over a network request.
    await store.exclusive(async () => {
      if (store.monitor.read())
        throw new Problem('A key was saved concurrently. Run init to verify it.', 'key_conflict')
      let issued = false
      try {
        const key = await client.call('create_ingestion_key', {
          applicationId: app.id,
          name: 'CronRadar CLI ' + new Date().toISOString(),
        })
        issued = true
        if (
          key.applicationId !== app.id ||
          typeof key.key !== 'string' ||
          !/^ck_app_[A-Za-z0-9_-]+$/.test(key.key)
        )
          throw new Problem('Invalid key response.', 'invalid_response')
        store.monitor.write({
          id: key.id,
          applicationId: app.id,
          key: key.key,
          expiresAt: key.expiresAt,
        })
      } catch (error) {
        if (issued)
          throw new Problem(
            'Could not save the key. Revoke the new CronRadar CLI key in your application before trying again.',
            'key_write_failed',
          )
        throw error
      }
    }, 'monitor')
    info(
      'Reporting key saved privately. It stays active after logout. Revoke it in the application.',
    )
  }
  requireMatch(await reportingApplication(env, send), app)
  await store.exclusive(async () => {
    const current = store.account.read()
    if (current?.clientId !== account.clientId)
      throw new Problem('Sign-in changed during setup. Run init again.', 'session_changed')
    store.account.write({ ...current, applicationId: app.id })
  })
  const expiresAt = fromEnv ? null : store.monitor.read()?.expiresAt
  return {
    team,
    application: summarizeApp(app),
    source: fromEnv ? 'environment' : 'local',
    expiresAt,
    message:
      clean(app.name) +
      ' is ready to receive check-ins.' +
      (expiresAt ? ' Key expires ' + clean(expiresAt) + '.' : '') +
      ' Run cronradar list to preview local jobs or cronradar sdk for setup commands.',
  }
}
