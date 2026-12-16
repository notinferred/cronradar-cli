import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { usage } from './local.mjs'

// Only published packages get an install instruction. The CLI never runs
// package managers or project code when deciding what to recommend.
const stacks = {
  hangfire: ['Hangfire', 'dotnet add package CronRadar.Hangfire', true],
  quartz: ['Quartz.NET', 'dotnet add package CronRadar.Quartz', true],
  celery: ['Celery beat', 'python -m pip install cronradar-celery', true],
  laravel: ['Laravel scheduler', 'composer require "cronradar/laravel:^0.1.1"', true],
  dotnet: ['.NET', 'dotnet add package CronRadar'],
  node: ['Node.js', 'npm install cronradar'],
  python: ['Python', 'python -m pip install cronradar'],
  php: ['PHP', 'composer require cronradar/php'],
  sidekiq: ['Sidekiq', null],
}

function detected(cwd) {
  const selected = new Set()
  let files
  try {
    files = readdirSync(cwd)
  } catch {
    return selected
  }
  for (const name of files) {
    if (
      !/^(?:composer\.json|package\.json|pyproject\.toml|Pipfile|requirements(?:[-_.][a-z]+)?\.txt|Gemfile|[^/]+\.(?:cs|fs|vb)proj)$/i.test(
        name,
      )
    )
      continue
    try {
      const path = join(cwd, name)
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.size > 524288) continue
      if (name === 'package.json') {
        selected.add('node')
        continue
      }
      const text = readFileSync(path, 'utf8')
      if (name === 'composer.json')
        selected.add(/"laravel\/framework"/i.test(text) ? 'laravel' : 'php')
      else if (name === 'Gemfile') {
        if (/\bsidekiq\b/i.test(text)) selected.add('sidekiq')
      } else if (name.endsWith('proj')) {
        const hangfire = /\bHangfire\b/i.test(text),
          quartz = /\bQuartz\b/i.test(text)
        if (hangfire) selected.add('hangfire')
        if (quartz) selected.add('quartz')
        if (!hangfire && !quartz) selected.add('dotnet')
      } else selected.add(/\bcelery\b/i.test(text) ? 'celery' : 'python')
    } catch {
      /* Ignore files the caller cannot read. */
    }
  }
  if (selected.has('celery')) selected.delete('python')
  return selected
}

export function sdkChoices(input, cwd = process.cwd()) {
  const normalized = input?.toLowerCase().replace(/[-. ]/g, '')
  const choices = new Map([
    ['nodejs', 'node'],
    ['net', 'dotnet'],
    ['quartznet', 'quartz'],
    ['javascript', 'node'],
    ['typescript', 'node'],
    ['py', 'python'],
  ])
  const slug = choices.get(normalized) ?? normalized
  if (input && !Object.hasOwn(stacks, slug))
    throw usage('Choose a supported stack with cronradar sdk --help.')
  const matches = slug ? new Set([slug]) : detected(cwd)
  const items = Object.entries(stacks)
    .filter(([id]) => !matches.size || matches.has(id))
    .map(([id, [name, install, discovery]]) => ({
      id,
      name,
      install,
      mode: discovery ? 'discovery' : install ? 'wrap jobs' : 'HTTP check-ins',
      docs: 'https://docs.cronradar.com/integrations/' + id,
    }))
  return { detected: !input && matches.size > 0, items }
}
