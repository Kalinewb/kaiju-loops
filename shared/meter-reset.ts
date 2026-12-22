// When a usage window ends, in words for the top bar: "resets 14:30" on the same day, "resets Mon 28 Dec 15:00" otherwise.
// Pure; local time of the server's clock, like the other time texts.
import { timeOfDay } from './time-of-day.ts';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `null` when the end is unknown or not after `now`; otherwise the "resets ..." text. */
export function resetLine(resetsAt: number | null, now: number): string | null {
  if (resetsAt === null || !(resetsAt > now)) return null;
  const at = new Date(resetsAt);
  const today = new Date(now);
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
  if (sameDay) return `resets ${timeOfDay(resetsAt)}`;
  return `resets ${DAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]} ${timeOfDay(resetsAt)}`;
}
