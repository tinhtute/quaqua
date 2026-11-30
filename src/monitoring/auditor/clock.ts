const DAY_MS = 86_400_000;

export function daysFromCivil(year: number, month: number, day: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return Math.max(0, d.getTime() / DAY_MS);
}

export function ymdFromDays(days: number): [number, number, number] {
  const d = new Date(days * DAY_MS);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
}

export const nowSec = () => Math.floor(Date.now() / 1_000);
const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const dateHour = (d = new Date()) => `${localDate(d)}-${pad(d.getHours())}`;
export const dateMinute = (d = new Date()) => `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
