import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

// savePath is always resolved inside SAVE_DIR (default ./downloads); paths that escape it are refused.
const SAVE_DIR = resolve(process.env.SAVE_DIR || 'downloads');
function safeSavePath(p: string): string {
  const target = resolve(SAVE_DIR, p);
  const rel = relative(SAVE_DIR, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`savePath must stay inside SAVE_DIR (${SAVE_DIR})`);
  return target;
}
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { EmailClient, EmailSummary } from './email.js';
import { draftAttachments, standardBody } from './email.js';
import {
  ListFoldersInputSchema,
  SearchMessagesInputSchema,
  GetMessageInputSchema,
  SendMessageInputSchema,
  ReplyMessageInputSchema,
  CreateReplyDraftInputSchema,
  GetAttachmentInputSchema,
  MoveMessagesInputSchema,
  ListEventsInputSchema,
  CreateEventInputSchema,
  UpdateEventInputSchema,
  DeleteEventInputSchema,
} from './types.js';
import { getCalendarClient } from './calendar.js';
import type { CalendarEvent } from './calendar.js';

function formatEvent(e: CalendarEvent): string {
  const sameDay = e.end.slice(0, 10) === e.start.slice(0, 10);
  const when = e.allDay
    ? `${e.start} (dia inteiro)`
    : `${e.start.replace('T', ' ')} - ${sameDay ? e.end.slice(11) : e.end.replace('T', ' ')}`;
  return [
    `- ${when} | ${e.summary}${e.recurring ? ' [recorrente]' : ''}`,
    e.location ? `   Local: ${e.location}` : undefined,
    `   Calendar: ${e.calendar || '-'} | href: ${e.href}`,
  ].filter((l) => l !== undefined).join('\n');
}

function formatSummary(m: EmailSummary): string {
  const unread = m.flags.includes('\\Seen') ? '' : ' [unread]';
  const attach = m.hasAttachments ? ' [attachment]' : '';
  return `[uid:${m.uid}] [${m.folder}] ${m.date}${unread}${attach}\n   From: ${m.from}\n   Subject: ${m.subject}`;
}

// ── Tool Registration ───────────────────────────────────────────────────────

