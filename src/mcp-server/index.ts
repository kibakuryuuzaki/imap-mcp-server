import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getEmailClient } from './email.js';
import { registerTools } from './tools.js';

function log(message: string): void {
  process.stderr.write(`[imap-mcp-server] ${message}\n`);
}

function logError(message: string, error?: unknown): void {
  const detail = error instanceof Error ? error.message : String(error ?? '');
  process.stderr.write(
    `[imap-mcp-server] ERROR: ${message}${detail ? ` -- ${detail}` : ''}\n`,
  );
}

async function main(): Promise<void> {
  log('Starting IMAP email MCP server');

  const server = new Server(
    { name: 'imap-mcp-server', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  log('Checking IMAP connection...');
  const client = getEmailClient();
  const check = await client.checkConnection();
  if (!check.ok) {
    logError('Failed to connect to IMAP server', check.error);
    process.exit(1);
  }
  log('IMAP connection OK - email client ready');

  registerTools(server, client);
  log('MCP tools registered: email_list_folders, email_search_messages, email_get_message, email_send_message, email_reply_message');

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log('MCP server connected via stdio transport');

  const shutdown = async (signal: string): Promise<void> => {
    log(`Received ${signal}, shutting down...`);
    try {
      await server.close();
      log('MCP server closed');
    } catch (error) {
      logError('Error closing MCP server', error);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  log('IMAP email MCP server is running. Waiting for tool calls...');
}

main().catch((error) => {
  logError('Fatal error in main', error);
  process.exit(1);
});
