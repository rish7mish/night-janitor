/** Night time window: the first local HH:MM strictly after `from`. */
export function nextClockAfter(from: Date, hhmm: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  const at = new Date(from.getTime());
  at.setHours(h ?? 0, m ?? 0, 0, 0);
  if (at.getTime() <= from.getTime()) at.setDate(at.getDate() + 1);
  return at;
}
