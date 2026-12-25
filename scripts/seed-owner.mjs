import { randomBytes, scrypt as scryptCb } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const [email, password, shopSlug = 'pilot'] = process.argv.slice(2);

if (!email || !password || password.length < 10) {
  console.error('Usage: node scripts/seed-owner.mjs <email> <password(>=10 chars)> [shopSlug]');
  process.exit(1);
}

const salt = randomBytes(16).toString('hex');
const derived = await scrypt(password, salt, 64);
const hash = `scrypt:${salt}:${derived.toString('hex')}`;
const safeEmail = email.replaceAll("'", "''");
const safeSlug = shopSlug.replaceAll("'", "''");

console.log(`-- Run in Supabase SQL Editor (NEVER commit the password or this output):
INSERT INTO admin_users (shop_id, email, password_hash, role, active)
SELECT id, '${safeEmail}', '${hash}', 'owner', true
FROM shops WHERE slug = '${safeSlug}'
ON CONFLICT (shop_id, email) DO UPDATE SET password_hash = EXCLUDED.password_hash, active = true;
`);
