import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const devPassword = process.env.DEV_OWNER_PASSWORD ?? randomBytes(12).toString('base64url');
const devEmail = process.env.DEV_OWNER_EMAIL ?? 'owner@pilot.local';

console.log('\n[docprint-v2 local dev]');
console.log('  Customer Portal: http://localhost:5173');
console.log('  Admin Portal:    http://localhost:5174');
console.log('  API (memory):    http://localhost:4000');
console.log(`  Admin login:     shop=pilot  email=${devEmail}  password=${devPassword}\n`);

const env = {
  ...process.env,
  ALLOW_MEMORY_DEV: 'true',
  NODE_ENV: 'development',
  COOKIE_SECURE: 'false',
  DEV_OWNER_EMAIL: devEmail,
  DEV_OWNER_PASSWORD: devPassword,
  INTERNAL_HMAC_SECRET: process.env.INTERNAL_HMAC_SECRET ?? randomBytes(32).toString('hex'),
};

const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const procs = [
  spawn(process.execPath, [join(root, 'apps', 'api', 'dist', 'server.js')], { stdio: 'inherit', env }),
  spawn(process.execPath, [viteBin, '--port', '5173'], { cwd: join(root, 'apps', 'customer-web'), stdio: 'inherit', env }),
  spawn(process.execPath, [viteBin, '--port', '5174'], { cwd: join(root, 'apps', 'admin-web'), stdio: 'inherit', env }),
];

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  for (const p of procs) {
    if (!p.pid) continue;
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(p.pid), '/t', '/f'], { stdio: 'ignore' });
    } else {
      p.kill('SIGTERM');
    }
  }
  setTimeout(() => process.exit(0), 200);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
