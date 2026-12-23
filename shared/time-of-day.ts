/** The server's local time of day as 'HH:MM' (24 hours, zero padded, no rounding). */
export function timeOfDay(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** The same time of day with its seconds, 'HH:MM:SS', for times that would otherwise read the same. */
export function timeOfDayWithSeconds(ms: number): string {
  return `${timeOfDay(ms)}:${String(new Date(ms).getSeconds()).padStart(2, '0')}`;
}
