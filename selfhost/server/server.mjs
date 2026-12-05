// Morrow self-host server. Zero dependencies, Node 20+.
//
// It does what the desktop shell's native side did for the interface: reads and writes the vault folder,
// watches it for outside edits, and serves the built web app. The interface talks to it through
// src/app/platform/web.ts.
//
//   VAULT_DIR        where your notes live (plain markdown files)        default ./data/vault
//   DATA_DIR         backups and removed files, kept outside the vault   default ./data
//   STATIC_DIR       the built web app (vite's dist folder)              default ./dist
//   PORT / HOST      where to listen                                     default 3000 / 0.0.0.0
//   MORROW_PASSWORD  turns on HTTP basic auth (strongly recommended)
//   MORROW_USER      the basic auth user name                            default morrow
//   VAULT_NAME       the name the sidebar shows for the vault            default the folder's name
//   MORROW_REMOVED_KEEP_DAYS  how long removed attachments wait in DATA_DIR/removed, 0 keeps them  default 30
//   MORROW_CSP=off   skips the content security policy, only if something legitimate is blocked
//   MORROW_ALLOW_PRIVATE_FETCH=1  lets link previews reach private network addresses
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { pipeline } from 'node:stream/promises';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = path.resolve(process.env.VAULT_DIR || './data/vault');
const DATA = path.resolve(process.env.DATA_DIR || './data');
const STATIC = path.resolve(process.env.STATIC_DIR || './dist');
const USER = process.env.MORROW_USER || 'morrow';
const PASSWORD = process.env.MORROW_PASSWORD || '';
const ALLOW_PRIVATE = process.env.MORROW_ALLOW_PRIVATE_FETCH === '1';
// the image build writes the Morrow version it was built from next to the server
function readVersion() {
  if (process.env.MORROW_VERSION) return process.env.MORROW_VERSION;
  try {
    return fs.readFileSync(path.join(import.meta.dirname, '..', 'version'), 'utf8').trim() || 'self-hosted';
  } catch {
    return 'self-hosted';
  }
}
const VERSION = readVersion();
const REMOVED_KEEP_DAYS = Number(process.env.MORROW_REMOVED_KEEP_DAYS ?? 30);

const TRASH_DIR = '.trash';
const MORROW_DIR = '.morrow';
const JSON_LIMIT = 64 * 1024 * 1024;
const MAX_TEXT_BYTES = 32 * 1024 * 1024;
const FILE_LIMIT = 512 * 1024 * 1024;

fs.mkdirSync(ROOT, { recursive: true });
fs.mkdirSync(path.join(DATA, 'backups'), { recursive: true });
const REAL_ROOT = fs.realpathSync(ROOT);

// ---------------------------------------------------------------- paths

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isPageFile = (rel) => /\.(md|canvas)$/i.test(rel);
// hidden folders belong to other tools, except the trash, the same rule the interface applies
const isHidden = (rel) =>
  rel.split('/').some((part, index) => part.startsWith('.') && !(index === 0 && part === TRASH_DIR));

// a vault path from the page, always relative with forward slashes, never leaving the vault
function clean(rel) {
  if (typeof rel !== 'string' || rel === '' || rel.length > 4096 || rel.includes('\0') || rel.includes('\\') || rel.startsWith('/'))
    throw new HttpError(400, 'Invalid path.');
  const parts = rel.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.includes('..')) throw new HttpError(400, 'Invalid path.');
  return parts.join('/');
}

async function resolveInside(rel) {
  const cleaned = clean(rel);
  const abs = path.join(ROOT, ...cleaned.split('/').filter(Boolean));
  // follow symlinks of the nearest folder that exists, so a link cannot lead out of the vault
  let probe = abs;
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      if (real !== REAL_ROOT && !real.startsWith(REAL_ROOT + path.sep)) throw new HttpError(403, 'Outside the vault');
      break;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return { rel: cleaned, abs };
}

const exists = (abs) =>
  fsp.access(abs).then(
    () => true,
    () => false,
  );

