import { startStdioServer } from './stdio.js';
import { PACKAGE_NAME, VERSION } from './version.js';

const HELP = `${PACKAGE_NAME} ${VERSION}
MCP server for the RDX Data Network (https://rdxdata.xyz). Runs on stdio; an MCP client starts it.

Environment variables (set one payment method):
  X402_PRIVATE_KEY        private key of a dedicated Base wallet holding USDC
  SKYFIRE_API_KEY         API key of a Skyfire Buyer agent
  RDX_API_KEY             prepaid RDX key (rdx_live_...)
  RDX_MAX_PAYMENT_USDC    highest price of a single call (default 0.25)
  RDX_TIMEOUT_MS          time limit without a payment (default 15000)
  RDX_PAID_TIMEOUT_MS     time limit once a payment is attached (default 55000)
  RDX_MAX_RESULT_CHARS    longest answer in one piece (default 50000)
  RDX_SKYFIRE_TOKEN_TYPE  kya, pay or kya-pay (default kya-pay)
  RDX_SYNC                0 turns the daily look-up of new endpoints off
  RDX_CACHE_DIR           folder of the catalog cache
`;

const argument = process.argv[2];
if (argument === '--version' || argument === '-v') {
  process.stdout.write(`${VERSION}\n`);
} else if (argument === '--help' || argument === '-h') {
  process.stdout.write(HELP);
} else {
  startStdioServer().catch((error: unknown) => {
    process.stderr.write(`[rdxdata-mcp] could not start: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
