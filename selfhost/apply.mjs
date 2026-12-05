#!/usr/bin/env node
// Adds self-hosting to a Morrow checkout. Safe to run twice.
//   node selfhost/apply.mjs /path/to/Morrow
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(process.argv[2] ?? '.');
const srcDir = ['src', '.'].map((d) => path.join(repo, d)).find((d) => fs.existsSync(path.join(d, 'app', 'platform', 'desktop.ts')));
if (!srcDir) {
  console.error(`Could not find app/platform/desktop.ts under ${repo} or ${repo}/src. Pass the folder that holds package.json.`);
  process.exit(1);
}

// which Morrow this is, so a build log says what was patched
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(srcDir === repo ? repo : path.dirname(srcDir), 'package.json'), 'utf8'));
  console.log(`patching Morrow ${pkg.version}`);
} catch {
  console.log('patching Morrow (version unknown)');
}

// copy the new file
fs.copyFileSync(path.join(here, 'overlay/src/app/platform/web.ts'), path.join(srcDir, 'app/platform/web.ts'));
console.log('added   app/platform/web.ts');

// small edits, written to survive both LF and CRLF files
function edit(file, steps) {
  const full = path.join(srcDir, file);
  let text = fs.readFileSync(full, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  for (const { done, find, replace, label } of steps) {
    if (text.includes(done)) {
      console.log(`skipped ${file}: ${label} (already done)`);
      continue;
    }
    if (!text.includes(find)) {
      console.error(`FAILED  ${file}: ${label}. The text to change was not found, this version of Morrow differs from the one this was written for.`);
      process.exitCode = 1;
      continue;
    }
    text = text.replace(find, replace.replace(/\n/g, eol));
    console.log(`edited  ${file}: ${label}`);
  }
  fs.writeFileSync(full, text);
}

edit('app/platform/desktop.ts', [
  {
    label: 'import the web bridge',
    done: "import { webBridge } from './web';",
    find: "import { tauriBridge } from './tauri';",
    replace: "import { tauriBridge } from './tauri';\nimport { webBridge } from './web';",
  },
  {
    label: 'use it when there is no native shell',
    done: 'tauriBridge() ?? webBridge()',
    find: 'window.morrow ?? tauriBridge()',
    replace: 'window.morrow ?? tauriBridge() ?? webBridge()',
  },
  {
    label: 'vault files load from the server',
    done: "if (desktop?.platform === 'web') return `/vault-file/${encodedPath}`;",
    find: "export function nativeFileUrl(kind: 'vault' | 'local', encodedPath: string): string {",
    replace:
      "export function nativeFileUrl(kind: 'vault' | 'local', encodedPath: string): string {\n  if (desktop?.platform === 'web') return `/vault-file/${encodedPath}`;",
  },
]);

edit('main.tsx', [
  {
    label: 'no window-chrome styles in the browser',
    done: "if (desktop && desktop.platform !== 'web') document.documentElement.dataset.desktop",
    find: 'if (desktop) document.documentElement.dataset.desktop = desktop.platform;',
    replace: "if (desktop && desktop.platform !== 'web') document.documentElement.dataset.desktop = desktop.platform;",
  },
]);

edit('app/App.tsx', [
  {
    label: 'warn before closing a tab with unsaved changes',
    done: "if ((desktop && desktop.platform !== 'web') || !session.queue.hasPending()) return;",
    find: 'if (desktop || !session.queue.hasPending()) return;',
    replace: "if ((desktop && desktop.platform !== 'web') || !session.queue.hasPending()) return;",
  },
]);

console.log(process.exitCode ? '\nSome edits failed, see above.' : '\nDone. Now build the app and the container, see selfhost/README.md.');
