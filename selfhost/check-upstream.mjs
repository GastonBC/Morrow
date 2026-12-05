#!/usr/bin/env node
// Tells you when Morrow changed the code this server copies or plugs into. The server is written from
// src-tauri/src/vault.rs and the interface in the files below, so when one of them changes, read what changed
// and update server/server.mjs or overlay/.../web.ts to match.
//
//   node selfhost/check-upstream.mjs            compare this checkout with what the server was written against
//   node selfhost/check-upstream.mjs --update   record this checkout as the new baseline, after you have adjusted the server
//
// It reads the committed files (git HEAD), so the edits apply.mjs makes on a copy never count as changes.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(process.argv.find((a, i) => i > 1 && !a.startsWith('--')) ?? path.join(here, '..'));
const baselineFile = path.join(here, 'UPSTREAM.json');

const WATCHED = {
  'src-tauri/src/vault.rs': 'the rules server.mjs copies: scan, write, rename, remove, rmdir, delete, what the watcher reports',
  'src/storage/vaultBridge.ts': 'the interface between the app and the disk (VaultScan, VaultOp, VaultChange)',
  'src/core/vault/plan.ts': 'the operations the app sends',
  'src/app/platform/desktop.ts': 'DesktopBridge and DesktopVaultApi, what web.ts has to provide',
  'src/app/platform/files.ts': 'how the app reads and writes pictures and files',
};

function committed(file) {
  try {
    return execFileSync('git', ['-C', repo, 'show', `HEAD:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    const full = path.join(repo, file);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
  }
}
const digest = (text) => crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
const git = (...args) => {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};
const version = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
})();

const now = { morrow: version, commit: git('rev-parse', 'HEAD'), files: {} };
for (const file of Object.keys(WATCHED)) {
  const text = committed(file);
  now.files[file] = text === null ? null : digest(text);
}

const missing = Object.entries(now.files).filter(([, hash]) => hash === null).map(([file]) => file);
if (missing.length > 0) {
  console.error(`Not found in ${repo}: ${missing.join(', ')}\nPass the Morrow checkout's folder (the one with package.json) as the first argument, or Morrow moved or renamed these files.`);
  process.exit(2);
}

if (process.argv.includes('--update')) {
  fs.writeFileSync(baselineFile, JSON.stringify(now, null, 2) + '\n');
  console.log(`Baseline saved for Morrow ${now.morrow} (${now.commit.slice(0, 7) || 'no git'}).`);
  process.exit(0);
}

if (!fs.existsSync(baselineFile)) {
  console.error('No UPSTREAM.json yet. Run with --update once the server matches this checkout.');
  process.exit(2);
}
const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
console.log(`Server written against Morrow ${baseline.morrow} (${String(baseline.commit).slice(0, 7)}), this checkout is ${now.morrow} (${now.commit.slice(0, 7) || 'no git'})`);
let changed = 0;
for (const [file, why] of Object.entries(WATCHED)) {
  const was = baseline.files[file];
  const is = now.files[file];
  if (was === is) {
    console.log(`  same     ${file}`);
    continue;
  }
  changed++;
  console.log(`  CHANGED  ${file}\n           ${why}`);
  if (baseline.commit) console.log(`           see:  git diff ${String(baseline.commit).slice(0, 7)}..HEAD -- ${file}`);
}
if (changed === 0) {
  console.log('\nNothing the server depends on changed. Safe to build.');
} else {
  console.log(`\n${changed} file(s) changed. Read the diffs above, update selfhost/server/server.mjs or overlay/src/app/platform/web.ts if the behaviour moved,`);
  console.log('run the smoke test against a build, then record the new baseline with: node selfhost/check-upstream.mjs --update');
}
process.exit(changed === 0 ? 0 : 1);
