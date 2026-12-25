import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const devPassword = process.env.DEV_OWNER_PASSWORD ?? randomBytes(12).toString('base64url');
const devEmail = process.env.DEV_OWNER_EMAIL ?? 'owner@pilot.local';

console.log('\n[docprint-v2 local dev]');
console.log(`  Customer Portal: http://localhost:5173`);
console.log(`  Admin Portal:    http://localhost:5174`);
console.log(`  API (memory):    http://localhost:4000`);
console.log(`  Admin login:     shop=pilot  email=${devEmail}  password=${devPassword}\n`);

const env = {
  ...process.env,
  ALLOW_MEMORY_DEV: 'true',
  NODE_ENV: 'development',
  DEV_OWNER_EMAIL: devEmail,
  DEV_OWNER_PASSWORD: devPassword,
  INTERNAL_HMAC_SECRET: process.env.INTERNAL_HMAC_SECRET ?? randomBytes(32).toString('hex'),
};

const procs = [
  spawn('npm', ['-w', '@docprint/api', 'run', 'start'], { stdio: 'inherit', shell: true, env }),
  spawn('npm', ['-w', '@docprint/customer-web', 'run', 'dev'], { stdio: 'inherit', shell: true, env }),
  spawn('npm', ['-w', '@docprint/admin-web', 'run', 'dev'], { stdio: 'inherit', shell: true, env }),
];

process.on('SIGINT', () => {
  for (const p of procs) p.kill();
  process.exit(0);
});
