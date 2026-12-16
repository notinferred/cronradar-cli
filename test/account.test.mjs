import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localStore, openBrowser, resource } from '../src/local.mjs'
import { access, signIn, signOut } from '../src/oauth.mjs'
import { workspace } from '../src/workspace.mjs'
import { handle } from '../src/commands.mjs'
import { reportingApplication } from '../src/cli.mjs'

const session = {
  clientId: 'client',
  accessToken: 'fake-access',
  refreshToken: 'fake-refresh',
  expiresAt: Date.now() + 360000,
}
const reporting = 'ck_app_private_fixture'
const application = { id: 'one', name: 'Worker', timezone: 'UTC' }
const context = {
  team: { id: 'a-team', name: 'Team' },
  permissions: { create: true, createIngestionKey: true },
}
const credentials = () =>
  Response.json({
    token_type: 'Bearer',
    access_token: 'fresh-access',
    refresh_token: 'rotated',
    expires_in: 3600,
  })

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cronradar-account-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const env = { CRONRADAR_CONFIG_DIR: join(dir, 'config') }
  const store = localStore(env)
  return { env, store }
}
const result = (id, data) => Response.json({ id, jsonrpc: '2.0', result: data })

test('real loopback approval binds state, PKCE, redirect and client, then revokes on logout', async (t) => {
  const { store } = fixture(t)
  const requests = [],
    messages = []
  let params, redirect, verifier, callback
  const send = async (url, options) => {
    const path = new URL(url).pathname
    requests.push(path)
    if (path.endsWith('/register')) {
      const body = JSON.parse(options.body)
      redirect = body.redirect_uris[0]
      assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
      assert.equal(body.token_endpoint_auth_method, 'none')
      return Response.json({ client_id: 'example-client' })
    }
    assert.equal(options.body.get('client_id'), 'example-client')
    if (path.endsWith('/token')) {
      verifier = options.body.get('code_verifier')
      assert.equal(options.body.get('redirect_uri'), redirect)
      assert.equal(options.body.get('code'), 'fixture-approval')
      assert.equal(options.body.get('resource'), resource)
      return credentials()
    }
    assert.equal(options.body.get('token'), 'rotated')
    return new Response('', { status: 200 })
  }
  const open = async (url) => {
    params = new URL(url).searchParams
    const target = new URL(redirect)
    target.search = new URLSearchParams({ state: params.get('state'), code: 'fixture-approval' })
    callback = (async () => {
      const wrong = await fetch(redirect + '?state=other&code=wrong')
      assert.equal(wrong.status, 400)
      const reply = await fetch(target)
      assert.equal(reply.status, 200)
      assert.equal(reply.headers.get('cache-control'), 'no-store')
      assert.doesNotMatch(await reply.text(), /fixture-approval|fresh-access/)
    })()
    await callback
    return true
  }
  const auth = await signIn({ open, send, timeout: 3000, info: (line) => messages.push(line) })
  await callback
  assert.equal(params.get('code_challenge_method'), 'S256')
  assert.equal(params.get('scope'), 'mcp offline_access')
  assert.equal(
    params.get('code_challenge'),
    createHash('sha256').update(verifier).digest('base64url'),
  )
  assert.equal(auth.accessToken, 'fresh-access')
  assert.doesNotMatch(messages.join('\n'), /rotated|fresh-access|fixture-approval/)
  store.account.write(auth)
  store.monitor.write({ key: reporting })
  await signOut(store, send)
  assert.equal(store.account.read(), null)
  assert.equal(store.monitor.read().key, reporting)
  assert.deepEqual(requests, ['/api/mcp/register', '/api/mcp/token', '/api/mcp/revoke'])
})

test('cancelled and timed-out sign-ins close the listener without requesting tokens', async () => {
  let calls = 0
  const send = async () => {
    calls++
    return Response.json({ client_id: 'test' })
  }
  const open = async (url) => {
    const params = new URL(url).searchParams
    await fetch(params.get('redirect_uri') + '?error=access_denied&state=' + params.get('state'))
    return true
  }
  await assert.rejects(signIn({ open, send, info: () => {}, timeout: 2500 }), {
    code: 'login_cancelled',
  })
  await assert.rejects(signIn({ send, noBrowser: true, info: () => {}, timeout: 25 }), {
    code: 'login_timeout',
  })
  assert.equal(calls, 2)
  assert.throws(() => openBrowser('https://example.org/'))
})

test('private atomic updates serialize concurrent refresh and respect revocation failures', async (t) => {
  const { store } = fixture(t)
  store.account.write({ ...session, expiresAt: 0 })
  let called = 0
  const send = async (url, options) => {
    assert.equal(options.body.get('refresh_token'), session.refreshToken)
    called++
    return credentials()
  }
  const renewed = await Promise.all([access(store, send), access(store, send)])
  assert.equal(called, 1)
  assert.ok(renewed.every((auth) => auth.refreshToken === 'rotated'))
  assert.equal(existsSync(join(store.directory, 'account.lock')), false)
  await assert.rejects(
    signOut(store, async () => Response.json({}, { status: 500 })),
    { code: 'revoke_failed' },
  )
  assert.equal(store.account.read().refreshToken, 'rotated')
  if (process.getuid) {
    assert.equal(statSync(store.directory).mode & 0o777, 0o700)
    const file = join(store.directory, 'account.json')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    chmodSync(file, 0o644)
    assert.throws(() => store.account.read(), { code: 'unsafe_config' })
  }
})

