export function validText(value, maximum) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maximum &&
    !/[\x00-\x1f\x7f]/.test(value)
  )
}

export function validIdentifier(value, maximum) {
  return (
    validText(value, maximum) &&
    !/(?:ck_app_|cr_agent_|[sp]k_(?:live|test)_|github_pat_)/i.test(value)
  )
}

// The server expands these shortcuts (case-insensitive) and rejects @reboot.
const SCHEDULE_SHORTCUTS = new Map([
  ['@yearly', '0 0 1 1 *'],
  ['@annually', '0 0 1 1 *'],
  ['@monthly', '0 0 1 * *'],
  ['@weekly', '0 0 * * 0'],
  ['@daily', '0 0 * * *'],
  ['@midnight', '0 0 * * *'],
  ['@hourly', '0 * * * *'],
])

export function expandedSchedule(value) {
  const normalized = value.trim().replace(/\s+/g, ' ').toLowerCase()
  return SCHEDULE_SHORTCUTS.get(normalized) ?? normalized
}

export function validSchedule(value) {
  if (!validText(value, 200)) return false
  if (SCHEDULE_SHORTCUTS.has(value.trim().toLowerCase())) return true
  const fields = value.trim().split(/ +/)
  const limits = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ]
  const aliases = {
    3: [
      'JANUARY',
      'FEBRUARY',
      'MARCH',
      'APRIL',
      'MAY',
      'JUNE',
      'JULY',
      'AUGUST',
      'SEPTEMBER',
      'OCTOBER',
      'NOVEMBER',
      'DECEMBER',
    ],
    4: ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'],
  }
  // NCrontab also accepts name prefixes and reversed ranges. Validation must not
  // reinterpret the schedule or reject those server-supported forms.
  return (
    fields.length === 5 &&
    fields.every((field, index) => {
      const [minimum, maximum] = limits[index]
      const number = (token) => {
        if (/^\d+$/.test(token)) return Number(token)
        const named = token
          ? aliases[index]?.findIndex((name) => name.startsWith(token.toUpperCase()))
          : -1
        return named !== undefined && named >= 0 ? named + minimum : NaN
      }
      return field.split(',').every((part) => {
        const [range, step, ...extra] = part.split('/')
        if (
          extra.length ||
          (step !== undefined &&
            (!/^[+-]?\d+$/.test(step) || Number(step) < -2147483648 || Number(step) > 2147483647))
        )
          return false
        if (range === '*') return true
        const ends = range.split('-').map(number)
        return (
          ends.length <= 2 &&
          ends.every((end) => Number.isInteger(end) && end >= minimum && end <= maximum)
        )
      })
    })
  )
}
