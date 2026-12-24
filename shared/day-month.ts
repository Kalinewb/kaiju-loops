// "15 Sep": the day and the three-letter month, the same on every screen. Pure; never a locale month name
// (some ICU versions print "Sept").

export const MONTHS: readonly string[] = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The day and month of `ms`, in `timeZone` when given, else in the local time of this machine. */
export function dayMonth(ms: number, timeZone?: string): string {
  if (timeZone === undefined) {
    const d = new Date(ms);
    return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  }
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'numeric' }).formatToParts(ms);
  const day = Number(parts.find((p) => p.type === 'day')!.value);
  const month = Number(parts.find((p) => p.type === 'month')!.value);
  return `${day} ${MONTHS[month - 1]}`;
}

/** `dayMonth`, with the year after it when the year of `ms` is not the year of `now`: "14 Sep 2025". Same zone rule. */
export function dayMonthYear(ms: number, now: number, timeZone?: string): string {
  const year = (at: number) => timeZone === undefined
    ? new Date(at).getFullYear()
    : Number(new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric' }).format(at));
  const day = dayMonth(ms, timeZone);
  return year(ms) === year(now) ? day : `${day} ${year(ms)}`;
}
