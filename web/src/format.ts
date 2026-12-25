import { addDays, daysBetween } from './study.ts'

export const num = (n: number) => n.toLocaleString()
export const count = (n: number, one: string) => `${num(n)} ${n === 1 ? one : one + 's'}`
export const date = (day: string, o: Intl.DateTimeFormatOptions) => new Date(day + 'T00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC', ...o })
export const longDate = (day: string) => date(day, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })

/** When something is due, in words. Far off, the date says more than a number of days. */
export function dueLabel(day: string, today: string): string {
  const n = daysBetween(today, day)
  return n < 0 ? `${count(-n, 'day')} overdue` : n === 0 ? 'Due today' : n === 1 ? 'Due tomorrow'
    : day <= addDays(today, 60) ? `Due in ${n} days` : `Due ${date(day, { day: 'numeric', month: 'short', year: 'numeric' })}`
}
