// the self-hosted bridge. the interface talks to window.morrow the way it does in the desktop app, this
// turns each call into a request to morrow's own server (server/server.mjs), which keeps the vault folder.
// it only switches on when the server served the page, so a plain static build behaves as it always did
import type { DesktopBridge, DesktopVaultApi } from './desktop';

declare global {
  interface Window {
    __MORROW_SERVER__?: boolean;
  }
}

interface ServerInfo {
  root: string;
  name: string;
  version: string;
}

// calls that change anything carry this header, which the server insists on, so another site can't send them
const GUARD = { 'X-Morrow': '1' };

async function failure(response: Response): Promise<Error> {
  let message = response.statusText || `Request failed (${response.status})`;
  try {
    const body = (await response.json()) as { error?: string };
    if (body.error) message = body.error;
  } catch {
    // keeps the status text
  }
  return new Error(message);
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...init, headers: { ...GUARD, ...init.headers } });
  if (!response.ok) throw await failure(response);
  return (await response.json()) as T;
}

const post = <T>(url: string, body: unknown): Promise<T> =>
  call<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const query = (path: string) => `path=${encodeURIComponent(path)}`;
const fileAddress = (path: string) => `/vault-file/${path.split('/').map(encodeURIComponent).join('/')}`;

let info: Promise<ServerInfo> | null = null;
const serverInfo = () => (info ??= call<ServerInfo>('/api/info'));

// one connection for every listener, closed when the last one leaves
type Listener = (changes: unknown) => void;
const listeners = new Set<Listener>();
let events: EventSource | null = null;

function onChanges(listener: Listener): () => void {
  listeners.add(listener);
  if (!events) {
    events = new EventSource('/api/vault/events');
    events.onmessage = (message) => {
      let changes: unknown;
      try {
        changes = JSON.parse(message.data as string);
      } catch {
        return;
      }
      for (const each of [...listeners]) each(changes);
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      events?.close();
      events = null;
    }
  };
}

async function clipboardWrite(items: Record<string, Blob>): Promise<boolean> {
  try {
    await navigator.clipboard.write([new ClipboardItem(items)]);
    return true;
  } catch {
    return false;
  }
}

function vaultApi(): DesktopVaultApi {
  return {
    // a server keeps exactly one vault, the one it was started with
    state: async () => {
      const { root, name } = await serverInfo();
      return { current: root, recent: [{ path: root, name, exists: true }] };
    },
    choose: async () => null,
    cloud: async () => ({ folders: [], inside: null }),
    copyInto: async () => ({ ok: false, error: 'This vault lives on the server.' }),
    createDefault: async () => (await serverInfo()).root,
    select: async (dir) => ({ ok: dir === (await serverInfo()).root }),
    forget: async () => undefined,
    open: async () => ({ ok: true, root: (await serverInfo()).root }),
    close: async () => undefined,
    scan: () => post('/api/vault/scan', {}),
    apply: (ops) => post('/api/vault/apply', { ops }),
    readText: async (path) => {
      const response = await fetch(`/api/vault/text?${query(path)}`, { credentials: 'same-origin' });
      if (response.status === 404) return null;
      if (!response.ok) throw await failure(response);
      return response.text();
    },
    readBytes: async (path) => {
      const response = await fetch(`/api/vault/bytes?${query(path)}`, { credentials: 'same-origin' });
      if (response.status === 404) return null;
      if (!response.ok) throw await failure(response);
      return new Uint8Array(await response.arrayBuffer());
    },
    createFile: async (path, data) => {
      await call(`/api/vault/file?${query(path)}&mode=create`, { method: 'PUT', body: data });
    },
    replaceFile: async (path, data) => {
      await call(`/api/vault/file?${query(path)}&mode=replace`, { method: 'PUT', body: data });
    },
    exists: async (path) => (await call<{ exists: boolean }>(`/api/vault/exists?${query(path)}`)).exists,
    list: (path) => call(`/api/vault/list?${query(path)}`),
    // there is no file manager on a server
    reveal: async () => undefined,
    openFile: async (path) => {
      window.open(fileAddress(path), '_blank', 'noopener');
      return true;
    },
    copyImage: async (path) => {
      try {
        const blob = await (await fetch(fileAddress(path), { credentials: 'same-origin' })).blob();
        // browsers only take png on the clipboard
        if (blob.type === 'image/png') return await clipboardWrite({ 'image/png': blob });
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
        const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
        return png ? await clipboardWrite({ 'image/png': png }) : false;
      } catch {
        return false;
      }
    },
    onChanges,
    // computer to computer sync is the desktop app's, a server is the one place everything lives
    manifest: async () => ({}),
    identity: async () => ({ id: 'server', name: (await serverInfo()).name }),
    readSynced: async () => null,
    writeSynced: async () => ({ ok: false, code: 'unsupported', message: 'Sync is not available here.' }),
    prepareCopy: async () => ({ ok: false, error: 'Sync is not available here.' }),
    syncBase: async () => ({}),
    saveSyncBase: async () => undefined,
  };
}

