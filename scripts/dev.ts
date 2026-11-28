/**
 * `npm run dev`: API/admin server (tsx watch) + Vite UI dev server that proxies /api to it.
 * PORT (if set, e.g. by a preview tool) is the UI port; API_PORT is the API's (default 3000).
 */
import { spawn } from 'node:child_process';

const uiPort = process.env.PORT ?? '5173';
const apiPort = process.env.API_PORT ?? '3000';
const apiOrigin = `http://127.0.0.1:${apiPort}`;

const procs = [
  spawn('npx', ['tsx', 'watch', 'src/server/main.ts'], {
    stdio: 'inherit',
    env: { ...process.env, PORT: apiPort },
  }),
  spawn('npx', ['vite', '--port', uiPort, '--strictPort'], {
    stdio: 'inherit',
    env: { ...process.env, API_ORIGIN: apiOrigin },
  }),
];
console.log(`UI: http://localhost:${uiPort}  ·  API/admin: ${apiOrigin}`);
const stop = () => {
  for (const p of procs) p.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const p of procs) p.on('exit', (code) => code && code !== 0 && stop());
