export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

export function nowUtcIso(): string {
  return new Date().toISOString();
}

export function formatDisplayTime(
  utcIso: string | null | undefined,
  options?: { timeZone?: string; shortToday?: boolean }
): string {
  if (!utcIso) return '—';
  const date = new Date(utcIso);
  if (Number.isNaN(date.getTime())) return utcIso;

  const tz = options?.timeZone ?? DEFAULT_TIMEZONE;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const yyyy = get('year');
  const mm = get('month');
  const dd = get('day');
  const hh = get('hour') === '24' ? '00' : get('hour');
  const min = get('minute');

  if (options?.shortToday) {
    const nowParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const nY = nowParts.find((p) => p.type === 'year')?.value;
    const nM = nowParts.find((p) => p.type === 'month')?.value;
    const nD = nowParts.find((p) => p.type === 'day')?.value;
    if (yyyy === nY && mm === nM && dd === nD) {
      return `今天 ${hh}:${min}`;
    }
  }

  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export function isWithinScheduleWindow(
  date: Date,
  windowStart: string,
  windowEnd: string,
  timeZone = DEFAULT_TIMEZONE
): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const currentMinutes = hh * 60 + mm;

  const [sh, sm] = windowStart.split(':').map(Number);
  const [eh, em] = windowEnd.split(':').map(Number);
  const startMinutes = (sh ?? 10) * 60 + (sm ?? 0);
  const endMinutes = (eh ?? 19) * 60 + (em ?? 0);

  return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
}
