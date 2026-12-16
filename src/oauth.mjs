import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { api, nonce, openBrowser, Problem, resource } from './local.mjs'

const endpoints = api + '/api/mcp/'
const expired = () =>
  new Problem('This connection is no longer active. Run cronradar login.', 'sign_in_required')
const invalid = () =>
  new Problem('CronRadar returned an unexpected response. Try again.', 'invalid_response')
const field = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/\s/.test(value)

export async function exchange(url, options, send = fetch) {
  try {
    const response = await send(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    })
    const chunks = []
    let size = 0
    if (response.body)
      for await (const chunk of response.body) {
        if ((size += chunk.length) > 2097152) throw invalid()
        chunks.push(chunk)
      }
    return {
      ok: response.ok,
      status: response.status,
      text: Buffer.concat(chunks).toString('utf8'),
      type: response.headers.get('content-type')?.split(';')[0],
    }
  } catch (error) {
    if (error instanceof Problem) throw error
    throw new Problem(
      'Could not reach CronRadar. Check your network and try again.',
      'network_error',
    )
  }
}
export function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    throw invalid()
  }
}
async function token(params, send) {
  const response = await exchange(
    endpoints + 'token',
    { method: 'POST', body: new URLSearchParams({ ...params, resource }) },
    send,
  )
  if ([400, 401, 403].includes(response.status)) throw expired()
  if (!response.ok) throw new Problem('Sign-in could not finish. Try again.', 'oauth_unavailable')
  const data = parseJson(response.text)
  if (
    !field(data?.access_token) ||
    !field(data?.refresh_token) ||
    data?.token_type?.toLowerCase() !== 'bearer' ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0
  )
    throw invalid()
  return {
    clientId: params.client_id,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  }
}

// The CLI is a public client. A fresh loopback port, state and S256 PKCE bind
// each browser approval to this one interactive sign-in.
export async function signIn({
  send = fetch,
  open = openBrowser,
  noBrowser = false,
  timeout = 180000,
  info = (message) => process.stderr.write(message + '\n'),
} = {}) {
  const state = nonce()
  const verifier = nonce()
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const server = createServer()
  let timer
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    const host = '127.0.0.1:' + address.port
    const redirect = 'http://' + host + '/callback'
    const registration = await exchange(
      endpoints + 'register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'CronRadar CLI',
          redirect_uris: [redirect],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }),
      },
      send,
    )
    if (!registration.ok)
      throw new Problem('Could not start browser sign-in. Try again later.', 'registration_failed')
    const id = parseJson(registration.text)?.client_id
    if (!field(id)) throw invalid()
    const authorization = new URL(endpoints + 'authorize')
    authorization.search = new URLSearchParams({
      client_id: id,
      redirect_uri: redirect,
      response_type: 'code',
      resource,
      scope: 'mcp offline_access',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    }).toString()
    const approval = new Promise((resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Problem(
              'Browser sign-in timed out. Run cronradar login to retry.',
              'login_timeout',
            ),
          ),
        timeout,
      )
      server.on('request', (req, res) => {
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.setHeader('referrer-policy', 'no-referrer')
        res.setHeader('connection', 'close')
        let target
        try {
          target = new URL(req.url, redirect)
        } catch {}
        if (
          req.method !== 'GET' ||
          req.headers.host !== host ||
          target?.href.split('?')[0] !== redirect ||
          target.searchParams.get('state') !== state ||
          target.searchParams.getAll('state').length !== 1 ||
          (target.searchParams.has('iss') &&
            target.searchParams.get('iss').replace(/\/$/, '') !== api)
        ) {
          res.writeHead(400).end('Return to the sign-in window you opened from the CronRadar CLI.')
          return
        }
        const code = target.searchParams.get('code')
        if (
          target.searchParams.has('error') ||
          !field(code) ||
          target.searchParams.getAll('code').length !== 1
        ) {
          res.end('Sign-in cancelled. Return to your terminal.')
          reject(new Problem('Browser sign-in cancelled.', 'login_cancelled'))
          return
        }
        res.end('Approval received. Return to your terminal to finish connecting CronRadar.')
        resolve(code)
      })
    })
    if (noBrowser) {
      info(
        'Open this URL on this computer. For a remote terminal, forward local port ' +
          address.port +
          ' to 127.0.0.1:' +
          address.port +
          ' on that host first.',
      )
      info(authorization.href)
    } else {
      info('Choose your workspace and approve CronRadar CLI in the browser.')
      Promise.resolve(open(authorization.href))
        .catch(() => false)
        .then((started) => {
          if (!started) info('Open ' + authorization.href)
        })
    }
    const code = await approval
    return await token(
      {
        client_id: id,
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: redirect,
      },
      send,
    )
  } finally {
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
  }
}

function account(store) {
  const auth = store.account.read()
  if (
    !field(auth?.clientId) ||
    !field(auth.refreshToken) ||
    !field(auth.accessToken) ||
    !Number.isFinite(auth.expiresAt)
  )
    throw expired()
  return auth
}

export async function access(store, send = fetch, rejected) {
  const auth = account(store)
  if (auth.expiresAt > Date.now() + 30000 && auth.accessToken !== rejected) return auth
  return await store.exclusive(async () => {
    const current = account(store)
    if (current.expiresAt > Date.now() + 30000 && current.accessToken !== rejected) return current
    const renewed = await token(
      {
        client_id: current.clientId,
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
      },
      send,
    )
    const updated = { ...current, ...renewed }
    store.account.write(updated)
    return updated
  })
}

export async function revoke(auth, send = fetch) {
  const result = await exchange(
    endpoints + 'revoke',
    {
      method: 'POST',
      body: new URLSearchParams({
        client_id: auth.clientId,
        token: auth.refreshToken,
        token_type_hint: 'refresh_token',
      }),
    },
    send,
  )
  if (!result.ok)
    throw new Problem(
      'Could not revoke the connection. Retry or disconnect it in CronRadar Integrations.',
      'revoke_failed',
    )
}

export async function signOut(store, send = fetch) {
  return await store.exclusive(async () => {
    const auth = store.account.read()
    if (!auth) return
    await revoke(auth, send)
    store.account.remove()
  })
}
