/**
 * HTTP entrypoint for the IMAP email MCP server.
 * Use this for Cowork (Claude Desktop) via a cloudflared tunnel.
 *
 * Supports multiple concurrent MCP sessions - each `initialize` handshake
 * creates a fresh Server + Transport pair. Sessions share a single
 * EmailClient (IMAP/SMTP connections are opened per-call, not held open).
 *
 * Claude Code uses index.ts (stdio transport).
 * Cowork uses this file (StreamableHTTP transport) + cloudflared tunnel for HTTPS.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getEmailClient, draftAttachments } from './email.js';
import { CreateReplyDraftInputSchema } from './types.js';
import type { EmailClient } from './email.js';
import { registerTools } from './tools.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// Require an explicit port. Pick any free high port on your machine - the
// server binds to 127.0.0.1 only; a tunnel or reverse proxy handles exposure.
const rawPort = process.env.MCP_HTTP_PORT;
if (!rawPort) {
  process.stderr.write(
    '[imap-mcp-server-http] ERROR: MCP_HTTP_PORT is required. Set it to any free high port.\n',
  );
  process.exit(1);
}
const PORT = parseInt(rawPort, 10);
if (!Number.isFinite(PORT) || PORT <= 0 || PORT > 65535) {
  process.stderr.write(
    `[imap-mcp-server-http] ERROR: MCP_HTTP_PORT="${rawPort}" is not a valid port.\n`,
  );
  process.exit(1);
}

// /mcp needs MCP_AUTH_TOKEN. Running without one must be asked for explicitly.
const MCP_TOKEN = process.env.MCP_AUTH_TOKEN || '';
if (!MCP_TOKEN && process.env.MCP_ALLOW_NO_AUTH !== '1') {
  process.stderr.write(
    '[imap-mcp-server-http] ERROR: MCP_AUTH_TOKEN is required (anyone who reaches /mcp can read and send your mail).\n' +
    '  For a local-only test you can set MCP_ALLOW_NO_AUTH=1 instead.\n',
  );
  process.exit(1);
}
// CORS is off by default (MCP clients call the server directly); set MCP_CORS_ORIGIN to allow one origin.
const CORS_ORIGIN = process.env.MCP_CORS_ORIGIN || '';
const MAX_SESSIONS = parseInt(process.env.MCP_MAX_SESSIONS || '50', 10);

/** Constant-time token comparison. */
function tokenMatches(supplied: string | null | undefined, required: string): boolean {
  const a = Buffer.from(supplied ?? '');
  const b = Buffer.from(required);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function log(message: string): void {
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] [imap-mcp-server-http] ${message}\n`);
}

function logError(message: string, error?: unknown): void {
  const detail = error instanceof Error ? error.message : String(error ?? '');
  const ts = new Date().toISOString();
  process.stderr.write(
    `[${ts}] [imap-mcp-server-http] ERROR: ${message}${detail ? ` -- ${detail}` : ''}\n`,
  );
}

// ---------------------------------------------------------------------------
// Session management - one MCP Server + Transport per client session
// ---------------------------------------------------------------------------

interface McpSession {
  transport: StreamableHTTPServerTransport;
  server: Server;
  createdAt: number;
  lastUsed: number;
}

const sessions = new Map<string, McpSession>();

// Clean up idle sessions every 10 minutes (no request for 30 minutes)
const SESSION_TTL_MS = 30 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.lastUsed > SESSION_TTL_MS) {
      log(`Cleaning up stale session ${id}`);
      session.transport.close?.();
      session.server.close?.();
      sessions.delete(id);
    }
  }
}, 10 * 60 * 1000);

// ---------------------------------------------------------------------------
// /api/send: plain REST endpoint for apps that can't speak MCP (e.g. Apps Script, n8n)
// ---------------------------------------------------------------------------
// POST JSON with Authorization: Bearer <SEND_API_TOKEN>. Sends through SMTP and keeps
// a copy in the Sent folder.

const SEND_MAX_BYTES = 20 * 1024 * 1024; // room for base64 PDF attachments

const ApiSendSchema = z.object({
  to: z.string().min(1),
  cc: z.string().min(1).optional(),
  bcc: z.string().min(1).optional(),
  subject: z.string().min(1),
  text: z.string().min(1),
  html: z.string().min(1).optional(),
  fromName: z.string().min(1).max(120).optional(),
  attachments: z.array(z.object({
    filename: z.string().min(1).max(200),
    contentType: z.string().min(1).optional(),
    base64: z.string().min(1),
  })).max(10).optional(),
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > SEND_MAX_BYTES) throw new Error('Request body too large (20 MB limit)');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

// /api/reply-draft: DRAFT REPLY in the same thread, with attachments and/or an .ics invite.
// Same token as /api/send.
async function handleApiReplyDraft(req: IncomingMessage, res: ServerResponse, client: EmailClient): Promise<void> {
  const requiredToken = process.env.SEND_API_TOKEN;
  if (!requiredToken) { sendJson(res, 503, { error: 'SEND_API_TOKEN is not set' }); return; }
  const supplied = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied); const b = Buffer.from(requiredToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) { log(`Rejected ${req.method} /api/reply-draft - invalid token`); sendJson(res, 401, { error: 'Unauthorized' }); return; }
  if (req.method !== 'POST') { sendJson(res, 405, { error: 'Use POST' }); return; }
  try {
    const parsed = CreateReplyDraftInputSchema.parse(JSON.parse(await readBody(req)));
    const attachments = draftAttachments(parsed.attachments, parsed.invite, client.userAddress);
    const draft = await client.createReplyDraft({ ...parsed, attachments });
    log(`/api/reply-draft OK uid=${parsed.uid} (${parsed.folder}) anexos=${attachments?.length ?? 0}`);
    sendJson(res, 200, { success: true, ...draft });
  } catch (error) {
    logError('/api/reply-draft FAILED', error);
    const status = error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500;
    sendJson(res, status, { success: false, error: error instanceof Error ? error.message : String(error) });
  }
}

// /api/sent: lists messages in the Sent folder since ?since=YYYY-MM-DD, with recipients.
// Same token as /api/send. Read-only.
async function handleApiSent(req: IncomingMessage, res: ServerResponse, client: EmailClient, url: URL): Promise<void> {
  const requiredToken = process.env.SEND_API_TOKEN;
  if (!requiredToken) { sendJson(res, 503, { error: 'SEND_API_TOKEN is not set' }); return; }
  const supplied = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied); const b = Buffer.from(requiredToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) { log(`Rejected ${req.method} /api/sent - invalid token`); sendJson(res, 401, { error: 'Unauthorized' }); return; }
  if (req.method !== 'GET') { sendJson(res, 405, { error: 'Use GET' }); return; }
  const since = url.searchParams.get('since') || new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) { sendJson(res, 400, { error: 'since = AAAA-MM-DD' }); return; }
  try {
    const items = await client.listSent(since);
    sendJson(res, 200, { success: true, since, count: items.length, items });
  } catch (error) {
    logError('/api/sent FAILED', error);
    sendJson(res, 500, { success: false, error: error instanceof Error ? error.message : String(error) });
  }
}

// /api/draft: same body as /api/send, but saves a draft (nothing is sent).
async function handleApiSend(req: IncomingMessage, res: ServerResponse, client: EmailClient, draft = false): Promise<void> {
  const requiredToken = process.env.SEND_API_TOKEN;
  if (!requiredToken) {
    sendJson(res, 503, { error: 'REST API disabled: SEND_API_TOKEN is not set' });
    return;
  }
  const supplied = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(requiredToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    log(`Rejected ${req.method} /api/send - missing or invalid token`);
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Use POST' });
    return;
  }
  try {
    const parsed = ApiSendSchema.parse(JSON.parse(await readBody(req)));
    const opts = {
      to: parsed.to,
      cc: parsed.cc,
      bcc: parsed.bcc,
      subject: parsed.subject,
      text: parsed.text,
      html: parsed.html,
      fromName: parsed.fromName,
      attachments: parsed.attachments?.map((x) => ({
        filename: x.filename,
        contentType: x.contentType,
        content: Buffer.from(x.base64, 'base64'),
      })),
    };
    if (draft) {
      const saved = await client.createDraft(opts);
      log(`/api/draft OK to=${parsed.to} subject="${parsed.subject}"`);
      sendJson(res, 200, { success: true, folder: saved.folder, uid: saved.uid });
      return;
    }
    const sent = await client.sendMessage(opts);
    log(`/api/send OK to=${parsed.to} subject="${parsed.subject}"`);
    sendJson(res, 200, { success: true, messageId: sent.messageId });
  } catch (error) {
    logError('/api/send FAILED', error);
    const status = error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500;
    sendJson(res, status, { success: false, error: error instanceof Error ? error.message : String(error) });
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  log('Starting IMAP email MCP HTTP server');

  // --- Email client (shared across all MCP sessions) ---
  const emailClient = getEmailClient();
  log('Checking IMAP connection...');
  const check = await emailClient.checkConnection();
  if (!check.ok) {
    logError('Failed to connect to IMAP server - check EMAIL_USER/EMAIL_PASS/IMAP_HOST', check.error);
    process.exit(1);
  }
  log('IMAP connection OK - email client ready');

  /**
   * Create a new MCP server + transport pair for a session.
   * All sessions share the same EmailClient.
   */
  function createMcpSession(onInit: (sessionId: string) => void): McpSession {
    const server = new Server(
      { name: 'imap-mcp-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    registerTools(server, emailClient);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // Called by the SDK once initialize succeeds; this is where the session is stored.
      // (Reading the mcp-session-id response header afterwards doesn't work on SDK 1.2x+.)
      onsessioninitialized: onInit,
    });

    return { transport, server, createdAt: Date.now(), lastUsed: Date.now() };
  }

  // --- HTTP server ---
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // CORS headers for Cowork / tunnel
    if (CORS_ORIGIN) {
      res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, mcp-session-id, mcp-protocol-version');
      res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);

    // Token check - Claude's custom connector UI cannot send custom headers
    // today, so the shared secret travels as a query param (?token=...) in
    // the connector URL instead of an Authorization header. /health stays
    // open so uptime checks don't need the token.
    // /api/* routes use their own token (SEND_API_TOKEN, in the header); see handleApiSend
    if (url.pathname === '/api/reply-draft') {
      await handleApiReplyDraft(req, res, emailClient);
      return;
    }
    if (url.pathname === '/api/sent') {
      await handleApiSent(req, res, emailClient, url);
      return;
    }
    if (url.pathname === '/api/send' || url.pathname === '/api/draft') {
      await handleApiSend(req, res, emailClient, url.pathname === '/api/draft');
      return;
    }

    if (url.pathname !== '/health') {
      if (MCP_TOKEN) {
        if (!tokenMatches(url.searchParams.get('token'), MCP_TOKEN)) {
          log(`Rejected ${req.method} ${url.pathname} - missing or invalid token`);
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
      }
    }

    // Health check
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        activeSessions: sessions.size,
      }));
      return;
    }

    // MCP endpoint
    if (url.pathname === '/mcp') {
      const existingSessionId = req.headers['mcp-session-id'] as string | undefined;

      // Route to existing session
      if (existingSessionId && sessions.has(existingSessionId)) {
        const session = sessions.get(existingSessionId)!;
        session.lastUsed = Date.now();
        log(`${req.method} /mcp [session=${existingSessionId}]`);
        try {
          await session.transport.handleRequest(req, res);
        } catch (error) {
          logError(`${req.method} /mcp [session=${existingSessionId}] FAILED`, error);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Internal server error' }));
          }
        }
        return;
      }

      // New session (no session ID, or unknown session ID)
      if (!existingSessionId) {
        log(`${req.method} /mcp [new session]`);
        if (sessions.size >= MAX_SESSIONS) {
          log(`Refused new session: ${sessions.size} open (MCP_MAX_SESSIONS=${MAX_SESSIONS})`);
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many open sessions, try again later.' }, id: null }));
          return;
        }
        let stored = false;
        const session: McpSession = createMcpSession((newSessionId) => {
          stored = true;
          sessions.set(newSessionId, session);
          log(`New session created: ${newSessionId} (total: ${sessions.size})`);
        });

        // Connect server to transport - must happen before handleRequest
        await session.server.connect(session.transport);

        try {
          await session.transport.handleRequest(req, res);
        } catch (error) {
          logError(`${req.method} /mcp [new session] FAILED`, error);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Internal server error' }));
          }
        } finally {
          // A request that didn't open a session (not an initialize, or a failed one) leaves nothing behind.
          if (!stored) {
            try { await session.transport.close(); } catch { /* ignore */ }
            try { await session.server.close(); } catch { /* ignore */ }
          }
        }
        return;
      }

      // Session ID provided but not found (stale/expired)
      log(`${req.method} /mcp [session=${existingSessionId}] NOT FOUND - client should re-initialize`);
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Session not found. Send a new initialize request without a session ID.' },
        id: null,
      }));
      return;
    }

    // 404
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found. Use /mcp or /health' }));
  });

  httpServer.listen(PORT, '127.0.0.1', () => {
    log(`HTTP server listening on http://localhost:${PORT}/mcp`);
    log('Configure a cloudflared tunnel to expose this over HTTPS.');
  });

  // --- Graceful shutdown ---
  const shutdown = async (signal: string): Promise<void> => {
    log(`Received ${signal}, shutting down...`);
    httpServer.close();
    for (const [id, session] of sessions) {
      try { await session.server.close(); } catch { /* ignore */ }
    }
    sessions.clear();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  logError('Fatal error in main', error);
  process.exit(1);
});
