import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { RdxConfig } from './config.js';
import { createRdxServer } from './server.js';

export interface StdioServerOptions {
  /** Settings; read from the environment when left out. */
  config?: RdxConfig;
  /** Receives log lines. Must not write to stdout, which carries the MCP protocol. Default: stderr. */
  log?: (message: string) => void;
}

const toStderr = (message: string): void => {
  process.stderr.write(`[rdxdata-mcp] ${message}\n`);
};

/** Starts the MCP server on stdin/stdout, as Claude Desktop, Cursor, Windsurf and Cline expect it. */
export async function startStdioServer(options: StdioServerOptions = {}): Promise<{ close: () => Promise<void> }> {
  const { mcp } = await createRdxServer({ ...options, log: options.log ?? toStderr });
  await mcp.connect(new StdioServerTransport());
  return { close: () => mcp.close() };
}
