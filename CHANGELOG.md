# Changelog

All notable changes to the CronRadar CLI will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.3] - 2026-12-16

- Cron entries keep reporting after Homebrew upgrades the CLI or Node.js. The CLI verifies the stable Homebrew path before writing a wrapper. Running `cronradar sync --install` again updates older wrappers without renaming jobs.

## [0.2.2] - 2026-12-16

- `cronradar sdk sidekiq` now prints the RubyGems install command and setup instructions for Rails and plain Ruby.
- `cronradar sdk kubernetes` prints the namespace, Secret and Helm commands for the public controller. It never applies changes to a cluster.

## [0.2.1] - 2026-12-16

- Detect BullMQ and node-cron dependencies, show the published Laravel setup, link the Kubernetes guide and pin the tested Sidekiq source. Print each install command on its own line.
- Use the application selected by `init` for alert connections and show named destinations with their provider.

## [0.2.0] - 2026-12-16

- Connect to a workspace through the browser, select an application and verify a local reporting key with `init`.
- Preview, compare, register and wrap user crontab entries. Reverse generated wrappers with `unsync`. Changes require explicit flags.
- Inspect jobs, alerts and check-ins. Create applications and jobs, update schedules and pause or resume monitors.
- Open a provider's setup screen, identify the relevant SDK from local project files and report completion outcomes.
- Add standalone builds for Linux, macOS and Windows, plus the `exec` alias for `run`.

## [0.1.0] - 2026-11-17

First public release, moved from the CronRadar monorepo's `cli/` directory.

### Added

- `cronradar run` wraps a command, reporting start and then completion or failure with the exit code; output, input and exit code are preserved, and the job runs even when CronRadar is unreachable.
- `cronradar ping` reports a heartbeat or a lifecycle state for a job the scheduler already runs.
- `cronradar doctor` checks the connection and, with `--job`, one job's health, with one read-only request.
- `--schedule` accepts five-field cron expressions and the `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight` and `@hourly` shortcuts; `@reboot` is rejected.
- MIT license.