test('workspace initializes, renews once, handles SSE or JSON text and paginates safely', async (t) => {
  const { store } = fixture(t)
  store.account.write(session)
  const events = []
  const client = workspace(store, async (url, options) => {
    if (url.endsWith('/token')) return credentials()
    assert.equal(url, resource)
    const { method, id, params } = JSON.parse(options.body)
    events.push(method)
    if (options.headers.authorization === 'Bearer fake-access')
      return new Response(null, { status: 401 })
    assert.equal(options.headers.authorization, 'Bearer fresh-access')
    if (method === 'initialize') return result(id, { protocolVersion: params.protocolVersion })
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (params.arguments.offset === 0) {
      const value = { items: [{ id: 1 }], nextOffset: 1 }
      return result(id, { content: [{ type: 'text', text: JSON.stringify(value) }] })
    }
    const json = {
      id,
      jsonrpc: '2.0',
      result: { structuredContent: { items: [{ id: 2 }], nextOffset: null } },
    }
    return new Response('event: message\r\ndata: ' + JSON.stringify(json) + '\r\n\r\n', {
      headers: { 'content-type': 'text/event-stream; charset=UTF-8' },
    })
  })
  assert.deepEqual(await client.list('list_applications'), [{ id: 1 }, { id: 2 }])
  assert.deepEqual(events, [
    'initialize',
    'initialize',
    'notifications/initialized',
    'tools/call',
    'tools/call',
  ])
})

test('init requires explicit machine-key creation, stores it privately, verifies it and remembers the app', async (t) => {
  const { env, store } = fixture(t)
  store.account.write(session)
  const messages = []
  let issued = 0,
    verifications = 0
  const settings = {
    store,
    reportingApplication,
    ask: async () => '',
    info: (line) => messages.push(line),
    output: (line) => messages.push(line),
    client: {
      list: async () => [application],
      call: async (name, args) => {
        if (name === 'get_context') return context
        assert.equal(name, 'create_ingestion_key')
        assert.equal(args.applicationId, 'one')
        issued++
        return {
          id: 'machine',
          key: reporting,
          applicationId: 'one',
          expiresAt: '2027-04-01T00:00:00Z',
        }
      },
    },
    send: async (url, init) => {
      assert.equal(url.href, 'https://cron.life/api/v1/sync/status')
      assert.equal(
        init.headers.Authorization,
        'Basic ' + Buffer.from(reporting + ':').toString('base64'),
      )
      verifications++
      return Response.json({ applicationId: 'one', monitors: [], totalMonitors: 0 })
    },
  }
  assert.equal(await handle(['init', '--json'], env, settings), 1)
  assert.equal(issued, 0)
  assert.equal(await handle(['init', '--create-key', '--json'], env, settings), 0)
  assert.equal(await handle(['init', '--create-key'], env, settings), 0)
  assert.equal(issued, 1)
  assert.equal(verifications, 2)
  assert.equal(store.account.read().applicationId, 'one')
  assert.equal(store.monitor.read().key, reporting)
  assert.doesNotMatch(messages.join('\n'), /ck_app|fake-access|fake-refresh/)
  await assert.rejects(
    reportingApplication({ ...env, CRONRADAR_BASE_URL: 'https://example.com' }, () =>
      assert.fail(),
    ),
    { code: 'missing_api_key' },
  )
  await assert.rejects(
    reportingApplication({ ...env, CRONRADAR_API_KEY: '' }, () => assert.fail()),
    { code: 'missing_api_key' },
  )
  assert.equal(await handle(['forget-key'], env, settings), 1)
  assert.equal(store.monitor.read().key, reporting)
  assert.equal(await handle(['forget-key', '--yes'], env, settings), 0)
  assert.equal(store.monitor.read(), null)
  assert.equal(store.account.read().clientId, 'client')
})

test('read-only approval can verify an environment key but cannot create one', async (t) => {
  const { env, store } = fixture(t)
  store.account.write(session)
  let result
  const settings = {
    store,
    client: {
      list: async () => [application],
      call: async () => ({ ...context, permissions: { read: true } }),
    },
    output: (line) => (result = JSON.parse(line)),
    reportingApplication: async () => application.id,
  }
  assert.equal(await handle(['init', '--create-key', '--json'], env, settings), 1)
  assert.equal(result.code, 'permission_denied')
  assert.equal(
    await handle(['init', '--json'], { ...env, CRONRADAR_API_KEY: reporting }, settings),
    0,
  )
  assert.equal(result.source, 'environment')
  assert.equal(store.monitor.read(), null)
  writeFileSync(join(store.directory, 'monitor.json'), 'malformed', { mode: 0o600 })
  await assert.rejects(
    reportingApplication(env, () => assert.fail()),
    { code: 'invalid_config' },
  )
})
