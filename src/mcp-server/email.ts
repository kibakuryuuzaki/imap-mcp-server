import { ImapFlow } from 'imapflow';
import type { FetchMessageObject, MessageAddressObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

function log(level: 'info' | 'warn' | 'error', message: string): void {
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] [email-client] [${level}] ${message}\n`);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EmailConfig {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  user: string;
  pass: string;
}

export interface EmailSummary {
  uid: number;
  folder: string;
  subject: string;
  from: string;
  to: string;
  date: string; // ISO 8601, '' if unknown
  flags: string[];
  hasAttachments: boolean;
}

export interface EmailAttachmentInfo {
  filename: string;
  contentType: string;
  size: number;
}

export interface FolderEntry {
  path: string;
  name: string;
  hasChildren: boolean;
}

export interface FolderListing {
  delimiter: string;
  parent: string | null;
  folders: FolderEntry[];
  totalFolders: number;
}

export interface EmailFull extends EmailSummary {
  cc?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  fromList?: MessageAddressObject[];
  toList?: MessageAddressObject[];
  ccList?: MessageAddressObject[];
  textBody: string;
  htmlBody?: string;
  attachments: EmailAttachmentInfo[];
}

export interface SearchOptions {
  folder?: string;
  query?: string; // matches subject/body/headers (IMAP TEXT search)
  from?: string;
  subject?: string;
  unseenOnly?: boolean;
  afterDate?: string; // YYYY-MM-DD
  beforeDate?: string; // YYYY-MM-DD
  limit?: number;
}

export interface SendOptions {
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  text: string;
  html?: string;
  fromName?: string; // sender display name (defaults to FROM_NAME)
  attachments?: { filename: string; contentType?: string; content: Buffer }[];
}

export interface ReplyOptions {
  folder?: string;
  uid: number;
  text: string;
  html?: string;
  replyAll?: boolean;
  quote?: boolean; // quote the original message below, Outlook-style (default: true)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Display settings (all optional).
const LOCALE = process.env.MAIL_LOCALE || 'en-US';
const TIME_ZONE = process.env.MAIL_TIME_ZONE || 'UTC';
const BODY_FONT = process.env.BODY_FONT || 'Aptos,Calibri,Arial,sans-serif';
const BODY_FONT_SIZE = process.env.BODY_FONT_SIZE || '12pt';
const formatSent = (d?: string | Date) => (d ? new Date(d).toLocaleString(LOCALE, { timeZone: TIME_ZONE }) : '');
const SENT_FOLDER = process.env.SENT_FOLDER || 'Sent';
const DRAFTS_FOLDER = process.env.DRAFTS_FOLDER || 'Drafts';

/**
 * Builds a reply with the history quoted below, like Outlook's "Reply all":
 * caller's text/HTML (+ signature) + rule + From/Sent/To/Cc/Subject header + original body.
 * The original body already carries earlier quotes, so the whole thread stays below.
 */
function buildQuotedReply(
  original: { from: string; to: string; cc?: string; subject: string; date?: string | Date; textBody: string; htmlBody?: string },
  text: string,
  html?: string,
): { text: string; html: string } {
  const sent = formatSent(original.date);
  const headerText =
    `From: ${original.from}\nSent: ${sent}\nTo: ${original.to}` +
    (original.cc ? `\nCc: ${original.cc}` : '') +
    `\nSubject: ${original.subject || ''}`;
  const quotedText = `${text}\n\n________________________________\n${headerText}\n\n${original.textBody || ''}`;

  let originalHtml = original.htmlBody
    ? sanitizeQuotedHtml(original.htmlBody.replace(/^[\s\S]*?<body[^>]*>/i, '').replace(/<\/body>[\s\S]*$/i, ''))
    : `<pre style="font-family:inherit;white-space:pre-wrap">${escHtml(original.textBody || '')}</pre>`;
  // inline (cid:) images of the original are dropped: without the attachment they render as broken icons
  originalHtml = originalHtml.replace(/<img[^>]+src=["']cid:[^"']*["'][^>]*>/gi, '');
  const ownHtml = standardBody(text, html);
  const header = headerText
    .split('\n')
    .map((l) => {
      const i = l.indexOf(':');
      return `<b>${escHtml(l.slice(0, i + 1))}</b>${escHtml(l.slice(i + 1))}`;
    })
    .join('<br>');
  const quotedHtml =
    `${ownHtml}<br><hr style="border:none;border-top:1px solid #e1e1e1">` +
    `<div style="font-family:Calibri,Arial,Helvetica,sans-serif;font-size:11pt;color:#000000">${header}</div><br>` +
    `<div>${originalHtml}</div>`;
  return { text: quotedText, html: quotedHtml };
}

/**
 * Removes active content from the original HTML before it is quoted in a reply:
 * scripts, embedded frames/objects, forms, event-handler attributes and javascript: URLs.
 * Layout (tables, styles, images) is kept so the quote still looks like the original.
 */
export function sanitizeQuotedHtml(html: string): string {
  let out = html
    // elements whose content is active: removed with their content
    .replace(/<(script|iframe|object|applet|frameset)\b[\s\S]*?<\/\1\s*>/gi, "")
    // leftover/unclosed tags of active or page-level elements; the text inside a <form> is kept
    .replace(/<\/?(script|iframe|object|embed|applet|frameset|frame|form|base|meta|link)\b[^>]*>/gi, "")
    // event handlers inside tags
    .replace(/(<[^>]*?)\s+on[a-z]+\s*=\s*("[^"]*"|\x27[^\x27]*\x27|[^\s>]+)/gi, "$1")
    // script URLs
    .replace(/\b(href|src|action|formaction|xlink:href)\s*=\s*(["\x27]?)\s*(?:javascript|vbscript|data:text\/html)[^"\x27\s>]*\2/gi, "$1=\"#\"");
  // one handler per tag is removed per pass; repeat until none is left
  for (let prev = ''; prev !== out; ) { prev = out; out = out.replace(/(<[^>]*?)\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '$1'); }
  return out;
}

/** The Message-IDs of a parsed References header, as a list. */
function refList(refs: string | string[] | undefined): string[] | undefined {
  if (!refs) return undefined;
  const list = (Array.isArray(refs) ? refs : String(refs).split(/\s+/)).map((r) => r.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

/** RFC 5322 References for a reply: the parent's References (or In-Reply-To) + the parent's Message-ID. */
function replyReferences(original: EmailFull): string | undefined {
  const chain = original.references?.length ? [...original.references] : original.inReplyTo ? [original.inReplyTo] : [];
  if (original.messageId && !chain.includes(original.messageId)) chain.push(original.messageId);
  return chain.length ? chain.join(' ') : undefined;
}

/** Address list as a header value; names with special characters are quoted. */
function formatAddresses(addrs?: MessageAddressObject[]): string {
  if (!addrs || addrs.length === 0) return '';
  return addrs
    .filter((a) => a.address)
    .map((a) => (a.name ? `${/[,;<>@"()]/.test(a.name) ? `"${a.name.replace(/["\\]/g, '\\$&')}"` : a.name} <${a.address}>` : a.address || ''))
    .join(', ');
}

const sameAddress = (a: MessageAddressObject, self: string) => (a.address || '').trim().toLowerCase() === self;

/**
 * Signature handling (all optional).
 *
 * Outlook blocks remote images by default, so signature logos linked from a URL show up as
 * "click to download". If SIGNATURE_IMG_URL_PREFIX is set, every <img> whose src starts with it
 * is swapped for an inline (cid:) attachment taken from ASSETS_DIR with the same file name.
 * If the file is missing the link is left as is, so the signature never breaks.
 */
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SIGNATURE_IMG_RE = process.env.SIGNATURE_IMG_URL_PREFIX
  ? new RegExp(escRe(process.env.SIGNATURE_IMG_URL_PREFIX.replace(/\/?$/, '/')) + '([\\w.-]+\\.(?:png|jpe?g|gif))', 'g')
  : null;
const ASSETS_DIR = process.env.ASSETS_DIR || fileURLToPath(new URL('../../assets/', import.meta.url));
const CID_DOMAIN = () => (process.env.EMAIL_USER || 'localhost').split('@').pop() || 'localhost';

/**
 * Every draft/reply body goes out in the same Outlook-like format (one <p style="margin:0"> per line)
 * and with the signature from SIGNATURE_HTML_FILE, even when the caller sends plain text or forgets it.
 *   SIGNATURE_HTML_FILE   path to an HTML signature (optional)
 *   SIGNATURE_MARKER      text that shows the signature is already in the body (default: the file's first 60 chars)
 *   SIGNATURE_STRIP_LINES regex alternatives for sign-off lines to drop from the end of plain text
 *                         when the signature is added, e.g. "jane doe|sales team"
 */
const SIGNATURE_FILE = process.env.SIGNATURE_HTML_FILE || '';
export function standardBody(text: string, html?: string): string {
  const signature = SIGNATURE_FILE && existsSync(SIGNATURE_FILE) ? readFileSync(SIGNATURE_FILE, 'utf-8') : '';
  const marker = process.env.SIGNATURE_MARKER || signature.trim().slice(0, 60);
  const hasSignature = (s: string) => !!marker && s.includes(marker);
  let body: string;
  if (html && html.trim()) {
    body = html;
  } else {
    const lines = String(text || '').replace(/\r/g, '').split('\n');
    if (signature) {
      const strip = new RegExp(`^\\s*(${process.env.SIGNATURE_STRIP_LINES ? process.env.SIGNATURE_STRIP_LINES + '|' : ''})\\s*$`, 'i');
      while (lines.length && strip.test(lines[lines.length - 1])) lines.pop();
    }
    body = lines.map((l) => `<p style="margin:0">${l.trim() ? escHtml(l) : '&nbsp;'}</p>`).join('');
  }
  if (signature && !hasSignature(body)) body += '<p style="margin:0">&nbsp;</p>' + signature;
  return `<div style="font-family:${BODY_FONT};font-size:${BODY_FONT_SIZE}">${body}</div>`;
}

// Reply-draft attachments (base64 -> Buffer) + optional .ics meeting invite (METHOD:REQUEST,
// organized by EMAIL_USER). Invite times are local to INVITE_UTC_OFFSET (default +00:00).
export type DraftAttachment = { filename: string; contentType?: string; content: Buffer };

export function buildInviteIcs(inv: {
  summary: string; start: string; end: string; attendees: string[]; meetUrl?: string; description?: string; uid?: string;
}, organizer: string): DraftAttachment {
  const utc = (s: string) => {
    const d = new Date(`${s}:00${process.env.INVITE_UTC_OFFSET || '+00:00'}`);
    if (isNaN(d.getTime())) throw new Error(`Invalid invite date: ${s}`);
    return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  };
  const esc = (s: string) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const desc = [inv.description, inv.meetUrl ? `Google Meet: ${inv.meetUrl}` : ''].filter(Boolean).join('\n');
  const lines = [
    'BEGIN:VCALENDAR', 'PRODID:-//imap-mcp-server//Invite//EN', 'VERSION:2.0', 'CALSCALE:GREGORIAN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${inv.uid || randomUUID()}@${organizer.split('@').pop()}`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`,
    `DTSTART:${utc(inv.start)}`, `DTEND:${utc(inv.end)}`,
    `SUMMARY:${esc(inv.summary)}`,
    ...(desc ? [`DESCRIPTION:${esc(desc)}`] : []),
    ...(inv.meetUrl ? [`LOCATION:${esc(inv.meetUrl)}`, `URL:${inv.meetUrl}`] : []),
    `ORGANIZER${process.env.FROM_NAME ? `;CN="${esc(process.env.FROM_NAME)}"` : ''}:mailto:${organizer}`,
    ...inv.attendees.map((a) => `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    'STATUS:CONFIRMED', 'SEQUENCE:0', 'END:VEVENT', 'END:VCALENDAR',
  ];
  return { filename: 'invite.ics', contentType: 'text/calendar; charset=UTF-8; method=REQUEST', content: Buffer.from(lines.map(foldIcs).join('\r\n') + '\r\n', 'utf-8') };
}

/** RFC 5545 line folding: at most 75 octets per line, continuation lines start with a space. */
function foldIcs(line: string): string {
  const out: string[] = [];
  let rest = line;
  let max = 75;
  while (Buffer.byteLength(rest, 'utf-8') > max) {
    let cut = Math.min(rest.length, max);
    while (Buffer.byteLength(rest.slice(0, cut), 'utf-8') > max) cut--;
    out.push((out.length ? ' ' : '') + rest.slice(0, cut));
    rest = rest.slice(cut);
    max = 74;
  }
  out.push((out.length ? ' ' : '') + rest);
  return out.join('\r\n');
}

export function draftAttachments(
  atts: { filename: string; contentType?: string; base64: string }[] | undefined,
  invite: Parameters<typeof buildInviteIcs>[0] | undefined,
  organizer: string,
): DraftAttachment[] | undefined {
  const out: DraftAttachment[] = (atts || []).map((a) => ({ filename: a.filename, contentType: a.contentType, content: Buffer.from(a.base64, 'base64') }));
  if (invite) out.push(buildInviteIcs(invite, organizer));
  return out.length ? out : undefined;
}

function inlineSignatureImages(mailOptions: nodemailer.SendMailOptions): nodemailer.SendMailOptions {
  if (typeof mailOptions.html !== 'string' || !SIGNATURE_IMG_RE) return mailOptions;
  const inline: { filename: string; content: Buffer; contentType: string; cid: string; contentDisposition: 'inline' }[] = [];
  const html = mailOptions.html.replace(SIGNATURE_IMG_RE, (url, file: string) => {
    const cid = `${file}@${CID_DOMAIN()}`;
    if (inline.some((a) => a.cid === cid)) return `cid:${cid}`;
    const path = join(ASSETS_DIR, file);
    if (!existsSync(path)) {
      log('warn', `inlineSignatureImages: ${file} not found in ASSETS_DIR, keeping the link`);
      return url;
    }
    const ext = file.split('.').pop()!.toLowerCase();
    const contentType = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
    inline.push({ filename: file, content: readFileSync(path), contentType, cid, contentDisposition: 'inline' });
    return `cid:${cid}`;
  });
  if (inline.length === 0) return mailOptions;
  return { ...mailOptions, html, attachments: [...(mailOptions.attachments || []), ...inline] };
}

function hasAttachments(structure: FetchMessageObject['bodyStructure']): boolean {
  if (!structure) return false;
  const stack = [structure];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.disposition && node.disposition.toLowerCase() === 'attachment') return true;
    if (node.childNodes) stack.push(...node.childNodes);
  }
  return false;
}

function toSummary(msg: FetchMessageObject, folder: string): EmailSummary {
  return {
    uid: msg.uid,
    folder,
    subject: msg.envelope?.subject || '(sem assunto)',
    from: formatAddresses(msg.envelope?.from),
    to: formatAddresses(msg.envelope?.to),
    date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : '',
    flags: msg.flags ? Array.from(msg.flags) : [],
    hasAttachments: hasAttachments(msg.bodyStructure),
  };
}

// ---------------------------------------------------------------------------
// EmailClient
// ---------------------------------------------------------------------------

export class EmailClient {
  /** Sender address, with FROM_NAME (or a per-call name) as display name when set. */
  private sender(name?: string): string | { name: string; address: string } {
    const n = name || process.env.FROM_NAME;
    return n ? { name: n, address: this.config.user } : this.config.user;
  }

  constructor(private readonly config: EmailConfig) {}

  get userAddress(): string {
    return this.config.user;
  }

  private async withImap<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = new ImapFlow({
      host: this.config.imapHost,
      port: this.config.imapPort,
      secure: true,
      auth: { user: this.config.user, pass: this.config.pass },
      logger: false,
      // Fail fast on network issues instead of hanging the tool call forever.
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      try {
        await client.logout();
      } catch {
        // connection may already be closed
      }
    }
  }

  async checkConnection(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.withImap(async () => {
        /* connect+logout is the check */
      });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log('error', `checkConnection failed: ${message}`);
      return { ok: false, error: message };
    }
  }

  async listFolders(prefix?: string): Promise<FolderListing> {
    return this.withImap(async (client) => {
      const list = await client.list();
      const delimiter = list[0]?.delimiter || '.';
      const parent = prefix ? prefix.trim() : '';

      // imapflow gives each entry its exact parentPath, so direct children
      // of `parent` (or the root, when parent === '') is a simple equality
      // filter - no need to split paths by delimiter ourselves.
      const directChildren = list.filter((f) => f.parentPath === parent);

      const folders: FolderEntry[] = directChildren
        .map((f) => ({
          path: f.path,
          name: f.name,
          hasChildren: list.some((other) => other.parentPath === f.path),
        }))
        .sort((a, b) => a.path.localeCompare(b.path));

      return { delimiter, parent: parent || null, folders, totalFolders: list.length };
    });
  }

  // Sent messages since a date, with recipients. Handy for automations that log
  // outgoing follow-ups on their own.
  async listSent(since: string, folder = SENT_FOLDER, limit = 200): Promise<Array<{ uid: number; date: string | null; subject: string; to: string[]; cc: string[]; messageId: string | null }>> {
    return this.withImap(async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uids = await client.search({ since }, { uid: true });
        if (!uids || uids.length === 0) return [];
        const sel = [...uids].sort((a, b) => b - a).slice(0, Math.min(limit, 500));
        const out: Array<{ uid: number; date: string | null; subject: string; to: string[]; cc: string[]; messageId: string | null }> = [];
        for await (const msg of client.fetch(sel, { envelope: true }, { uid: true })) {
          const env: any = msg.envelope || {};
          const addr = (l: any[] | undefined) => (l || []).map((a: any) => String(a.address || '').toLowerCase()).filter(Boolean);
          out.push({ uid: msg.uid, date: env.date ? new Date(env.date).toISOString() : null, subject: env.subject || '', to: addr(env.to), cc: addr(env.cc), messageId: env.messageId || null });
        }
        out.sort((a, b) => a.uid - b.uid);
        return out;
      } finally {
        lock.release();
      }
    });
  }

  async searchMessages(opts: SearchOptions): Promise<EmailSummary[]> {
    const folder = opts.folder || 'INBOX';
    const limit = Math.min(opts.limit ?? 30, 200);

    return this.withImap(async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const criteria: Record<string, unknown> = {};
        if (opts.query) criteria.text = opts.query;
        if (opts.from) criteria.from = opts.from;
        if (opts.subject) criteria.subject = opts.subject;
        if (opts.unseenOnly) criteria.seen = false;
        if (opts.afterDate) criteria.since = opts.afterDate;
        if (opts.beforeDate) criteria.before = opts.beforeDate;

        const hasCriteria = Object.keys(criteria).length > 0;
        const uids = await client.search(hasCriteria ? criteria : { all: true }, { uid: true });
        if (!uids || uids.length === 0) return [];

        // UIDs increase monotonically in practice - descending is "newest first".
        const recentUids = [...uids].sort((a, b) => b - a).slice(0, limit);

        const results: EmailSummary[] = [];
        for await (const msg of client.fetch(
          recentUids,
          { envelope: true, flags: true, bodyStructure: true },
          { uid: true },
        )) {
          results.push(toSummary(msg, folder));
        }
        // fetch() doesn't guarantee order - re-sort newest first for a stable result.
        results.sort((a, b) => b.uid - a.uid);
        return results;
      } finally {
        lock.release();
      }
    });
  }

  async getMessage(folder: string, uid: number): Promise<EmailFull | null> {
    return this.withImap(async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const msg = await client.fetchOne(
          String(uid),
          { envelope: true, flags: true, bodyStructure: true, source: true },
          { uid: true },
        );
        if (!msg || !msg.source) return null;

        const parsed = await simpleParser(msg.source);
        const summary = toSummary(msg, folder);

        return {
          ...summary,
          cc: formatAddresses(msg.envelope?.cc),
          messageId: msg.envelope?.messageId || undefined,
          inReplyTo: msg.envelope?.inReplyTo || undefined,
          references: refList(parsed.references),
          fromList: msg.envelope?.from,
          toList: msg.envelope?.to,
          ccList: msg.envelope?.cc,
          textBody: parsed.text || '',
          htmlBody: typeof parsed.html === 'string' ? parsed.html : undefined,
          attachments: (parsed.attachments || []).map((a) => ({
            filename: a.filename || '(sem nome)',
            contentType: a.contentType,
            size: a.size,
          })),
        };
      } finally {
        lock.release();
      }
    });
  }

  async getAttachment(
    folder: string,
    uid: number,
    filename: string,
  ): Promise<{ filename: string; contentType: string; content: Buffer } | null> {
    return this.withImap(async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (!msg || !msg.source) return null;

        const parsed = await simpleParser(msg.source);
        const match = (parsed.attachments || []).find((a) => (a.filename || '') === filename);
        if (!match) return null;

        return { filename, contentType: match.contentType, content: match.content };
      } finally {
        lock.release();
      }
    });
  }

  async moveMessages(
    folder: string,
    uids: number[],
    destination: string,
  ): Promise<{ moved: number[]; notFound: number[] }> {
    return this.withImap(async (client) => {
      // Fail early (and clearly) if the destination folder does not exist,
      // instead of letting the server create it or silently drop messages.
      const list = await client.list();
      if (!list.some((f) => f.path === destination)) {
        throw new Error(`Destination folder "${destination}" does not exist. Use email_list_folders to check the exact path (delimiter is ".").`);
      }

      const lock = await client.getMailboxLock(folder);
      try {
        const existing = await client.search({ uid: uids.join(',') }, { uid: true });
        const found = new Set(existing || []);
        const moved = uids.filter((u) => found.has(u));
        const notFound = uids.filter((u) => !found.has(u));
        if (moved.length > 0) {
          await client.messageMove(moved.join(','), destination, { uid: true });
        }
        log('info', `moveMessages: ${moved.length} moved from "${folder}" to "${destination}", ${notFound.length} not found`);
        return { moved, notFound };
      } finally {
        lock.release();
      }
    });
  }

  private makeTransporter() {
    return nodemailer.createTransport({
      host: this.config.smtpHost,
      port: this.config.smtpPort,
      secure: true,
      auth: { user: this.config.user, pass: this.config.pass },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
  }

  async sendMessage(opts: SendOptions): Promise<{ messageId: string }> {
    const transporter = this.makeTransporter();
    const mailOptions = inlineSignatureImages({
      from: this.sender(opts.fromName),
      to: opts.to,
      cc: opts.cc,
      bcc: opts.bcc,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
      attachments: opts.attachments,
    });
    const info = await transporter.sendMail(mailOptions);
    log('info', `sendMessage: sent to=${opts.to} subject="${opts.subject}" messageId=${info.messageId}`);
    await this.saveCopyToSent({ ...mailOptions, messageId: info.messageId });
    return { messageId: info.messageId };
  }

  /**
   * Creates a DRAFT in the drafts folder (IMAP APPEND with the \Draft flag). Nothing is sent:
   * a human reviews it and sends it from their mail client.
   */
  async createDraft(opts: SendOptions): Promise<{ folder: string; uid?: number }> {
    const draftsFolder = DRAFTS_FOLDER;
    const mailOptions = inlineSignatureImages({
      from: this.sender(),
      to: opts.to,
      cc: opts.cc,
      bcc: opts.bcc,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
      attachments: opts.attachments,
      date: new Date(),
    });
    const raw = await this.buildRaw(mailOptions);
    const res = await this.withImap(async (client) => client.append(draftsFolder, raw, ['\\Draft', '\\Seen']));
    const uid = res && typeof res === 'object' && 'uid' in res ? (res as { uid?: number }).uid : undefined;
    log('info', `createDraft: draft saved in "${draftsFolder}" to=${opts.to} subject="${opts.subject}" uid=${uid ?? '?'}`);
    return { folder: draftsFolder, uid };
  }

  /** Builds the raw RFC 822 message without sending it. */
  private async buildRaw(mailOptions: nodemailer.SendMailOptions): Promise<Buffer> {
    const streamTransport = nodemailer.createTransport({ streamTransport: true, newline: 'unix', buffer: true });
    const built = await streamTransport.sendMail(mailOptions);
    return built.message as Buffer;
  }

  /**
   * Saves a copy of a sent message in the Sent folder (IMAP APPEND); SMTP doesn't do that by itself.
   * A failure here never fails the send (the message was already delivered).
   */
  private async saveCopyToSent(mailOptions: nodemailer.SendMailOptions): Promise<void> {
    const sentFolder = SENT_FOLDER;
    try {
      const raw = await this.buildRaw(mailOptions);
      await this.withImap(async (client) => {
        await client.append(sentFolder, raw, ['\\Seen']);
      });
      log('info', `saveCopyToSent: copy saved in "${sentFolder}"`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log('warn', `saveCopyToSent: could not save a copy in "${sentFolder}" (the email itself was sent): ${message}`);
    }
  }

  /**
   * Recipients of a reply. If the original is your own message (e.g. in Sent), the reply goes to
   * its recipients; your own address is never added. Addresses are compared exactly, not by substring.
   */
  private replyRecipients(original: EmailFull, opts: { uid: number; to?: string; cc?: string; replyAll?: boolean }): { to: string; cc?: string } {
    const self = this.config.user.trim().toLowerCase();
    const isMine = (original.fromList || []).some((a) => sameAddress(a, self));
    const others = (list?: MessageAddressObject[]) => formatAddresses((list || []).filter((a) => !sameAddress(a, self)));
    const to = opts.to ?? (isMine ? others(original.toList) : formatAddresses(original.fromList) || original.from);
    let cc = opts.cc;
    if (cc === undefined && opts.replyAll) {
      cc = (isMine ? others(original.ccList) : others([...(original.toList || []), ...(original.ccList || [])])) || undefined;
    }
    if (!to) {
      throw new Error(`No recipient: message uid=${opts.uid} is from ${this.config.user} and has no other "To". Pass "to".`);
    }
    return { to, cc };
  }

  /**
   * Creates a DRAFT REPLY in the same thread (In-Reply-To/References + "RE:" + quoted history),
   * saved in the drafts folder. Nothing is sent.
   * If the original message is your own (e.g. it is in Sent), the reply goes to its recipients.
   */
  async createReplyDraft(
    opts: ReplyOptions & { to?: string; cc?: string; attachments?: DraftAttachment[] },
  ): Promise<{ folder: string; uid?: number; to: string; cc?: string; subject: string }> {
    const folder = opts.folder || 'INBOX';
    const original = await this.getMessage(folder, opts.uid);
    if (!original) {
      throw new Error(`Message uid=${opts.uid} not found in folder "${folder}"`);
    }
    const { to, cc } = this.replyRecipients(original, opts);
    const subj = original.subject || '';
    const subject = /^(re|res|ra):/i.test(subj) ? subj : `RE: ${subj}`;
    const { text: quotedText, html } = buildQuotedReply(original, opts.text, opts.html);
    const references = replyReferences(original);
    const draftsFolder = DRAFTS_FOLDER;
    const mailOptions = inlineSignatureImages({
      from: this.sender(),
      to,
      cc,
      subject,
      text: quotedText,
      html,
      inReplyTo: original.messageId,
      references,
      date: new Date(),
      attachments: opts.attachments,
    });
    const raw = await this.buildRaw(mailOptions);
    const res = await this.withImap(async (client) => client.append(draftsFolder, raw, ['\\Draft', '\\Seen']));
    const uid = res && typeof res === 'object' && 'uid' in res ? (res as { uid?: number }).uid : undefined;
    log('info', `createReplyDraft: reply draft to uid=${opts.uid} (${folder}) saved in "${draftsFolder}" uid=${uid ?? '?'}`);
    return { folder: draftsFolder, uid, to, cc, subject };
  }

  async replyMessage(
    opts: ReplyOptions & { to?: string; cc?: string },
  ): Promise<{ messageId: string; to: string; cc?: string }> {
    const folder = opts.folder || 'INBOX';
    const original = await this.getMessage(folder, opts.uid);
    if (!original) {
      throw new Error(`Message uid=${opts.uid} not found in folder "${folder}"`);
    }

    const subject = /^(re|res|ra):/i.test(original.subject || '') ? original.subject : `RE: ${original.subject}`;

    const { to, cc } = this.replyRecipients(original, opts);

    // History quoted below, Outlook-style; quote:false sends only the new text
    const body = opts.quote === false ? { text: opts.text, html: opts.html } : buildQuotedReply(original, opts.text, opts.html);

    const transporter = this.makeTransporter();
    const mailOptions = inlineSignatureImages({
      from: this.sender(),
      to,
      cc,
      subject,
      text: body.text,
      html: body.html,
      inReplyTo: original.messageId,
      references: replyReferences(original),
    });
    const info = await transporter.sendMail(mailOptions);
    log('info', `replyMessage: replied to uid=${opts.uid} to=${to} cc=${cc ?? ''} messageId=${info.messageId}`);
    await this.saveCopyToSent({ ...mailOptions, messageId: info.messageId });
    return { messageId: info.messageId, to, cc };
  }
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} environment variable is required.`);
  return v;
}

let sharedClient: EmailClient | null = null;

export function getEmailClient(): EmailClient {
  if (sharedClient) return sharedClient;

  const user = process.env.EMAIL_USER;
  const pass = process.env.EMAIL_PASS;
  if (!user || !pass) {
    throw new Error('EMAIL_USER and EMAIL_PASS environment variables are required.');
  }

  sharedClient = new EmailClient({
    imapHost: required('IMAP_HOST'),
    imapPort: parseInt(process.env.IMAP_PORT || '993', 10),
    smtpHost: required('SMTP_HOST'),
    smtpPort: parseInt(process.env.SMTP_PORT || '465', 10),
    user,
    pass,
  });
  return sharedClient;
}