// browsers only give crypto.randomUUID to secure pages (https or localhost). opened over plain http on a
// network address it is missing, and the editor's version history, which calls it on every save, would throw
// and the save would retry forever. getRandomValues has no such limit, so a v4 uuid is made from that
function ensureRandomUuid(): void {
  if (typeof crypto === 'undefined' || typeof crypto.randomUUID === 'function') return;
  const hex = (byte: number) => byte.toString(16).padStart(2, '0');
  Object.defineProperty(crypto, 'randomUUID', {
    configurable: true,
    writable: true,
    value: (): string => {
      const b = crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6]! & 0x0f) | 0x40;
      b[8] = (b[8]! & 0x3f) | 0x80;
      const h = Array.from(b, hex).join('');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    },
  });
}

export function webBridge(): DesktopBridge | null {
  if (typeof window === 'undefined' || !window.__MORROW_SERVER__) return null;
  ensureRandomUuid();
  const fetchText = async (kind: string, url: string) => {
    const response = await fetch(`/api/fetch?kind=${kind}&url=${encodeURIComponent(url)}`, { credentials: 'same-origin' });
    if (!response.ok) throw await failure(response);
    return response;
  };
  return {
    platform: 'web',
    version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '',
    dataPath: '',
    vault: vaultApi(),
    // the page handles its own keyboard shortcuts, there is no native menu to send commands
    onCommand: () => () => undefined,
    setTheme: () => undefined,
    openExternal: async (url) => {
      window.open(url, '_blank', 'noopener');
    },
    showDataFolder: async () => undefined,
    showBackupsFolder: async () => undefined,
    writeAutoBackup: async (json) => {
      try {
        const result = await call<{ path: string }>('/api/backup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: json,
        });
        return { ok: true, path: result.path };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    notify: (title, body) => {
      if (typeof Notification === 'undefined') return;
      const show = () => new Notification(title, { body });
      if (Notification.permission === 'granted') show();
      else if (Notification.permission !== 'denied') void Notification.requestPermission().then((p) => p === 'granted' && show());
    },
    // the browser's own print dialog, which can save a pdf. no error is reported when it is cancelled
    exportPdf: async () => {
      window.print();
      return { ok: false, error: null };
    },
    copyText: async (text) => {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
    copyRich: (text, html) =>
      clipboardWrite({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) }),
    fetchCalendar: async (url) => (await fetchText('calendar', url)).text(),
    fetchPageHead: async (url) => (await fetchText('head', url)).text(),
    fetchImage: async (url) => {
      try {
        const response = await fetchText('image', url);
        return { type: response.headers.get('content-type') ?? 'image/png', data: await response.arrayBuffer() };
      } catch {
        return null;
      }
    },
  };
}
