import { z } from 'zod';

// ── Tool Input Schemas ──────────────────────────────────────────────────────

export const ListFoldersInputSchema = z.object({
  prefix: z.string().min(1).optional(),
});

export type ListFoldersInput = z.infer<typeof ListFoldersInputSchema>;

export const SearchMessagesInputSchema = z.object({
  folder: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
  from: z.string().min(1).optional(),
  subject: z.string().min(1).optional(),
  unseenOnly: z.boolean().optional(),
  afterDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
    .optional(),
  beforeDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
    .optional(),
  limit: z.number().int().positive().max(200).default(30),
});

export type SearchMessagesInput = z.infer<typeof SearchMessagesInputSchema>;

export const GetMessageInputSchema = z.object({
  folder: z.string().min(1).default('INBOX'),
  uid: z.number().int().positive('uid is required'),
});

export type GetMessageInput = z.infer<typeof GetMessageInputSchema>;

export const SendMessageInputSchema = z.object({
  to: z.string().min(1, 'Recipient address is required'),
  cc: z.string().min(1).optional(),
  bcc: z.string().min(1).optional(),
  subject: z.string().min(1, 'Subject is required'),
  text: z.string().min(1, 'Message body is required'),
  html: z.string().min(1).optional(),
});

export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

export const ReplyMessageInputSchema = z.object({
  folder: z.string().min(1).default('INBOX'),
  uid: z.number().int().positive('uid is required'),
  text: z.string().min(1, 'Reply text is required'),
  html: z.string().min(1).optional(),
  replyAll: z.boolean().default(false),
  quote: z.boolean().default(true), // quote the history below the reply
  to: z.string().min(1).optional(), // overrides the automatic recipients
  cc: z.string().optional(),
});

export type ReplyMessageInput = z.infer<typeof ReplyMessageInputSchema>;

// Reply draft with attachments and an optional .ics invite (Accept/Decline).
export const DraftAttachmentSchema = z.object({
  filename: z.string().min(1).max(200),
  contentType: z.string().min(1).optional(),
  base64: z.string().min(1),
});

const BRT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
export const InviteSchema = z.object({
  summary: z.string().min(1).max(300),
  start: z.string().regex(BRT, 'start = YYYY-MM-DDTHH:MM (local time)'),
  end: z.string().regex(BRT, 'end = YYYY-MM-DDTHH:MM (local time)'),
  attendees: z.array(z.string().email()).min(1).max(30),
  meetUrl: z.string().url().optional(),
  description: z.string().max(2000).optional(),
  uid: z.string().min(1).max(120).optional(),
});

export type InviteInput = z.infer<typeof InviteSchema>;

export const CreateReplyDraftInputSchema = ReplyMessageInputSchema.extend({
  attachments: z.array(DraftAttachmentSchema).max(10).optional(),
  invite: InviteSchema.optional(),
});

export type CreateReplyDraftInput = z.infer<typeof CreateReplyDraftInputSchema>;

export const GetAttachmentInputSchema = z.object({
  folder: z.string().min(1).default('INBOX'),
  uid: z.number().int().positive('uid is required'),
  filename: z.string().min(1, 'filename is required (from email_get_message attachment list)'),
  savePath: z.string().min(1).optional(),
  returnBase64: z.boolean().default(false),
});

export type GetAttachmentInput = z.infer<typeof GetAttachmentInputSchema>;

export const MoveMessagesInputSchema = z.object({
  folder: z.string().min(1).default('INBOX'),
  uids: z.array(z.number().int().positive()).min(1, 'At least one uid is required').max(200),
  destination: z.string().min(1, 'Destination folder is required'),
});

export type MoveMessagesInput = z.infer<typeof MoveMessagesInputSchema>;

// ── Agenda (CalDAV) — 14/10/2026 ───────────────────────────────────────────

const LocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format');
const LocalDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/, 'Use YYYY-MM-DDTHH:MM (local time) or YYYY-MM-DD for all-day events');

export const ListEventsInputSchema = z.object({
  startDate: LocalDate,
  endDate: LocalDate,
  calendar: z.string().min(1).optional(),
});

export type ListEventsInput = z.infer<typeof ListEventsInputSchema>;

export const CreateEventInputSchema = z.object({
  summary: z.string().min(1, 'summary is required'),
  start: LocalDateTime,
  end: LocalDateTime.optional(),
  allDay: z.boolean().optional(),
  location: z.string().optional(),
  description: z.string().optional(),
  reminderMinutes: z.array(z.number().int().min(0)).max(5).optional(),
  calendar: z.string().min(1).optional(),
});

export type CreateEventInput = z.infer<typeof CreateEventInputSchema>;

export const UpdateEventInputSchema = z.object({
  href: z.string().min(1, 'href is required (from calendar_list_events)'),
  summary: z.string().min(1).optional(),
  start: LocalDateTime.optional(),
  end: LocalDateTime.optional(),
  allDay: z.boolean().optional(),
  location: z.string().optional(),
  description: z.string().optional(),
  reminderMinutes: z.array(z.number().int().min(0)).max(5).optional(),
});

export type UpdateEventInput = z.infer<typeof UpdateEventInputSchema>;

export const DeleteEventInputSchema = z.object({
  href: z.string().min(1, 'href is required (from calendar_list_events)'),
});

export type DeleteEventInput = z.infer<typeof DeleteEventInputSchema>;
