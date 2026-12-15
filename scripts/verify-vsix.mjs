#!/usr/bin/env node
/**
 * Packaging guard: verifies a built .vsix archive contains NO secret files
 * (.token, *.pem, *.key, .env) before publishing.
 *
 * Usage: node scripts/verify-vsix.mjs <path-to.vsix>
 */

import fs from 'fs';
import path from 'path';

const vsixPath = process.argv[2];
if (!vsixPath) {
  console.error('Usage: node scripts/verify-vsix.mjs <path-to.vsix>');
  process.exit(2);
}

const abs = path.resolve(vsixPath);
if (!fs.existsSync(abs)) {
  console.error(`File not found: ${abs}`);
  process.exit(2);
}

// Parse ZIP Central Directory directly (zero external dependencies)
const buf = fs.readFileSync(abs);
const EOCD_SIG = 0x06054b50;
let eocdOffset = -1;
for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
  if (buf.readUInt32LE(i) === EOCD_SIG) {
    eocdOffset = i;
    break;
  }
}
if (eocdOffset === -1) {
  console.error('Invalid ZIP / VSIX archive (EOCD not found)');
  process.exit(2);
}

const cdSize = buf.readUInt32LE(eocdOffset + 12);
const cdOffset = buf.readUInt32LE(eocdOffset + 16);
const entries = [];
let pos = cdOffset;
const CD_SIG = 0x02014b50;
while (pos < cdOffset + cdSize) {
  if (buf.readUInt32LE(pos) !== CD_SIG) break;
  const nameLen = buf.readUInt16LE(pos + 28);
  const extraLen = buf.readUInt16LE(pos + 30);
  const commentLen = buf.readUInt16LE(pos + 32);
  const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
  entries.push(name);
  pos += 46 + nameLen + extraLen + commentLen;
}

const FORBIDDEN = /(?:^|\/)(?:\.token|.*\.pem|.*\.key|\.env(?:\..*)?|\.mcpregistry_github_token)$/i;
const leaked = entries.filter((e) => FORBIDDEN.test(e));

if (leaked.length > 0) {
  console.error(`SECURITY FAIL: Forbidden secret files found inside ${path.basename(abs)}:`);
  for (const f of leaked) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`OK: ${path.basename(abs)} verified clean (${entries.length} entries, 0 secret files).`);
