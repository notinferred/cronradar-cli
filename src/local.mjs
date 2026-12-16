import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

export const api = 'https://api.cronradar.com'
export const consoleUrl = 'https://app.cronradar.com'
export const resource = api + '/api/agent/mcp'
export const nonce = () => randomBytes(32).toString('base64url')

export class Problem extends Error {
  constructor(message, code = 'request_failed', exit = 1) {
    super(message)
    this.code = code
    this.exit = exit
  }
}
export const usage = (message) => new Problem(message, 'invalid_usage', 2)

// Do not emit terminal control sequences from application, job or workspace names.
export function clean(value) {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\b(?:ck_app_|cr_agent_)[^\s]*/gi, '[redacted]')
    .slice(0, 320)
}

function checkOwner(stat, directory) {
  const unix = typeof process.getuid === 'function'
  if (
    !(directory ? stat.isDirectory() : stat.isFile()) ||
    (unix && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  ) {
    throw new Problem(
      'Use a private CronRadar configuration directory owned by your user (0700, files 0600).',
      'unsafe_config',
    )
  }
}

// The environment can supply ingestion credentials directly. Management and
// locally provisioned ingestion credentials have separate lifetimes.
export function localStore(env = process.env) {
  const directory = resolve(env.CRONRADAR_CONFIG_DIR || join(homedir(), '.config', 'cronradar'))
  const config = (name) => {
    const file = join(directory, name + '.json')
    return {
      read() {
        let fd
        try {
          checkOwner(lstatSync(directory), true)
          checkOwner(lstatSync(file), false)
          fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
          const info = fstatSync(fd)
          checkOwner(info, false)
          if (info.size > 65536) throw new Error()
          return JSON.parse(readFileSync(fd, 'utf8'))
        } catch (error) {
          if (error.code === 'ENOENT') return null
          if (error instanceof Problem) throw error
          throw new Problem(
            'Cannot read local CronRadar settings. Check permissions or sign in again.',
            'config_error',
          )
        } finally {
          if (fd !== undefined) closeSync(fd)
        }
      },
      write(data) {
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        checkOwner(lstatSync(directory), true)
        const temp = file + '.' + nonce()
        try {
          const fd = openSync(temp, 'wx', 0o600)
          try {
            writeFileSync(fd, JSON.stringify(data) + '\n')
            fsyncSync(fd)
          } finally {
            closeSync(fd)
          }
          renameSync(temp, file)
        } finally {
          try {
            unlinkSync(temp)
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
          }
        }
      },
      remove() {
        try {
          checkOwner(lstatSync(directory), true)
          unlinkSync(file)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      },
    }
  }
  return {
    directory,
    account: config('account'),
    monitor: config('monitor'),
    // A rotating refresh token must only be exchanged by one process at a time.
    async exclusive(fn, kind = 'account') {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      checkOwner(lstatSync(directory), true)
      const lock = join(directory, kind + '.lock')
      let fd
      for (let attempt = 0; attempt < 120; attempt++) {
        try {
          fd = openSync(lock, 'wx', 0o600)
          break
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
          if (attempt === 0 && Date.now() - lstatSync(lock).mtimeMs > 300000)
            throw new Problem(
              'A previous command left ' +
                kind +
                '.lock. Remove that file from the CLI configuration directory after checking no other setup is running.',
              'config_locked',
            )
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      if (fd === undefined)
        throw new Problem(
          'Another CronRadar command is updating sign-in. Try again.',
          'config_locked',
        )
      try {
        return await fn()
      } finally {
        closeSync(fd)
        unlinkSync(lock)
      }
    },
  }
}

// No shell or user-supplied command string. Only public CronRadar destinations
// from this client are opened, never a URL from an untrusted tool response.
export function openBrowser(url) {
  const target = new URL(url)
  if (
    ![api, consoleUrl, 'https://docs.cronradar.com'].includes(target.origin) ||
    target.username ||
    target.password
  )
    throw new Problem('Invalid browser destination.')
  const [program, ...args] =
    process.platform === 'darwin'
      ? ['open', target.href]
      : process.platform === 'win32'
        ? ['rundll32.exe', 'url.dll,FileProtocolHandler', target.href]
        : ['xdg-open', target.href]
  return new Promise((resolve) => {
    const proc = spawn(program, args, { stdio: 'ignore', windowsHide: true })
    proc.once('error', () => resolve(false))
    proc.once('spawn', () => {
      proc.unref()
      resolve(true)
    })
  })
}
