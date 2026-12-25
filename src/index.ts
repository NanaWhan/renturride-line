import 'dotenv/config';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import { createShutdownHandler } from './shutdown.js';
import { accountBalance, inboundCallsSince } from './twilio/calls.js';

const cfg = loadConfig(process.env);
const app = await buildServer(cfg, { callsSince: inboundCallsSince(cfg), balance: accountBalance(cfg) });
await app.listen({ port: cfg.PORT, host: '0.0.0.0' });
console.log(`RentUrRide Line listening on ${cfg.PORT}, public host ${cfg.PUBLIC_HOST}`);

const shutdown = createShutdownHandler(
  app,
  (code) => process.exit(code),
  (entry) => console.log(JSON.stringify(entry)),
);
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
