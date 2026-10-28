import http from 'node:http';
import { createApp } from './app.mjs';

const PORT = Number(process.env.PORT || 4577);
const HOST = process.env.HOST || '127.0.0.1';

if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) &&
    !(process.env.AGENT_TRACKER_TOKEN && process.env.AGENT_TRACKER_PASSWORD)) {
  console.error('refusing to listen on a non-loopback HOST without AGENT_TRACKER_TOKEN and AGENT_TRACKER_PASSWORD');
  process.exit(1);
}

http.createServer(createApp()).listen(PORT, HOST, () => {
  const db = process.env.DATABASE_URL ? 'postgres (DATABASE_URL)' : 'local pglite (data/pglite)';
  console.log(`agent-tracker on http://${HOST}:${PORT}  db=${db}`);
});
