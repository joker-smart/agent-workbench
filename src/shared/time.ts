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

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function isWithinScheduleWindow(
  date: Date,
  windowStart: string,
  windowEnd: string,
  timeZone = DEFAULT_TIMEZONE
): boolean {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIMEZONE;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: safeTz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const rawHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const hh = rawHour === 24 ? 0 : rawHour;
  const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const currentMinutes = hh * 60 + mm;

  const [sh, sm] = windowStart.split(':').map(Number);
  const [eh, em] = windowEnd.split(':').map(Number);
  const startMinutes = (Number.isFinite(sh) ? sh : 10) * 60 + (Number.isFinite(sm) ? sm : 0);
  const endMinutes = (Number.isFinite(eh) ? eh : 19) * 60 + (Number.isFinite(em) ? em : 0);

  if (startMinutes <= endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
  }
  return currentMinutes >= startMinutes || currentMinutes <= endMinutes;
}

export function getMinutesInTimeZone(date: Date, timeZone = DEFAULT_TIMEZONE): { hour: number; minute: number; dateKey: string } {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIMEZONE;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0';
  const rawHour = Number(get('hour'));
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(get('minute'));
  return {
    hour,
    minute,
    dateKey: `${get('year')}-${get('month')}-${get('day')} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}
