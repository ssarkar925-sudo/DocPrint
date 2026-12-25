import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const FORBIDDEN_PATTERNS = [
  '@docprint/shared-admin',
  '/v1/admin',
  '/v1/internal',
  'export_grants',
  'ai_audit_logs',
  'PAUSE ALL AI',
];

const TARGET_DIRS = [
  'apps/customer-web/src',
  'apps/customer-web/dist',
];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx|js|mjs|css|html)$/.test(entry)) out.push(full);
  }
  return out;
}

const hits = [];
for (const dir of TARGET_DIRS) {
  let files = [];
  try {
    files = walk(dir);
  } catch {
    console.error(`[leak-gate] ERROR: required directory missing: ${dir}`);
    process.exit(1);
  }
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const pat of FORBIDDEN_PATTERNS) {
      if (content.includes(pat)) {
        hits.push(`${file} contains forbidden token "${pat}"`);
      }
    }
  }
}

if (hits.length > 0) {
  console.error('[leak-gate] FAILED — admin/internal identifiers leaked into customer-web:');
  for (const h of hits) console.error('  -', h);
  process.exit(1);
}

console.log('[leak-gate] PASS — zero admin/internal leaks in customer-web src & dist.');