async function readTextOrNull(abs) {
  try {
    return await fsp.readFile(abs, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function atomicWrite(abs, data) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const temp = path.join(path.dirname(abs), `.${path.basename(abs)}.tmp-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fsp.writeFile(temp, data);
    await fsp.rename(temp, abs);
  } catch (error) {
    await fsp.rm(temp, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------- scan

async function readJsonOrNull(rel) {
  const text = await readTextOrNull(path.join(ROOT, rel));
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function scan() {
  const files = [];
  const folders = [];
  const others = [];
  async function walk(dirRel) {
    const dirAbs = path.join(ROOT, dirRel);
    let entries;
    try {
      entries = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith('.') && !(dirRel === '' && name === TRASH_DIR)) continue;
      const rel = dirRel ? `${dirRel}/${name}` : name;
      const abs = path.join(dirAbs, name);
      if (entry.isSymbolicLink()) continue; // the desktop app skips links too
      let stat;
      try {
        stat = await fsp.stat(abs);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        const inside = await fsp.readdir(abs).catch(() => []);
        folders.push({ path: rel, mtime: Math.round(stat.mtimeMs), empty: inside.length === 0 });
        await walk(rel);
      } else if (stat.isFile()) {
        if (isPageFile(rel) && stat.size <= MAX_TEXT_BYTES) {
          const text = await readTextOrNull(abs);
          if (text !== null)
            files.push({ path: rel, text, mtime: Math.round(stat.mtimeMs), birthtime: Math.round(stat.birthtimeMs || stat.ctimeMs) });
        } else others.push(rel);
      }
    }
  }
  await walk('');
  return {
    files,
    folders,
    others,
    registry: await readJsonOrNull(`${MORROW_DIR}/workspace.json`),
    recent: await readJsonOrNull(`${MORROW_DIR}/recent.json`),
  };
}

// ---------------------------------------------------------------- apply

const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

async function runOp(op) {
  switch (op.op) {
    case 'write': {
      const { abs } = await resolveInside(op.path);
      if (op.expect !== undefined) {
        const current = await readTextOrNull(abs);
        if (current !== op.expect) return fail('conflict', 'The file changed on disk.', { current });
      }
      await atomicWrite(abs, op.text);
      return { ok: true };
    }
    case 'rename': {
      const from = await resolveInside(op.from);
      const to = await resolveInside(op.to);
      if (!(await exists(from.abs))) return op.optional ? { ok: true } : fail('error', `${op.from} is gone.`);
      if (from.rel === to.rel) return { ok: true };
      // the interface tracks names case-insensitively, a rename that only changes case is allowed
      if (from.rel.toLowerCase() !== to.rel.toLowerCase() && (await exists(to.abs)))
        return fail('exists', `${op.to} already exists.`);
      await fsp.mkdir(path.dirname(to.abs), { recursive: true });
      await fsp.rename(from.abs, to.abs);
      return { ok: true };
    }
    case 'remove': {
      // the desktop app sends these to the system trash, here they wait in DATA_DIR/removed
      const { rel, abs } = await resolveInside(op.path);
      if (!(await exists(abs))) return { ok: true };
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(DATA, 'removed', stamp, ...rel.split('/'));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      try {
        await fsp.rename(abs, target);
      } catch (error) {
        if (error.code !== 'EXDEV') throw error;
        await fsp.cp(abs, target, { recursive: true });
        await fsp.rm(abs, { recursive: true, force: true });
      }
      return { ok: true };
    }
    case 'rmdir': {
      const { abs } = await resolveInside(op.path);
      try {
        await fsp.rmdir(abs); // fails on a folder that still has something in it
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code)) throw error;
      }
      return { ok: true };
    }
    case 'delete': {
      // only morrow's own bookkeeping is ever deleted outright, pages always go to the trash
      if (typeof op.path !== 'string' || !op.path.startsWith(`${MORROW_DIR}/`)) return fail('error', 'Only Morrow files can be deleted.');
      const { abs } = await resolveInside(op.path);
      await fsp.rm(abs, { force: true });
      return { ok: true };
    }
    default:
      return fail('error', `Unknown operation ${String(op.op)}`);
  }
}

async function apply(ops) {
  if (!Array.isArray(ops)) throw new HttpError(400, 'ops must be a list');
  const results = [];
  for (const op of ops) {
    let result;
    try {
      result = await runOp(op);
    } catch (error) {
      result = fail('error', error instanceof Error ? error.message : String(error));
    }
    results.push(result);
    if (!result.ok) break; // stops at the first failure, one entry per attempt
  }
  return results;
}

// ---------------------------------------------------------------- removed files

// removed attachments wait in DATA_DIR/removed/<time>/, this deletes the ones older than the keep time
async function purgeRemoved() {
  if (!(REMOVED_KEEP_DAYS > 0)) return;
  const dir = path.join(DATA, 'removed');
  const cutoff = Date.now() - REMOVED_KEEP_DAYS * 86_400_000;
  for (const name of await fsp.readdir(dir).catch(() => [])) {
    const full = path.join(dir, name);
    const stat = await fsp.stat(full).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fsp.rm(full, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- listing

async function listFiles(dirRel) {
  const { rel, abs } = await resolveInside(dirRel);
  const out = [];
  async function walk(dirAbs, dirRelative) {
    let entries;
    try {
      entries = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.includes('.tmp-') && entry.name.startsWith('.')) continue;
      const childAbs = path.join(dirAbs, entry.name);
      const childRel = dirRelative ? `${dirRelative}/${entry.name}` : entry.name;
      const stat = await fsp.stat(childAbs).catch(() => null);
      if (!stat) continue;
      if (stat.isDirectory()) await walk(childAbs, childRel);
      else if (stat.isFile()) out.push({ path: childRel, size: stat.size, mtime: Math.round(stat.mtimeMs) });
    }
  }
  await walk(abs, rel);
  return out;
}

// ---------------------------------------------------------------- watching

const clients = new Set();
const pending = new Set();
let timer = null;

function broadcast(changes) {
  if (changes.length === 0) return;
  const payload = `data: ${JSON.stringify(changes)}\n\n`;
  for (const res of clients) res.write(payload);
}

// what the desktop shell reports for a path that changed. a path that is gone can't be told from a file or a
// folder, so anything that isn't a page is reported as both and the interface sorts it out
async function describe(rel, changes, depth = 0) {
  const abs = path.join(ROOT, rel);
  let stat;
  try {
    stat = await fsp.lstat(abs);
  } catch {
    const page = isPageFile(rel);
    changes.push({ path: rel, text: null, mtime: Date.now(), birthtime: 0, dir: !page, other: !page });
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    // a folder moved in from elsewhere arrives as one event, its contents are reported one by one
    if (depth > 16) return;
    for (const name of await fsp.readdir(abs).catch(() => [])) {
      const child = `${rel}/${name}`;
      if (!isHidden(child)) await describe(child, changes, depth + 1);
    }
    return;
  }
  if (!stat.isFile()) return;
  const times = { mtime: Math.round(stat.mtimeMs), birthtime: Math.round(stat.birthtimeMs || stat.ctimeMs) };
  if (!isPageFile(rel)) changes.push({ path: rel, text: '', other: true, ...times });
  else if (stat.size <= MAX_TEXT_BYTES) {
    const text = await readTextOrNull(abs);
    if (text !== null) changes.push({ path: rel, text, ...times });
  }
}

function startWatching() {
  const queue = (filename) => {
    if (!filename) return;
    pending.add(String(filename).split(path.sep).join('/'));
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const batch = [...pending];
      pending.clear();
      const changes = [];
      for (const rel of batch) {
        if (isHidden(rel)) continue;
        try {
          await describe(rel, changes);
        } catch {
          // a file that vanished mid read is reported by the next event
        }
      }
      broadcast(changes);
    }, 150);
  };
  try {
    const watcher = fs.watch(ROOT, { recursive: true }, (_event, filename) => queue(filename));
    watcher.on('error', (error) => console.error('Watching the vault failed:', error.message));
  } catch (error) {
    console.error('Could not watch the vault, edits made outside Morrow show up after a reload:', error.message);
  }
}

// ---------------------------------------------------------------- http helpers

const MIME = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
};
const mimeOf = (name) => MIME[name.split('.').pop().toLowerCase()] ?? 'application/octet-stream';

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}
const sendJson = (res, status, value) =>
  send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const type = String(req.headers['content-type'] ?? '');
  if (!type.startsWith('application/json')) throw new HttpError(415, 'Expected JSON');
  const raw = await readBody(req, JSON_LIMIT);
  try {
    return raw.length ? JSON.parse(raw.toString('utf8')) : {};
  } catch {
    throw new HttpError(400, 'Bad JSON');
  }
}

function authorized(req) {
  if (!PASSWORD) return true;
  const header = String(req.headers.authorization ?? '');
  if (!header.startsWith('Basic ')) return false;
  const given = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const wanted = `${USER}:${PASSWORD}`;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(wanted).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- serving files

async function serveFile(req, res, abs, { sandbox = false } = {}) {
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    return send(res, 404, 'Not found');
  }
  if (!stat.isFile()) return send(res, 404, 'Not found');
  const type = mimeOf(abs);
  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Last-Modified': stat.mtime.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
  };
  // a vault file opened on its own must never run scripts in the app's origin (an svg or html file could)
  if (sandbox && type !== 'application/pdf') headers['Content-Security-Policy'] = 'sandbox';
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (range && stat.size > 0) {
    if (range[1] !== '') {
      start = Number(range[1]);
      if (range[2] !== '') end = Math.min(Number(range[2]), end);
    } else if (range[2] !== '') start = Math.max(0, stat.size - Number(range[2]));
    if (start > end || start >= stat.size) {
      return send(res, 416, '', { 'Content-Range': `bytes */${stat.size}` });
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers['Content-Length'] = stat.size === 0 ? 0 : end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || stat.size === 0) return res.end();
  await pipeline(fs.createReadStream(abs, { start, end }), res).catch(() => undefined);
}

let indexHtml = null;
// tells the app it runs against this server, so a plain static copy or the test runner never does
const FLAG = '<script>window.__MORROW_SERVER__=true</script>';
const FLAG_HASH = crypto.createHash('sha256').update('window.__MORROW_SERVER__=true').digest('base64');
// the policy the desktop app's tauri.conf.json sets, with vault files coming from this origin instead of morrow-file:
const CSP = [
  "default-src 'self'",
  `script-src 'self' blob: 'wasm-unsafe-eval' 'sha256-${FLAG_HASH}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "frame-src 'self' blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

async function serveIndex(res) {
  if (indexHtml === null) {
    const raw = await fsp.readFile(path.join(STATIC, 'index.html'), 'utf8');
    indexHtml = raw.includes('</head>') ? raw.replace('</head>', `${FLAG}</head>`) : FLAG + raw;
  }
  const headers = { 'Content-Type': MIME.html, 'Cache-Control': 'no-cache' };
  if (process.env.MORROW_CSP !== 'off') headers['Content-Security-Policy'] = CSP;
  send(res, 200, indexHtml, headers);
}

async function serveStatic(req, res, pathname) {
  // routes are hashes and the build uses relative addresses, so only the root is the page itself
  if (pathname === '/' || pathname === '/index.html') return serveIndex(res);
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return send(res, 400, 'Bad request');
  }
  const abs = path.join(STATIC, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!abs.startsWith(STATIC + path.sep)) return send(res, 403, 'Forbidden');
  const hashed = /\/assets\//.test(abs.split(path.sep).join('/'));
  res.setHeader('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
  return serveFile(req, res, abs);
}

// ---------------------------------------------------------------- outgoing fetches for previews

function privateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return privateAddress(lower.slice(7));
  return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
}

async function guardedFetch(raw, limit) {
  let url = new URL(raw.replace(/^webcal:/i, 'https:'));
  for (let hop = 0; hop < 4; hop++) {
    if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'Only http and https addresses');
    if (!ALLOW_PRIVATE) {
      const addresses = net.isIP(url.hostname) ? [{ address: url.hostname }] : await dns.lookup(url.hostname, { all: true });
      if (addresses.some((entry) => privateAddress(entry.address))) throw new HttpError(403, 'That address is on a private network');
    }
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Morrow)', Accept: '*/*' },
    });
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      url = new URL(response.headers.get('location'), url);
      continue;
    }
    if (!response.ok) throw new HttpError(502, `The site answered ${response.status}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= limit) break;
    }
    return { body: Buffer.concat(chunks).subarray(0, limit), type: response.headers.get('content-type') ?? 'application/octet-stream' };
  }
  throw new HttpError(502, 'Too many redirects');
}

// ---------------------------------------------------------------- routes

async function handleApi(req, res, url) {
  const route = url.pathname;
  const param = (name) => url.searchParams.get(name) ?? '';

  // every call that changes anything needs this header, which a page on another site cannot send
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-morrow'] !== '1') throw new HttpError(403, 'Missing header');

  if (route === '/api/info' && req.method === 'GET') {
    return sendJson(res, 200, { root: ROOT, name: process.env.VAULT_NAME || path.basename(ROOT), version: VERSION });
  }
  if (route === '/api/vault/events' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': open\n\n');
    clients.add(res);
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(beat);
      clients.delete(res);
    });
    return;
  }
  if (route === '/api/vault/scan' && req.method === 'POST') return sendJson(res, 200, await scan());
  if (route === '/api/vault/apply' && req.method === 'POST') {
    const body = await readJson(req);
    return sendJson(res, 200, await apply(body.ops));
  }
  if (route === '/api/vault/text' && req.method === 'GET') {
    const { abs } = await resolveInside(param('path'));
    const text = await readTextOrNull(abs);
    return text === null ? send(res, 404, 'Not found') : send(res, 200, text, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  }
  if (route === '/api/vault/bytes' && req.method === 'GET') {
    const { abs } = await resolveInside(param('path'));
    return serveFile(req, res, abs, { sandbox: true });
  }
  if (route === '/api/vault/exists' && req.method === 'GET') {
    const { abs } = await resolveInside(param('path'));
    return sendJson(res, 200, { exists: await exists(abs) });
  }
  if (route === '/api/vault/list' && req.method === 'GET') return sendJson(res, 200, await listFiles(param('path')));
  if (route === '/api/vault/file' && req.method === 'PUT') {
    const { abs } = await resolveInside(param('path'));
    const mode = param('mode');
    const present = await exists(abs);
    if (mode === 'create' && present) throw new HttpError(409, 'That file already exists');
    if (mode === 'replace' && !present) throw new HttpError(404, 'That file is gone');
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const temp = path.join(path.dirname(abs), `.${path.basename(abs)}.tmp-${crypto.randomBytes(4).toString('hex')}`);
    let size = 0;
    try {
      const guard = async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > FILE_LIMIT) throw new HttpError(413, 'Too large');
          yield chunk;
        }
      };
      await pipeline(req, guard, fs.createWriteStream(temp, { flags: 'wx' }));
      await fsp.rename(temp, abs);
    } catch (error) {
      await fsp.rm(temp, { force: true });
      throw error;
    }
    return sendJson(res, 200, { ok: true });
  }
  if (route === '/api/backup' && req.method === 'POST') {
    const text = (await readBody(req, JSON_LIMIT)).toString('utf8');
    const dir = path.join(DATA, 'backups');
    const file = path.join(dir, `morrow-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    await fsp.writeFile(file, text);
    const old = (await fsp.readdir(dir)).filter((name) => name.startsWith('morrow-')).sort().slice(0, -14);
    await Promise.all(old.map((name) => fsp.rm(path.join(dir, name), { force: true })));
    return sendJson(res, 200, { ok: true, path: file });
  }
  if (route === '/api/fetch' && req.method === 'GET') {
    const kind = param('kind');
    const target = param('url');
    if (kind === 'head') {
      const { body } = await guardedFetch(target, 128 * 1024);
      return send(res, 200, body, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (kind === 'calendar') {
      const { body } = await guardedFetch(target, 8 * 1024 * 1024);
      return send(res, 200, body, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (kind === 'image') {
      const { body, type } = await guardedFetch(target, 20 * 1024 * 1024);
      if (!type.startsWith('image/')) throw new HttpError(415, 'Not a picture');
      return send(res, 200, body, { 'Content-Type': type, 'Content-Security-Policy': 'sandbox' });
    }
  }
  throw new HttpError(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/healthz') return send(res, 200, 'ok');
    if (!authorized(req)) return send(res, 401, 'Sign in to Morrow', { 'WWW-Authenticate': 'Basic realm="Morrow", charset="UTF-8"' });
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/vault-file/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const { abs } = await resolveInside(decodeURIComponent(url.pathname.slice('/vault-file/'.length)));
      return await serveFile(req, res, abs, { sandbox: true });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    return await serveStatic(req, res, url.pathname);
  } catch (error) {
    if (res.headersSent) return res.end();
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    sendJson(res, status, { error: error instanceof HttpError ? error.message : 'Something went wrong' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Morrow listening on http://${HOST}:${PORT}`);
  console.log(`  vault:  ${ROOT}`);
  console.log(`  static: ${STATIC}`);
  console.log(`  morrow: ${VERSION}`);
  if (!PASSWORD) console.warn('  WARNING: MORROW_PASSWORD is not set, anyone who can reach this port can read and change your notes.');
});
startWatching();
void purgeRemoved();
setInterval(() => void purgeRemoved(), 24 * 3_600_000).unref();
