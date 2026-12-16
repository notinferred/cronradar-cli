import { readFileSync } from 'node:fs'
import { clean, Problem, resource } from './local.mjs'
import { access, exchange, parseJson } from './oauth.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const protocol = '2025-11-25'
const invalid = () =>
  new Problem('Unexpected reply from the CronRadar workspace.', 'invalid_response')

// The stateless endpoint supports either a JSON-RPC response or one SSE message.
function resultOf(reply, id) {
  let response
  if (reply.type === 'text/event-stream') {
    for (const block of reply.text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
      if (!data) continue
      const event = parseJson(data)
      if (event?.id === id) {
        response = event
        break
      }
    }
  } else if (reply.type === 'application/json') response = parseJson(reply.text)
  if (response?.id !== id || response?.jsonrpc !== '2.0') throw invalid()
  if (response.error || response.result?.isError) {
    const message = String(response.error?.message || response.result?.content?.[0]?.text || '')
    if (/write access|permission|not authorized|scope|admin role/i.test(message))
      throw new Problem(
        'This action requires a writable connection and a suitable workspace role. Run cronradar login to review access.',
        'permission_denied',
      )
    if (/capacity|limit|plan/i.test(message))
      throw new Problem(
        'CronRadar could not apply the change. Check workspace limits in the console.',
        'limit_reached',
      )
    if (/applicationId/i.test(message))
      throw new Problem(
        'Select an application using --app ID. Run cronradar apps to see the choices.',
        'application_required',
      )
    throw new Problem(
      'The workspace did not accept this request. Check the selected application and your access.',
      'tool_error',
    )
  }
  if (!response.result) throw invalid()
  return response.result
}

export function workspace(store, send = fetch) {
  let sequence = 0
  let initialized
  let activeClient
  async function rpc(method, params, notify = false) {
    const id = notify ? undefined : ++sequence
    const auth = await access(store, send)
    activeClient ??= auth.clientId
    if (auth.clientId !== activeClient)
      throw new Problem(
        'The signed-in workspace changed. Run the command again.',
        'session_changed',
      )
    const post = (current) => {
      if (current.clientId !== activeClient)
        throw new Problem(
          'The signed-in workspace changed. Run the command again.',
          'session_changed',
        )
      return exchange(
        resource,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + current.accessToken,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'MCP-Protocol-Version': protocol,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        },
        send,
      )
    }
    let reply = await post(auth)
    if (reply.status === 401) reply = await post(await access(store, send, auth.accessToken))
    if (!reply.ok) {
      if ([401, 403].includes(reply.status))
        throw new Problem(
          'The workspace requires authorization. Run cronradar login.',
          'sign_in_required',
        )
      if (reply.status === 429)
        throw new Problem('CronRadar is busy. Wait before trying again.', 'rate_limited')
      throw new Problem(
        'The workspace request failed (HTTP ' + reply.status + ').',
        'workspace_error',
      )
    }
    if (!notify) return resultOf(reply, id)
  }
  async function initialize() {
    const result = await rpc('initialize', {
      protocolVersion: protocol,
      capabilities: {},
      clientInfo: { name: 'cronradar-cli', version },
    })
    if (result.protocolVersion !== protocol) throw invalid()
    await rpc('notifications/initialized', {}, true)
  }
  async function call(name, args = {}) {
    await (initialized ??= initialize())
    const result = await rpc('tools/call', { name, arguments: args })
    const value =
      result.structuredContent ?? parseJson(result.content?.find((c) => c.type === 'text')?.text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
    return value
  }
  async function list(name, args = {}) {
    const items = []
    let offset = 0
    for (let page = 0; page < 100; page++) {
      const batch = await call(name, { ...args, limit: 100, offset })
      if (!Array.isArray(batch.items)) throw invalid()
      items.push(...batch.items)
      if (batch.nextOffset == null) return items
      if (!Number.isSafeInteger(batch.nextOffset) || batch.nextOffset <= offset) throw invalid()
      offset = batch.nextOffset
    }
    throw new Problem('Too many results. Narrow the request in the console.', 'too_many_results')
  }
  return { call, list }
}

export function chooseApplication(items, selection) {
  if (!items.length)
    throw new Problem(
      'Create an application first in CronRadar or with cronradar apps create NAME.',
      'no_applications',
    )
  if (!selection && items.length === 1) return items[0]
  if (!selection)
    throw new Problem(
      'Use --app ID to select a project. Run cronradar apps to see application IDs.',
      'application_required',
    )
  const byId = items.find((item) => item.id === selection)
  if (byId) return byId
  const matches = items.filter((item) => item.name === selection || item.slug === selection)
  if (matches.length !== 1)
    throw new Problem('Choose a unique application ID from cronradar apps.', 'application_required')
  return matches[0]
}

export function selectJob(items, selection) {
  const job =
    items.find((item) => item.id === selection) ||
    items.find((item) => item.monitorKey === selection)
  if (!job)
    throw new Problem(
      'No job with that key or ID. Run cronradar jobs to see your jobs.',
      'job_not_found',
    )
  return job
}

export function summarizeJob(job) {
  return {
    id: job.id,
    key: clean(job.monitorKey),
    name: clean(job.name),
    schedule: clean(job.schedule),
    status: job.isPlanLimited ? 'over limit' : job.isPaused ? 'paused' : clean(job.status),
    lastPingAt: job.lastPingAt ?? null,
    nextExpectedAt: job.nextExpectedAt ?? null,
    activeAlert: !!job.hasActiveAlert,
  }
}

export function summarizeApp(item) {
  return {
    id: item.id,
    name: clean(item.name),
    environment: clean(item.environment),
    timezone: clean(item.timezone),
  }
}
