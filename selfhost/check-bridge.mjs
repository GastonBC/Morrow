#!/usr/bin/env node
// Compares what the desktop app's interface offers (DesktopBridge, DesktopVaultApi in desktop.ts) with what
// overlay/src/app/platform/web.ts provides. A missing required member means the web build would break, a
// missing optional one only hides a feature in the browser.
//   node selfhost/check-bridge.mjs [path to the Morrow checkout]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(process.argv[2] ?? path.join(here, '..'));
const DESKTOP = 'src/app/platform/desktop.ts';

function committed(file) {
  try {
    return execFileSync('git', ['-C', repo, 'show', `HEAD:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return fs.readFileSync(path.join(repo, file), 'utf8');
  }
}
const desktopText = committed(DESKTOP).replace(/\r\n/g, '\n');
const webText = fs.readFileSync(path.join(here, 'overlay/src/app/platform/web.ts'), 'utf8').replace(/\r\n/g, '\n');

// the members at the top level of an interface, with whether each is optional
function members(source, name) {
  const start = source.indexOf(`interface ${name} {`);
  if (start < 0) throw new Error(`interface ${name} not found in ${DESKTOP}, Morrow changed how the bridge is declared`);
  const lines = source.slice(start).split('\n').slice(1);
  const out = new Map();
  let depth = 0;
  for (const line of lines) {
    if (depth === 0) {
      const match = /^\s{2}(\w+)(\?)?\s*[:(<]/.exec(line);
      if (match) out.set(match[1], Boolean(match[2]));
    }
    const text = line.replace(/\/\/.*$/, '').replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '');
    for (const ch of text) {
      if ('{[('.includes(ch)) depth++;
      else if ('}])'.includes(ch)) depth--;
    }
    if (depth < 0) break; // the closing brace of the interface
  }
  return out;
}

// the keys web.ts declares: the object webBridge returns, and the one vaultApi returns
function provided(source, startMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) return new Set();
  const open = source.indexOf('{', start);
  const keys = new Set();
  let depth = 0;
  for (const line of source.slice(open).split('\n')) {
    const match = /^\s{4}(\w+)\s*[:(,]|^\s{4}(\w+)\s*$/.exec(line);
    if (depth === 1 && match) keys.add(match[1] ?? match[2]);
    const text = line.replace(/\/\/.*$/, '').replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '');
    for (const ch of text) {
      if ('{[('.includes(ch)) depth++;
      else if ('}])'.includes(ch)) depth--;
    }
    if (depth === 0 && line.includes('}')) break;
  }
  return keys;
}

const bridgeNeeds = members(desktopText, 'DesktopBridge');
const vaultNeeds = members(desktopText, 'DesktopVaultApi');
const bridgeHas = provided(webText, 'return {\n    platform');
const vaultHas = provided(webText, 'return {\n    // a server keeps exactly one vault');
if (vaultHas.size === 0 || bridgeHas.size === 0) {
  console.error('Could not read the members out of web.ts, this script needs updating.');
  process.exit(2);
}
// the bridge lists the vault object under its own key
bridgeHas.add('vault');

let broken = 0;
for (const [label, needs, has] of [
  ['DesktopBridge', bridgeNeeds, bridgeHas],
  ['DesktopVaultApi', vaultNeeds, vaultHas],
]) {
  const required = [...needs].filter(([, optional]) => !optional).map(([name]) => name);
  const optional = [...needs].filter(([, optional]) => optional).map(([name]) => name);
  const missingRequired = required.filter((name) => !has.has(name));
  const missingOptional = optional.filter((name) => !has.has(name));
  const extra = [...has].filter((name) => !needs.has(name));
  console.log(`${label}: ${required.length} required, ${optional.length} optional`);
  if (missingRequired.length) {
    broken += missingRequired.length;
    console.log(`  MISSING (required, the web build will not compile): ${missingRequired.join(', ')}`);
  }
  if (extra.length) console.log(`  in web.ts but not in the interface any more: ${extra.join(', ')}`);
  if (missingOptional.length) console.log(`  not provided in the browser (features hidden): ${missingOptional.join(', ')}`);
  if (!missingRequired.length) console.log('  every required member is provided');
}
console.log(broken ? `\n${broken} required member(s) missing, add them to web.ts.` : '\nweb.ts covers the interface.');
process.exit(broken ? 1 : 0);
