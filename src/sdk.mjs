import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { usage } from './local.mjs'

// Suggest install commands for published packages. Detection
// only reads local manifests and never executes project or package scripts.
const stacks = {
  hangfire: ['Hangfire', 'dotnet add package CronRadar.Hangfire', true],
  quartz: ['Quartz.NET', 'dotnet add package CronRadar.Quartz', true],
  celery: ['Celery beat', 'python -m pip install cronradar-celery', true],
  laravel: ['Laravel scheduler', 'composer require "cronradar/laravel:^0.1.4"', true],
  dotnet: ['.NET', 'dotnet add package CronRadar'],
  node: ['Node.js', 'npm install cronradar'],
  python: ['Python', 'python -m pip install cronradar'],
  php: ['PHP', 'composer require cronradar/php'],
  'node-discovery': [
    'BullMQ and node-cron',
    'npm install cronradar-node-discovery cronradar',
    true,
  ],
  sidekiq: ['Sidekiq', 'bundle add cronradar-sidekiq', true],
  kubernetes: [
    'Kubernetes CronJobs',
    String.raw`helm upgrade --install cronradar-kubernetes https://github.com/notinferred/cronradar-kubernetes/releases/download/v0.1.1/cronradar-kubernetes-0.1.1.tgz \
  --namespace cronradar --wait`,
    true,
  ],
}

const clusterSetup = String.raw`kubectl create namespace cronradar --dry-run=client -o yaml | kubectl apply -f -
test -n "$CRONRADAR_API_KEY" && printf '%s' "$CRONRADAR_API_KEY" | \
  kubectl create secret generic cronradar-api-key --namespace cronradar --from-file=api-key=/dev/stdin`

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
      const text = readFileSync(path, 'utf8')
      if (name === 'package.json') {
        const pkg = JSON.parse(text)
        const scheduler = [
          pkg.dependencies,
          pkg.devDependencies,
          pkg.optionalDependencies,
          pkg.peerDependencies,
        ].some(
          (deps) =>
            deps &&
            ['node-cron', 'bullmq', 'cronradar-node-discovery'].some((pkg) =>
              Object.hasOwn(deps, pkg),
            ),
        )
        selected.add(scheduler ? 'node-discovery' : 'node')
        continue
      }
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
    ['nodediscovery', 'node-discovery'],
    ['nodecron', 'node-discovery'],
    ['bullmq', 'node-discovery'],
    ['k8s', 'kubernetes'],
    ['ruby', 'sidekiq'],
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
      mode: discovery ? 'discovery' : 'wrap jobs',
      ...(id === 'kubernetes' && { prepare: clusterSetup }),
      docs: 'https://docs.cronradar.com/integrations/' + id,
    }))
  return { detected: !input && matches.size > 0, items }
}
