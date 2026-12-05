import { randomUUID } from 'node:crypto';

// CalDAV calendar client (tested with Nextcloud). Uses the email login (EMAIL_USER/EMAIL_PASS)
// unless CALDAV_USER/CALDAV_PASS are set. No extra dependency: native fetch + XML/ICS by regex.
//
// Input/output times are local to CALENDAR_TZID with a FIXED offset CALENDAR_UTC_OFFSET
// (e.g. America/Sao_Paulo and -03:00). Zones with daylight saving time are not supported yet.

function log(level: 'info' | 'warn' | 'error', message: string): void {
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] [calendar-client] [${level}] ${message}\n`);
}

const TZID = process.env.CALENDAR_TZID || 'UTC';
const TZ_OFFSET = process.env.CALENDAR_UTC_OFFSET || '+00:00';
const TZ_OFFSET_MIN = (() => {
  const m = TZ_OFFSET.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) throw new Error(`CALENDAR_UTC_OFFSET must look like -03:00 or +0530, got "${TZ_OFFSET}"`);
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
})();
const ICS_OFFSET = TZ_OFFSET.replace(':', '');

const VTIMEZONE = [
  'BEGIN:VTIMEZONE',
  `TZID:${TZID}`,
  'BEGIN:STANDARD',
  'DTSTART:19700101T000000',
  `TZOFFSETFROM:${ICS_OFFSET}`,
  `TZOFFSETTO:${ICS_OFFSET}`,
  `TZNAME:${ICS_OFFSET.slice(0, 3)}`,
  'END:STANDARD',
  'END:VTIMEZONE',
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CalendarInfo {
  href: string;
  name: string;
}

export interface CalendarEvent {
  href: string;
  calendar: string;
  uid: string;
  summary: string;
  start: string; // YYYY-MM-DDTHH:MM (local time) or YYYY-MM-DD (all-day)
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
  recurring: boolean;
}

export interface EventInput {
  summary?: string;
  start?: string;
  end?: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  reminderMinutes?: number[];
}

// ---------------------------------------------------------------------------
// ICS helpers
// ---------------------------------------------------------------------------

function unfold(ics: string): string[] {
  return ics.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n').filter((l) => l.length > 0);
}

function fold(line: string): string {
  // RFC 5545: lines of at most 75 octets
  const out: string[] = [];
  let rest = line;
  let first = true;
  while (Buffer.byteLength(rest, 'utf-8') > (first ? 75 : 74)) {
    let cut = first ? 75 : 74;
    while (Buffer.byteLength(rest.slice(0, cut), 'utf-8') > (first ? 75 : 74)) cut--;
    out.push((first ? '' : ' ') + rest.slice(0, cut));
    rest = rest.slice(cut);
    first = false;
  }
  out.push((first ? '' : ' ') + rest);
  return out.join('\r\n');
}

function escapeText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function unescapeText(s: string): string {
  return s.replace(/\\n/gi, '\n').replace(/\\([;,\\])/g, '$1');
}

function propName(line: string): string {
  return line.split(/[;:]/, 1)[0].toUpperCase();
}

function propValue(line: string): string {
  // the value starts at the first ':' outside quotes
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ':' && !inQuote) return line.slice(i + 1);
  }
  return '';
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Converts an ICS DTSTART/DTEND into readable local time. */
function icsDateToLocal(line: string): { value: string; allDay: boolean } {
  const v = propValue(line).trim();
  if (/VALUE=DATE(?![-\w])/i.test(line) || /^\d{8}$/.test(v)) {
    return { value: `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`, allDay: true };
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return { value: v, allDay: false };
  const [, y, mo, d, h, mi, , z] = m;
  if (!z) {
    // floating/TZID time: returned as is (assumed to be in CALENDAR_TZID)
    return { value: `${y}-${mo}-${d}T${h}:${mi}`, allDay: false };
  }
  const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi);
  const local = new Date(utc + TZ_OFFSET_MIN * 60_000);
  return {
    value: `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`,
    allDay: false,
  };
}

function localToIcs(value: string, allDay: boolean): string {
  if (allDay) {
    const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) throw new Error(`Invalid all-day date: "${value}" (use YYYY-MM-DD)`);
    return `;VALUE=DATE:${m[1]}${m[2]}${m[3]}`;
  }
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) throw new Error(`Invalid time: "${value}" (use YYYY-MM-DDTHH:MM, local time)`);
  return `;TZID=${TZID}:${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}00`;
}

function nextDay(date: string): string {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

function utcStamp(date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function localDateToUtcStamp(date: string, endOfDay: boolean): string {
  const [y, m, d] = date.split('-').map(Number);
  const local = endOfDay ? Date.UTC(y, m - 1, d + 1) : Date.UTC(y, m - 1, d);
  return utcStamp(new Date(local - TZ_OFFSET_MIN * 60_000));
}

function alarmLines(minutes: number[]): string[] {
  return minutes.flatMap((min) => [
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'DESCRIPTION:Lembrete',
    `TRIGGER:-PT${Math.max(0, Math.round(min))}M`,
    'END:VALARM',
  ]);
}

function parseEvents(ics: string, href: string, calendar: string): CalendarEvent[] {
  const lines = unfold(ics);
  const events: CalendarEvent[] = [];
  let cur: string[] | null = null;
  let depth = 0;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = []; depth = 0; continue; }
    if (!cur) continue;
    if (line.startsWith('BEGIN:')) { depth++; continue; }
    if (line.startsWith('END:') && line !== 'END:VEVENT') { depth--; continue; }
    if (line === 'END:VEVENT') {
      const get = (n: string) => cur!.find((l) => propName(l) === n);
      const dtStart = get('DTSTART');
      const dtEnd = get('DTEND');
      const start = dtStart ? icsDateToLocal(dtStart) : { value: '', allDay: false };
      const end = dtEnd ? icsDateToLocal(dtEnd) : start;
      const loc = get('LOCATION');
      const desc = get('DESCRIPTION');
      events.push({
        href,
        calendar,
        uid: propValue(get('UID') ?? ''),
        summary: unescapeText(propValue(get('SUMMARY') ?? '')) || '(no title)',
        start: start.value,
        end: end.value,
        allDay: start.allDay,
        location: loc ? unescapeText(propValue(loc)) : undefined,
        description: desc ? unescapeText(propValue(desc)) : undefined,
        recurring: Boolean(get('RRULE') || get('RECURRENCE-ID')),
      });
      cur = null;
      continue;
    }
    if (depth === 0) cur.push(line);
  }
  return events;
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#13;/g, '\r').replace(/&#10;/g, '\n').replace(/&amp;/g, '&');
}

function xmlTag(block: string, tag: string): string | undefined {
  const m = block.match(new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, 'i'));
  return m ? m[1] : undefined;
}

function xmlResponses(xml: string): string[] {
  return xml.match(/<(?:[\w-]+:)?response\b[\s\S]*?<\/(?:[\w-]+:)?response>/gi) ?? [];
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class CalendarClient {
  private calendarsCache: CalendarInfo[] | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly user: string,
    private readonly pass: string,
    private readonly defaultCalendar?: string,
  ) {}

  private url(href: string): string {
    return new URL(href, this.baseUrl).toString();
  }

  private async request(method: string, href: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
    const res = await fetch(this.url(href), {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${this.user}:${this.pass}`).toString('base64'),
        ...(body ? { 'Content-Type': headers['Content-Type'] ?? 'application/xml; charset=utf-8' } : {}),
        ...headers,
      },
      body,
    });
    if (res.status === 401) throw new Error('CalDAV rejected the login (401): check EMAIL_USER/EMAIL_PASS or CALDAV_USER/CALDAV_PASS');
    return res;
  }

  private async propfind(href: string, depth: '0' | '1', props: string): Promise<string> {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${props}</d:prop></d:propfind>`;
    const res = await this.request('PROPFIND', href, body, { Depth: depth });
    if (res.status !== 207) throw new Error(`PROPFIND ${href} falhou: HTTP ${res.status}`);
    return res.text();
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    if (this.calendarsCache) return this.calendarsCache;

    const root = await this.propfind(this.baseUrl, '0', '<d:current-user-principal/>');
    const principal = xmlTag(xmlTag(root, 'current-user-principal') ?? '', 'href');
    if (!principal) throw new Error('CalDAV server did not return current-user-principal');

    const p = await this.propfind(principal, '0', '<c:calendar-home-set/>');
    const home = xmlTag(xmlTag(p, 'calendar-home-set') ?? '', 'href');
    if (!home) throw new Error('CalDAV server did not return calendar-home-set');

    const list = await this.propfind(home, '1', '<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/>');
    const calendars: CalendarInfo[] = [];
    for (const r of xmlResponses(list)) {
      const type = xmlTag(r, 'resourcetype') ?? '';
      if (!/<(?:[\w-]+:)?calendar\b/i.test(type)) continue;
      const comps = xmlTag(r, 'supported-calendar-component-set');
      if (comps && !/VEVENT/i.test(comps)) continue;
      const href = xmlUnescape(xmlTag(r, 'href') ?? '');
      if (!href) continue;
      calendars.push({ href, name: xmlUnescape(xmlTag(r, 'displayname') ?? '').trim() || href });
    }
    if (calendars.length === 0) throw new Error('No event calendars found in this account');
    log('info', `Calendars: ${calendars.map((c) => c.name).join(', ')}`);
    this.calendarsCache = calendars;
    return calendars;
  }

  /** Finds a calendar by name (case-insensitive) or href; with no name, uses the default. */
  async resolveCalendar(nameOrHref?: string): Promise<CalendarInfo> {
    const cals = await this.listCalendars();
    const wanted = nameOrHref ?? this.defaultCalendar;
    if (!wanted) return cals.find((c) => /^(pessoal|personal)$/i.test(c.name)) ?? cals[0];
    const hit = cals.find((c) => c.href === wanted || c.name.toLowerCase() === wanted.toLowerCase());
    if (!hit) throw new Error(`Calendar "${wanted}" not found. Available: ${cals.map((c) => c.name).join(', ')}`);
    return hit;
  }

  async listEvents(startDate: string, endDate: string, calendar?: string): Promise<CalendarEvent[]> {
    const targets = calendar ? [await this.resolveCalendar(calendar)] : await this.listCalendars();
    const from = localDateToUtcStamp(startDate, false);
    const to = localDateToUtcStamp(endDate, true);
    const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data><c:expand start="${from}" end="${to}"/></c:calendar-data></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${from}" end="${to}"/></c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;

    const events: CalendarEvent[] = [];
    for (const cal of targets) {
      const res = await this.request('REPORT', cal.href, body, { Depth: '1' });
      if (res.status !== 207) throw new Error(`REPORT em "${cal.name}" falhou: HTTP ${res.status}`);
      const xml = await res.text();
      for (const r of xmlResponses(xml)) {
        const href = xmlUnescape(xmlTag(r, 'href') ?? '');
        const data = xmlTag(r, 'calendar-data');
        if (!href || !data) continue;
        events.push(...parseEvents(xmlUnescape(data.replace(/^<!\[CDATA\[|\]\]>$/g, '')), href, cal.name));
      }
    }
    return events.sort((a, b) => a.start.localeCompare(b.start));
  }

  async createEvent(input: EventInput & { summary: string; start: string; end?: string }, calendar?: string): Promise<CalendarEvent> {
    const cal = await this.resolveCalendar(calendar);
    const allDay = Boolean(input.allDay);
    const end = input.end ?? (allDay ? nextDay(input.start) : undefined);
    if (!end) throw new Error('Missing event end (end)');

    const uid = randomUUID();
    const now = utcStamp();
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//imap-mcp-server//Calendar//EN',
      'CALSCALE:GREGORIAN',
      ...(allDay ? [] : VTIMEZONE),
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${now}`,
      `CREATED:${now}`,
      `LAST-MODIFIED:${now}`,
      `SUMMARY:${escapeText(input.summary)}`,
      `DTSTART${localToIcs(input.start, allDay)}`,
      `DTEND${localToIcs(end, allDay)}`,
      ...(input.location ? [`LOCATION:${escapeText(input.location)}`] : []),
      ...(input.description ? [`DESCRIPTION:${escapeText(input.description)}`] : []),
      ...alarmLines(input.reminderMinutes ?? []),
      'END:VEVENT',
      'END:VCALENDAR',
    ];
    const href = cal.href.replace(/\/?$/, '/') + `${uid}.ics`;
    const res = await this.request('PUT', href, lines.map(fold).join('\r\n') + '\r\n', {
      'Content-Type': 'text/calendar; charset=utf-8',
      'If-None-Match': '*',
    });
    if (res.status !== 201 && res.status !== 204) throw new Error(`Could not create the event: HTTP ${res.status} ${await res.text()}`);
    return {
      href, calendar: cal.name, uid, summary: input.summary, start: input.start, end, allDay,
      location: input.location, description: input.description, recurring: false,
    };
  }

  async updateEvent(href: string, input: EventInput): Promise<CalendarEvent> {
    const got = await this.request('GET', href);
    if (got.status !== 200) throw new Error(`Event not found (${href}): HTTP ${got.status}`);
    const etag = got.headers.get('etag');
    const lines = unfold(await got.text());

    const start = lines.findIndex((l) => l === 'BEGIN:VEVENT');
    const stop = lines.findIndex((l, i) => i > start && l === 'END:VEVENT');
    if (start < 0 || stop < 0) throw new Error('The resource has no VEVENT');
    let ev = lines.slice(start + 1, stop);
    if (ev.some((l) => propName(l) === 'RRULE')) {
      log('warn', `Editing recurring event ${href}: the change applies to the whole series`);
    }

    const currentAllDay = /VALUE=DATE(?![-\w])/i.test(ev.find((l) => propName(l) === 'DTSTART') ?? '');
    const allDay = input.allDay ?? currentAllDay;
    const set = (name: string, value: string | undefined) => {
      if (value === undefined) return;
      let depth = 0;
      const idx = ev.findIndex((l) => {
        if (l.startsWith('BEGIN:')) depth++;
        else if (l.startsWith('END:')) depth--;
        return depth === 0 && propName(l) === name;
      });
      const line = value === '' ? null : `${name}${value}`;
      if (idx >= 0) {
        if (line) ev[idx] = line; else ev.splice(idx, 1);
      } else if (line) {
        // a new property goes before the first sub-block (VALARM), otherwise at the end
        const firstBlock = ev.findIndex((l) => l.startsWith('BEGIN:'));
        ev.splice(firstBlock >= 0 ? firstBlock : ev.length, 0, line);
      }
    };

    if (input.summary !== undefined) set('SUMMARY', `:${escapeText(input.summary)}`);
    if (input.location !== undefined) set('LOCATION', input.location === '' ? '' : `:${escapeText(input.location)}`);
    if (input.description !== undefined) set('DESCRIPTION', input.description === '' ? '' : `:${escapeText(input.description)}`);
    if (input.start !== undefined) set('DTSTART', localToIcs(input.start, allDay));
    if (input.end !== undefined) set('DTEND', localToIcs(input.end, allDay));
    else if (input.allDay !== undefined && input.start !== undefined && allDay) set('DTEND', localToIcs(nextDay(input.start), true));

    if (input.reminderMinutes !== undefined) {
      const kept: string[] = [];
      let inAlarm = false;
      for (const l of ev) {
        if (l === 'BEGIN:VALARM') { inAlarm = true; continue; }
        if (l === 'END:VALARM') { inAlarm = false; continue; }
        if (!inAlarm) kept.push(l);
      }
      ev = [...kept, ...alarmLines(input.reminderMinutes)];
    }

    const seqLine = ev.find((l) => propName(l) === 'SEQUENCE');
    set('SEQUENCE', `:${(parseInt(seqLine ? propValue(seqLine) : '0', 10) || 0) + 1}`);
    const now = utcStamp();
    set('DTSTAMP', `:${now}`);
    set('LAST-MODIFIED', `:${now}`);

    let out = [...lines.slice(0, start + 1), ...ev, ...lines.slice(stop)];
    const usesTz = ev.some((l) => l.includes(`TZID=${TZID}`));
    if (usesTz && !out.some((l) => l === `TZID:${TZID}`)) {
      out.splice(out.indexOf('BEGIN:VEVENT'), 0, ...VTIMEZONE);
    }

    const res = await this.request('PUT', href, out.map(fold).join('\r\n') + '\r\n', {
      'Content-Type': 'text/calendar; charset=utf-8',
      ...(etag ? { 'If-Match': etag } : {}),
    });
    if (res.status !== 204 && res.status !== 201 && res.status !== 200) {
      throw new Error(`Could not update the event: HTTP ${res.status} ${await res.text()}`);
    }
    const parsed = parseEvents(out.join('\r\n'), href, '');
    return parsed[0];
  }

  async deleteEvent(href: string): Promise<void> {
    const res = await this.request('DELETE', href);
    if (res.status !== 204 && res.status !== 200) throw new Error(`Could not delete the event: HTTP ${res.status}`);
  }
}

let sharedCalendar: CalendarClient | null = null;

export function getCalendarClient(): CalendarClient {
  if (sharedCalendar) return sharedCalendar;
  const user = process.env.CALDAV_USER || process.env.EMAIL_USER;
  const pass = process.env.CALDAV_PASS || process.env.EMAIL_PASS;
  if (!user || !pass) throw new Error('CALDAV_USER/CALDAV_PASS (or EMAIL_USER/EMAIL_PASS) are required for the calendar');
  if (!process.env.CALDAV_URL) throw new Error('Set CALDAV_URL (e.g. https://cloud.example.com/remote.php/dav) to use the calendar tools');
  const baseUrl = process.env.CALDAV_URL.replace(/\/?$/, '/');
  sharedCalendar = new CalendarClient(baseUrl, user, pass, process.env.CALDAV_CALENDAR || undefined);
  return sharedCalendar;
}
