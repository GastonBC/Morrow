#!/usr/bin/env node
// Checks that a running Morrow server does its job: the page, the vault calls, the change stream and the
// safety rules. It writes a few files named smoke-test-* into the vault and removes them again.
//   node selfhost/smoke-test.mjs http://127.0.0.1:7777 [user password]
const base = (process.argv[2] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const [user, password] = [process.argv[3], process.argv[4]];
const auth = user ? { Authorization: `Basic ${Buffer.from(`${user}:${password ?? ''}`).toString('base64')}` } : {};
const guard = { 'X-Morrow': '1' };
const json = { 'Content-Type': 'application/json' };

let failed = 0;
async function check(name, run) {
  try {
    await run();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : error}`);
  }
}
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};
const call = (path, init = {}) => fetch(base + path, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
const apply = async (ops) => (await call('/api/vault/apply', { method: 'POST', headers: { ...guard, ...json }, body: JSON.stringify({ ops }) })).json();
const stamp = Date.now();
const page = `smoke-test-${stamp}/Note.md`;
const moved = `smoke-test-${stamp}/Moved.md`;
const picture = `smoke-test-${stamp}/attachments/pic.png`;

console.log(`Smoke test against ${base}`);

await check('health check answers', async () => {
  const res = await fetch(`${base}/healthz`);
  expect(res.ok && (await res.text()) === 'ok', `status ${res.status}`);
});
if (failed) {
  console.log('\nThe server is not answering, nothing more to check.');
  process.exit(1);
}
await check('page is served with the server flag and a policy', async () => {
  const res = await call('/');
  const html = await res.text();
  expect(res.ok, `status ${res.status}`);
  expect(html.includes('__MORROW_SERVER__'), 'the server flag is missing from the page');
  expect(res.headers.get('content-security-policy')?.includes("default-src 'self'"), 'no content security policy');
});
await check('server reports its version', async () => {
  const info = await (await call('/api/info')).json();
  expect(typeof info.root === 'string' && typeof info.version === 'string', 'no vault root or version');
  console.log(`          Morrow ${info.version}, vault ${info.root}`);
});

// the change stream, opened first so the writes below are seen
const seen = [];
const controller = new AbortController();
const stream = await call('/api/vault/events', { signal: controller.signal });
(async () => {
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const chunk of stream.body) {
      buffer += decoder.decode(chunk, { stream: true });
      for (const block of buffer.split('\n\n').slice(0, -1)) {
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        if (line) seen.push(...JSON.parse(line.slice(6)));
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
    }
  } catch {
    // closed at the end
  }
})();
await new Promise((r) => setTimeout(r, 300));

await check('write, conflict on a changed file, rename', async () => {
  const first = await apply([{ op: 'write', path: page, text: '# hello', expect: null }]);
  expect(first[0]?.ok === true, `first write: ${JSON.stringify(first)}`);
  const clash = await apply([{ op: 'write', path: page, text: 'x', expect: null }]);
  expect(clash[0]?.ok === false && clash[0].code === 'conflict' && clash[0].current === '# hello', `conflict not reported: ${JSON.stringify(clash)}`);
  const stale = await apply([{ op: 'write', path: page, text: 'x', expect: 'something else' }]);
  expect(stale[0]?.ok === false, 'a write over a changed file went through');
  const renamed = await apply([{ op: 'rename', from: page, to: moved }]);
  expect(renamed[0]?.ok === true, `rename: ${JSON.stringify(renamed)}`);
});
await check('scan lists the page and its folder', async () => {
  const scan = await (await call('/api/vault/scan', { method: 'POST', headers: { ...guard, ...json }, body: '{}' })).json();
  expect(scan.files.some((f) => f.path === moved && f.text === '# hello'), 'page missing from the scan');
  expect(scan.folders.some((f) => f.path === `smoke-test-${stamp}`), 'folder missing from the scan');
  expect(!scan.files.some((f) => f.path === page), 'old name still listed');
});
await check('text, upload, exists, list and range reads', async () => {
  expect((await (await call(`/api/vault/text?path=${encodeURIComponent(moved)}`)).text()) === '# hello', 'text differs');
  expect((await call(`/api/vault/text?path=${encodeURIComponent('smoke-test-missing.md')}`)).status === 404, 'a missing file was not a 404');
  const put = (mode, body) => call(`/api/vault/file?path=${encodeURIComponent(picture)}&mode=${mode}`, { method: 'PUT', headers: guard, body });
  expect((await put('create', 'hello world')).ok, 'create failed');
  expect((await put('create', 'again')).status === 409, 'creating over a file was not refused');
  expect((await put('replace', 'hello again')).ok, 'replace failed');
  expect((await (await call(`/api/vault/exists?path=${encodeURIComponent(picture)}`)).json()).exists === true, 'exists says no');
  const list = await (await call(`/api/vault/list?path=${encodeURIComponent(`smoke-test-${stamp}`)}`)).json();
  expect(list.some((f) => f.path === picture), 'upload missing from the list');
  const ranged = await call(`/vault-file/${picture.split('/').map(encodeURIComponent).join('/')}`, { headers: { Range: 'bytes=0-4' } });
  expect(ranged.status === 206 && (await ranged.text()) === 'hello', 'range read wrong');
});
await check('safety rules hold', async () => {
  const outside = await apply([{ op: 'write', path: '../smoke-test-escape.md', text: 'x' }]);
  expect(outside[0]?.ok === false, 'a path outside the vault was accepted');
  const del = await apply([{ op: 'delete', path: moved }]);
  expect(del[0]?.ok === false, 'a page could be deleted outright');
  const noGuard = await call('/api/vault/apply', { method: 'POST', headers: json, body: '{"ops":[]}' });
  expect(noGuard.status === 403, `a call without the guard header got ${noGuard.status}`);
  const link = await call(`/vault-file/${'..%2f'.repeat(4)}etc/passwd`);
  expect(link.status >= 400, 'a file outside the vault was served');
});
await check('the change stream saw the writes', async () => {
  await new Promise((r) => setTimeout(r, 700));
  expect(seen.some((c) => c.path === moved && c.text === '# hello'), `no change for the page, saw ${seen.length} changes`);
});
await check('remove and rmdir clean up', async () => {
  const done = await apply([
    { op: 'remove', path: moved },
    { op: 'remove', path: picture },
    { op: 'rmdir', path: `smoke-test-${stamp}/attachments` },
    { op: 'rmdir', path: `smoke-test-${stamp}` },
  ]);
  expect(done.every((r) => r.ok), JSON.stringify(done));
  const exists = await (await call(`/api/vault/exists?path=${encodeURIComponent(`smoke-test-${stamp}`)}`)).json();
  expect(exists.exists === false, 'the test folder is still there');
});

controller.abort();
console.log(failed === 0 ? '\nAll checks passed.' : `\n${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