export function registerTools(server: Server, client: EmailClient): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'email_list_folders',
        description:
          'List mail folders (mailboxes) in the email account, one level at a time - like browsing a directory tree. ' +
          'Called with no arguments, returns the top-level folders (e.g. INBOX, Sent, Drafts, Trash). ' +
          'Each folder result says whether it has subfolders (hasChildren) - pass its path as `prefix` to list those. ' +
          'This account has a very deep folder tree (2000+ folders total organized by country/client/topic), so folders are ' +
          'always listed one level at a time rather than all at once, to avoid an oversized response.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            prefix: {
              type: 'string',
              description: 'Path of the folder to list subfolders of (e.g. "INBOX.Amostras", from a previous call\'s hasChildren=true result). Omit to list top-level folders.',
            },
          },
          required: [],
        },
      },
      {
        name: 'email_search_messages',
        description:
          'Search email messages in a folder (default INBOX). Supports free-text search, filtering by sender, subject, unread-only, and date range. Returns summaries (uid, date, from, subject) - use email_get_message with the uid to read the full body.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            folder: {
              type: 'string',
              description: 'Folder to search (default: INBOX). Use email_list_folders to see available folders.',
            },
            query: {
              type: 'string',
              description: 'Free-text search across subject/body/headers',
            },
            from: {
              type: 'string',
              description: 'Filter by sender address or name (substring match)',
            },
            subject: {
              type: 'string',
              description: 'Filter by subject (substring match)',
            },
            unseenOnly: {
              type: 'boolean',
              description: 'Only return unread messages (default: false)',
            },
            afterDate: {
              type: 'string',
              description: 'Only messages after this date (YYYY-MM-DD)',
            },
            beforeDate: {
              type: 'string',
              description: 'Only messages before this date (YYYY-MM-DD)',
            },
            limit: {
              type: 'number',
              description: 'Maximum results to return (default: 30, max: 200)',
              default: 30,
            },
          },
          required: [],
        },
      },
      {
        name: 'email_get_message',
        description:
          'Fetch the full content of one email message by uid and folder (from email_search_messages), including text body, HTML body, and attachment list (attachments are listed by name/type/size, not downloaded).',
        inputSchema: {
          type: 'object' as const,
          properties: {
            folder: {
              type: 'string',
              description: 'Folder the message is in (default: INBOX)',
            },
            uid: {
              type: 'number',
              description: 'The message uid (from email_search_messages)',
            },
          },
          required: ['uid'],
        },
      },
      {
        name: 'email_get_attachment',
        description:
          'Download one attachment from an email message (by uid/folder from email_search_messages, and exact filename from email_get_message\'s attachment list). ' +
          'Supports images, text/XML (up to 500 KB), and PDFs/binaries: pass `savePath` (relative to SAVE_DIR on the server) to save directly to disk (up to 25 MB, ideal on local PC) or omit it to get an MCP binary resource / base64 (`returnBase64: true`) up to 5 MB.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            folder: {
              type: 'string',
              description: 'Folder the message is in (default: INBOX)',
            },
            uid: {
              type: 'number',
              description: 'The message uid (from email_search_messages)',
            },
            filename: {
              type: 'string',
              description: 'Exact attachment filename, from email_get_message\'s attachment list',
            },
            savePath: {
              type: 'string',
              description: 'Optional path, relative to SAVE_DIR on the server, to save the attachment directly to disk (up to 25 MB).',
            },
            returnBase64: {
              type: 'boolean',
              description: 'If true, returns base64 text instead of binary resource for attachments up to 5 MB (default: false).',
              default: false,
            },
          },
          required: ['uid', 'filename'],
        },
      },
      {
        name: 'email_send_message',
        description: 'Send a new email from the configured account (EMAIL_USER). Supports plain text and/or HTML body.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            to: { type: 'string', description: 'Recipient address(es), comma-separated for multiple' },
            cc: { type: 'string', description: 'CC address(es), comma-separated' },
            bcc: { type: 'string', description: 'BCC address(es), comma-separated' },
            subject: { type: 'string', description: 'Email subject' },
            text: { type: 'string', description: 'Email body (plain text). Always required, even when html is also sent, as a fallback for clients that cannot render HTML.' },
            html: { type: 'string', description: 'Optional HTML body (e.g. to include a formatted signature). When present, most email clients render this instead of the plain-text body.' },
          },
          required: ['to', 'subject', 'text'],
        },
      },
      {
        name: 'email_create_draft',
        description:
          'Create a DRAFT (nothing is sent) in the drafts folder (DRAFTS_FOLDER), ready for a human to review and send from their mail client. ' +
          'Use this instead of email_send_message whenever an automation writes on your behalf and you want a double check. Same fields as email_send_message.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            to: { type: 'string', description: 'Recipient address(es), comma-separated for multiple' },
            cc: { type: 'string', description: 'CC address(es), comma-separated' },
            bcc: { type: 'string', description: 'BCC address(es), comma-separated' },
            subject: { type: 'string', description: 'Email subject' },
            text: { type: 'string', description: 'Email body (plain text). Always required, even when html is also sent.' },
            html: { type: 'string', description: 'Optional HTML body (e.g. with the formatted signature).' },
          },
          required: ['to', 'subject', 'text'],
        },
      },
      {
        name: 'email_create_reply_draft',
        description:
          'Create a DRAFT REPLY in the same conversation (nothing is sent): sets "RE:" subject, In-Reply-To/References headers and quotes the original below, then saves it in the drafts folder to review and send. ' +
          'Use the uid/folder of the LAST message of the thread (it may be in the Sent folder when you wrote last — then the reply goes to the people that message was sent to). ' +
          'Optional to/cc override the automatic recipients.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            folder: { type: 'string', description: 'Folder the original message is in (default: INBOX)' },
            uid: { type: 'number', description: 'The uid of the message being replied to' },
            text: { type: 'string', description: 'Reply body (plain text). Always required.' },
            html: { type: 'string', description: 'Optional HTML body (e.g. with the formatted signature). The quoted original is appended automatically.' },
            replyAll: { type: 'boolean', description: 'Also copy the other recipients of the original (default: false)', default: false },
            to: { type: 'string', description: 'Optional: override the To recipients' },
            cc: { type: 'string', description: 'Optional: override the Cc recipients' },
            attachments: {
              type: 'array',
              description: 'Optional files to attach (max 10, small files: base64 content).',
              items: {
                type: 'object',
                properties: {
                  filename: { type: 'string' },
                  contentType: { type: 'string' },
                  base64: { type: 'string', description: 'File content in base64' },
                },
                required: ['filename', 'base64'],
              },
            },
            invite: {
              type: 'object',
              description: 'Optional meeting invite: attaches invite.ics (METHOD:REQUEST, Accept/Decline) organized by EMAIL_USER.',
              properties: {
                summary: { type: 'string', description: 'Event title' },
                start: { type: 'string', description: 'Start, YYYY-MM-DDTHH:MM local time (INVITE_UTC_OFFSET)' },
                end: { type: 'string', description: 'End, YYYY-MM-DDTHH:MM local time (INVITE_UTC_OFFSET)' },
                attendees: { type: 'array', items: { type: 'string' }, description: 'E-mails of the attendees' },
                meetUrl: { type: 'string', description: 'Google Meet link' },
                description: { type: 'string', description: 'Agenda (optional)' },
              },
              required: ['summary', 'start', 'end', 'attendees'],
            },
          },
          required: ['uid', 'text'],
        },
      },
      {
        name: 'email_move_message',
        description:
          'Move one or more email messages (by uid, from email_search_messages) from one folder to another - e.g. from "INBOX" to "INBOX.Archive". ' +
          'Folder paths use "." as the delimiter. The destination folder must already exist. Returns which uids were moved and which were not found.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            folder: {
              type: 'string',
              description: 'Folder the messages are currently in (default: INBOX)',
            },
            uids: {
              type: 'array',
              items: { type: 'number' },
              description: 'List of message uids to move (from email_search_messages), max 200',
            },
            destination: {
              type: 'string',
              description: 'Exact path of the destination folder (e.g. "INBOX.CRM_Arquivado")',
            },
          },
          required: ['uids', 'destination'],
        },
      },
      {
        name: 'email_reply_message',
        description:
          'Reply to an existing email message (by uid/folder from email_search_messages or email_get_message). Automatically sets subject ("RE: ..."), In-Reply-To/References headers, and recipients, and quotes the original message below the reply like Outlook (see quote). You can reply on your OWN last message (e.g. in the Sent folder): then the reply goes to the people that message was sent to (and its Cc with replyAll), never to your own address. Optional to/cc override the automatic recipients. Supports plain text and/or HTML body.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            folder: {
              type: 'string',
              description: 'Folder the original message is in (default: INBOX)',
            },
            uid: {
              type: 'number',
              description: 'The uid of the message being replied to',
            },
            text: {
              type: 'string',
              description: 'Reply body (plain text). Always required, even when html is also sent, as a fallback for clients that cannot render HTML.',
            },
            html: {
              type: 'string',
              description: 'Optional HTML body (e.g. to include a formatted signature). When present, most email clients render this instead of the plain-text body.',
            },
            replyAll: {
              type: 'boolean',
              description: 'Reply to all: also copy the other To/Cc recipients of the original, minus your own address (default: false)',
              default: false,
            },
            quote: {
              type: 'boolean',
              description: 'Quote the original message below the reply, like Outlook (header From/Sent/To/Cc/Subject + original body, which already carries the earlier history). Default: true. Do NOT paste the history into text/html yourself — set false only to send the new text alone.',
              default: true,
            },
            to: {
              type: 'string',
              description: 'Optional: override the To recipients (comma-separated)',
            },
            cc: {
              type: 'string',
              description: 'Optional: override the Cc recipients (comma-separated)',
            },
          },
          required: ['uid', 'text'],
        },
      },
      {
        name: 'calendar_list_calendars',
        description:
          'List the calendars of the CalDAV account (CALDAV_URL). Use the name in the other calendar_* tools.',
        inputSchema: { type: 'object' as const, properties: {}, required: [] },
      },
      {
        name: 'calendar_list_events',
        description:
          'List events of the CalDAV calendar between two dates (inclusive), all calendars unless one is named. Times are local to CALENDAR_TZID. ' +
          'Recurring events come expanded, one line per occurrence. Each event has an href - use it in calendar_update_event / calendar_delete_event.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            startDate: { type: 'string', description: 'First day (YYYY-MM-DD)' },
            endDate: { type: 'string', description: 'Last day, inclusive (YYYY-MM-DD)' },
            calendar: { type: 'string', description: 'Calendar name (from calendar_list_calendars). Omit for all.' },
          },
          required: ['startDate', 'endDate'],
        },
      },
      {
        name: 'calendar_create_event',
        description:
          'Create an event in the CalDAV calendar (default: CALDAV_CALENDAR). Local time, format YYYY-MM-DDTHH:MM; all-day events use YYYY-MM-DD with allDay=true. No invitations are sent.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            summary: { type: 'string', description: 'Event title' },
            start: { type: 'string', description: 'Start, YYYY-MM-DDTHH:MM (local time) or YYYY-MM-DD if allDay' },
            end: { type: 'string', description: 'End, same format as start. Optional only for all-day events (defaults to one day).' },
            allDay: { type: 'boolean', description: 'All-day event (default: false)' },
            location: { type: 'string', description: 'Location' },
            description: { type: 'string', description: 'Notes' },
            reminderMinutes: { type: 'array', items: { type: 'number' }, description: 'Pop-up reminders, minutes before start (e.g. [1440, 60]). Max 5.' },
            calendar: { type: 'string', description: 'Calendar name (default: CALDAV_CALENDAR, or the first calendar)' },
          },
          required: ['summary', 'start'],
        },
      },
      {
        name: 'calendar_update_event',
        description:
          'Change an event of the CalDAV calendar by href (from calendar_list_events). Only the fields sent are changed; send "" in location/description to clear them. ' +
          'reminderMinutes replaces all reminders. On a recurring event the change applies to the whole series.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            href: { type: 'string', description: 'Event href (from calendar_list_events or calendar_create_event)' },
            summary: { type: 'string' },
            start: { type: 'string', description: 'YYYY-MM-DDTHH:MM (local time) or YYYY-MM-DD if allDay' },
            end: { type: 'string', description: 'Same format as start' },
            allDay: { type: 'boolean' },
            location: { type: 'string' },
            description: { type: 'string' },
            reminderMinutes: { type: 'array', items: { type: 'number' } },
          },
          required: ['href'],
        },
      },
      {
        name: 'calendar_delete_event',
        description:
          'Delete an event from the CalDAV calendar by href (from calendar_list_events). On a recurring event it deletes the whole series. Confirm with the user before deleting.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            href: { type: 'string', description: 'Event href (from calendar_list_events)' },
          },
          required: ['href'],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      switch (name) {
        case 'email_list_folders': {
          const parsed = ListFoldersInputSchema.parse(args ?? {});
          const listing = await client.listFolders(parsed.prefix);

          if (listing.folders.length === 0) {
            const scope = listing.parent ? `under "${listing.parent}"` : 'at the top level';
            return {
              content: [{
                type: 'text' as const,
                text: `No subfolders found ${scope}. (Account has ${listing.totalFolders} folders total - check the prefix path is correct.)`,
              }],
            };
          }

          const scopeLabel = listing.parent ? `Subfolders of "${listing.parent}"` : 'Top-level folders';
          const formatted = listing.folders
            .map((f) => `  - ${f.name}${f.hasChildren ? ' (has subfolders - path: ' + f.path + ')' : ''}`)
            .join('\n');

          return {
            content: [{
              type: 'text' as const,
              text: `${scopeLabel} (${listing.folders.length} of ${listing.totalFolders} folders total in the account):\n\n${formatted}`,
            }],
          };
        }

        case 'email_search_messages': {
          const parsed = SearchMessagesInputSchema.parse(args ?? {});
          const results = await client.searchMessages(parsed);
          const folder = parsed.folder || 'INBOX';

          if (results.length === 0) {
            return {
              content: [{ type: 'text' as const, text: `No messages found in "${folder}" matching the given filters.` }],
            };
          }

          const formatted = results.map(formatSummary).join('\n\n');
          return {
            content: [{
              type: 'text' as const,
              text: `${results.length} messages in "${folder}":\n\n${formatted}`,
            }],
          };
        }

        case 'email_get_message': {
          const parsed = GetMessageInputSchema.parse(args);
          const msg = await client.getMessage(parsed.folder, parsed.uid);

          if (!msg) {
            return {
              content: [{
                type: 'text' as const,
                text: `No message with uid=${parsed.uid} found in folder "${parsed.folder}".`,
              }],
              isError: true,
            };
          }

          const attachLines = msg.attachments.length
            ? msg.attachments.map((a) => `  - ${a.filename} (${a.contentType}, ${a.size} bytes)`).join('\n')
            : '  (none)';

          const text = [
            `From: ${msg.from}`,
            `To: ${msg.to}`,
            msg.cc ? `Cc: ${msg.cc}` : undefined,
            `Subject: ${msg.subject}`,
            `Date: ${msg.date}`,
            `Folder: ${msg.folder}  UID: ${msg.uid}`,
            '',
            'Body:',
            msg.textBody || '(empty body)',
            '',
            `Attachments (${msg.attachments.length}):`,
            attachLines,
          ].filter((l) => l !== undefined).join('\n');

          return { content: [{ type: 'text' as const, text }] };
        }

        case 'email_get_attachment': {
          const parsed = GetAttachmentInputSchema.parse(args);
          const attachment = await client.getAttachment(parsed.folder, parsed.uid, parsed.filename);

          if (!attachment) {
            return {
              content: [{
                type: 'text' as const,
                text: `No attachment named "${parsed.filename}" found on message uid=${parsed.uid} in folder "${parsed.folder}". Check the exact filename from email_get_message's attachment list.`,
              }],
              isError: true,
            };
          }

          const sha256 = createHash('sha256').update(attachment.content).digest('hex');

          if (parsed.savePath) {
            if (attachment.content.length > 25 * 1024 * 1024) {
              return {
                content: [{
                  type: 'text' as const,
                  text: `Attachment "${attachment.filename}" is ${attachment.content.length} bytes, exceeding the 25 MB limit for savePath.`,
                }],
                isError: true,
              };
            }
            const target = safeSavePath(parsed.savePath);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, attachment.content);
            return {
              content: [{
                type: 'text' as const,
                text: `Saved attachment "${attachment.filename}" to ${target}\nContent-Type: ${attachment.contentType}\nSize: ${attachment.content.length} bytes\nSHA-256: ${sha256}`,
              }],
            };
          }

          if (attachment.contentType.startsWith('image/') && !parsed.returnBase64) {
            return {
              content: [{
                type: 'image' as const,
                data: attachment.content.toString('base64'),
                mimeType: attachment.contentType,
              }],
            };
          }

          // Text (XML, CSV, TXT, JSON): returns the content as UTF-8, up to 500 KB
          const isText = /^text\/|xml|json|csv/i.test(attachment.contentType)
            || /\.(xml|txt|csv|json)$/i.test(attachment.filename);
          if (isText && attachment.content.length <= 500 * 1024 && !parsed.returnBase64) {
            return {
              content: [{
                type: 'text' as const,
                text: attachment.content.toString('utf-8'),
              }],
            };
          }

          if (attachment.content.length > 5 * 1024 * 1024) {
            return {
              content: [{
                type: 'text' as const,
                text: `Attachment "${attachment.filename}" (${attachment.contentType}, ${attachment.content.length} bytes) exceeds 5 MB inline limit; pass savePath to save to disk (up to 25 MB).`,
              }],
            };
          }

          if (parsed.returnBase64) {
            return {
              content: [{
                type: 'text' as const,
                text: `Filename: ${attachment.filename}\nContent-Type: ${attachment.contentType}\nSize: ${attachment.content.length} bytes\nSHA-256: ${sha256}\nBase64:\n${attachment.content.toString('base64')}`,
              }],
            };
          }

          return {
            content: [
              {
                type: 'resource' as const,
                resource: {
                  uri: `attachment://${encodeURIComponent(parsed.folder)}/${parsed.uid}/${encodeURIComponent(attachment.filename)}`,
                  mimeType: attachment.contentType || 'application/octet-stream',
                  blob: attachment.content.toString('base64'),
                },
              },
              {
                type: 'text' as const,
                text: `Attachment "${attachment.filename}" (${attachment.contentType}, ${attachment.content.length} bytes, SHA-256: ${sha256}). Use savePath to save directly to disk (up to 25 MB) or returnBase64: true for inline base64.`,
              },
            ],
          };
        }

        case 'email_send_message': {
          const parsed = SendMessageInputSchema.parse(args);
          const sent = await client.sendMessage(parsed);
          return {
            content: [{
              type: 'text' as const,
              text: `Email sent to ${parsed.to}.\nSubject: ${parsed.subject}\nMessage ID: ${sent.messageId}`,
            }],
          };
        }

        case 'email_create_draft': {
          const parsed = SendMessageInputSchema.parse(args);
          const draft = await client.createDraft({ ...parsed, html: standardBody(parsed.text, parsed.html) });
          return {
            content: [{
              type: 'text' as const,
              text: `Draft saved in "${draft.folder}" (NOT sent).
To: ${parsed.to}${parsed.cc ? `
Cc: ${parsed.cc}` : ''}
Subject: ${parsed.subject}${draft.uid ? `
uid: ${draft.uid}` : ''}`,
            }],
          };
        }

        case 'email_create_reply_draft': {
          const parsed = CreateReplyDraftInputSchema.parse(args);
          const attachments = draftAttachments(parsed.attachments, parsed.invite, client.userAddress);
          const draft = await client.createReplyDraft({ ...parsed, attachments });
          return {
            content: [{
              type: 'text' as const,
              text: `Reply draft saved in "${draft.folder}" (NOT sent), in the same conversation as uid=${parsed.uid} ("${parsed.folder}").
To: ${draft.to}${draft.cc ? `
Cc: ${draft.cc}` : ''}
Subject: ${draft.subject}${draft.uid ? `
uid: ${draft.uid}` : ''}${attachments ? `
Attachments: ${attachments.map((a) => a.filename).join(', ')}` : ''}`,
            }],
          };
        }

        case 'email_move_message': {
          const parsed = MoveMessagesInputSchema.parse(args);
          const result = await client.moveMessages(parsed.folder, parsed.uids, parsed.destination);
          const lines = [
            `Moved ${result.moved.length} message(s) from "${parsed.folder}" to "${parsed.destination}".`,
          ];
          if (result.moved.length) lines.push(`Moved uids: ${result.moved.join(', ')}`);
          if (result.notFound.length) lines.push(`Not found in "${parsed.folder}" (skipped): ${result.notFound.join(', ')}`);
          return {
            content: [{ type: 'text' as const, text: lines.join('\n') }],
            isError: result.moved.length === 0,
          };
        }

        case 'email_reply_message': {
          const parsed = ReplyMessageInputSchema.parse(args);
          const sent = await client.replyMessage(parsed);
          return {
            content: [{
              type: 'text' as const,
              text: `Reply sent (to uid=${parsed.uid} in "${parsed.folder}").\nTo: ${sent.to}${sent.cc ? `\nCc: ${sent.cc}` : ''}\nMessage ID: ${sent.messageId}`,
            }],
          };
        }

        case 'calendar_list_calendars': {
          const cals = await getCalendarClient().listCalendars();
          return {
            content: [{
              type: 'text' as const,
              text: `${cals.length} calendar(s):\n\n${cals.map((c) => `- ${c.name} (href: ${c.href})`).join('\n')}`,
            }],
          };
        }

        case 'calendar_list_events': {
          const parsed = ListEventsInputSchema.parse(args);
          const events = await getCalendarClient().listEvents(parsed.startDate, parsed.endDate, parsed.calendar);
          const range = `${parsed.startDate} a ${parsed.endDate}`;
          return {
            content: [{
              type: 'text' as const,
              text: events.length
                ? `${events.length} event(s) in ${range} (local time):\n\n${events.map(formatEvent).join('\n')}`
                : `Nenhum evento de ${range}.`,
            }],
          };
        }

        case 'calendar_create_event': {
          const { calendar, ...input } = CreateEventInputSchema.parse(args);
          const event = await getCalendarClient().createEvent(input, calendar);
          return { content: [{ type: 'text' as const, text: `Evento criado:\n${formatEvent(event)}` }] };
        }

        case 'calendar_update_event': {
          const { href, ...input } = UpdateEventInputSchema.parse(args);
          const event = await getCalendarClient().updateEvent(href, input);
          return { content: [{ type: 'text' as const, text: `Evento atualizado:\n${formatEvent(event)}` }] };
        }

        case 'calendar_delete_event': {
          const parsed = DeleteEventInputSchema.parse(args);
          await getCalendarClient().deleteEvent(parsed.href);
          return { content: [{ type: 'text' as const, text: `Evento apagado (${parsed.href}).` }] };
        }

        default:
          return {
            content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
            isError: true,
          };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text' as const, text: `Error executing ${name}: ${message}` }],
        isError: true,
      };
    }
  });
}
