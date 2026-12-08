export type DateRangePreset =
  | 'today'
  | 'yesterday'
  | 'last_7d'
  | 'last_30d'
  | 'current_billing'
  | 'previous_billing'
  | 'custom';

export interface ResolvedDateRange {
  preset: DateRangePreset;
  startIso: string;
  endIso: string;
}

export function resolveUtcDateRange(params: {
  preset?: string | null;
  start?: string | null;
  end?: string | null;
  now?: Date;
}): ResolvedDateRange {
  const now = params.now ?? new Date();
  const raw = params.preset ?? 'last_30d';
  const preset: DateRangePreset =
    raw === 'today' ||
    raw === 'yesterday' ||
    raw === 'last_7d' ||
    raw === 'last_30d' ||
    raw === 'current_billing' ||
    raw === 'previous_billing' ||
    raw === 'custom'
      ? raw
      : 'last_30d';

  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();

  if (preset === 'today') {
    const start = new Date(Date.UTC(y, m, d, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, m, d + 1, 0, 0, 0, 0));
    return { preset, startIso: start.toISOString(), endIso: end.toISOString() };
  }

  if (preset === 'yesterday') {
    const start = new Date(Date.UTC(y, m, d - 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, m, d, 0, 0, 0, 0));
    return { preset, startIso: start.toISOString(), endIso: end.toISOString() };
  }

  if (preset === 'last_7d') {
    const end = now;
    const start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
    return { preset, startIso: start.toISOString(), endIso: end.toISOString() };
  }

  if (preset === 'current_billing') {
    const start = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, m + 1, 1, 0, 0, 0, 0));
    return { preset, startIso: start.toISOString(), endIso: end.toISOString() };
  }

  if (preset === 'previous_billing') {
    const start = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0));
    return { preset, startIso: start.toISOString(), endIso: end.toISOString() };
  }

  if (preset === 'custom' && params.start && params.end) {
    const s = new Date(params.start);
    const e = new Date(params.end);
    if (!Number.isNaN(s.getTime()) && !Number.isNaN(e.getTime()) && e >= s) {
      return { preset, startIso: s.toISOString(), endIso: e.toISOString() };
    }
  }

  // Default: last_30d
  const end = now;
  const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
  return { preset: 'last_30d', startIso: start.toISOString(), endIso: end.toISOString() };
}

export function sanitizeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Prevent CSV formula injection in spreadsheet tools
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
