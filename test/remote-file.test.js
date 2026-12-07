'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');
const { once } = require('node:events');
const readline = require('node:readline');
const { promisify } = require('node:util');

test('local read-only server and CLI', { timeout: 20000 }, async (t) => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-file-test-')));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'shared');
  const dir = path.join(root, 'Documents');
  const file = path.join(dir, 'sample.md');
  const renameDir = path.join(root, 'Rename Me');
  const renameFile = path.join(dir, 'rename-me.txt');
  const uploadDir = path.join(root, 'Uploads');
  const localUploadDir = path.join(tmp, 'local-upload');
  const localSingleFile = path.join(tmp, 'single-upload.txt');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, 'sample');
  await fs.mkdir(renameDir);
  await fs.writeFile(renameFile, 'rename me');
  await fs.mkdir(path.join(localUploadDir, 'nested', 'empty'), { recursive: true });
  await fs.writeFile(path.join(localUploadDir, 'root.txt'), 'root upload');
  await fs.writeFile(path.join(localUploadDir, 'nested', 'child.txt'), 'nested upload');
  await fs.writeFile(localSingleFile, 'single upload');
  await fs.writeFile(path.join(root, '.notes'), '');
  await fs.writeFile(path.join(root, '.env.local'), 'fixture');
  const token = 'local-test-credential';
  const child = spawn(process.execPath, [require.resolve('../server')], {
    env: { ...process.env, FB_TOKEN: token, PORT: '0', HOST: '127.0.0.1',
      FB_BASE_PATH: '/remote', FB_ROOTS: root, FB_STATE_DIR: path.join(tmp, 'state'),
      FB_TOKEN_ALIASES: 'simon1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const lines = readline.createInterface({ input: child.stdout });
  const [startup] = await once(lines, 'line');
  const url = startup.match(/http:\/\/127\.0\.0\.1:\d+\/remote\//)[0];
  const headers = { 'X-FB-Token': token };
  const cli = (...args) => promisify(execFile)(process.execPath, [require.resolve('../bin/remote-file'), ...args],
    { env: { ...process.env, REMOTE_FILE_URL: url, REMOTE_FILE_TOKEN: token } }).then((r) => r.stdout);
  const postJSON = (pathname, body, extraHeaders = {}) => fetch(`${url}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers, ...extraHeaders },
    body: JSON.stringify(body),
  });

  await t.test('list starts at the configured root; hidden option is consistent', async () => {
    const list = JSON.parse(await cli('ls', '--json'));
    assert.equal(list.path, root);
    assert.deepEqual(list.entries.map((e) => e.name), ['Documents', 'Rename Me']);
    const all = JSON.parse(await cli('ls', '--all', '--json'));
    assert.deepEqual(all.entries.map((e) => e.name), ['Documents', 'Rename Me', '.notes']);
  });
  await t.test('tree depth is identical in text and JSON', async () => {
    assert.equal(await cli('tree', '--depth', '0'), `${root}\n`);
    assert.doesNotMatch(await cli('tree', '--depth', '1'), /sample\.md/);
    assert.match(await cli('tree', '--depth', '2'), /sample\.md/);
    const tree = JSON.parse(await cli('tree', '--depth', '2', '--json'));
    const documents = tree.entries.find((entry) => entry.name === 'Documents');
    assert.ok(documents);
    assert.ok(documents.entries.some((entry) => entry.name === 'sample.md'));
  });
  await t.test('cat preserves content; byte range is honored', async () => {
    assert.equal(await cli('cat', file), 'sample');
    const res = await fetch(`${url}f?p=${encodeURIComponent(file)}`, { headers: { ...headers, Range: 'bytes=1-3' } });
    assert.equal(res.status, 206);
    assert.equal(await res.text(), 'amp');
  });
  await t.test('video responses can be reused by the browser for one hour', async () => {
    const video = path.join(dir, 'video-fixture.mp4');
    await fs.writeFile(video, 'video fixture');
    const res = await fetch(`${url}f?p=${encodeURIComponent(video)}`, { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=3600');
  });
  await t.test('auth, private files, and search scope', async () => {
    assert.equal((await fetch(`${url}api/list`)).status, 401);
    const aliasHeaders = { 'X-FB-Token': 'simon1' };
    assert.equal((await fetch(`${url}api/list`, { headers: aliasHeaders })).status, 200);
    assert.equal((await fetch(`${url}api/list?k=wrong-alias`, { headers: aliasHeaders })).status, 200);
    assert.equal((await fetch(`${url}api/list?k=wrong-alias`)).status, 401);
    const aliasPage = await (await fetch(`${url}?k=simon1`)).text();
    assert.match(aliasPage, /"token":"simon1"/);
    assert.doesNotMatch(aliasPage, new RegExp(token));
    const aliasConfig = await (await fetch(`${url}api/config`, { headers: aliasHeaders })).json();
    assert.equal(aliasConfig.token, 'simon1');
    const canonicalConfig = await (await fetch(`${url}api/config`, { headers })).json();
    assert.equal(canonicalConfig.token, token);
    assert.equal((await fetch(`${url}api/search?q=sample&p=${encodeURIComponent(tmp)}`, { headers })).status, 403);
    const search = await (await fetch(`${url}api/search?q=sample`, { headers })).json();
    assert.deepEqual(search.results.map((e) => e.path), [file]);
    const privateFile = path.join(root, '.env.local');
    await assert.rejects(cli('cat', privateFile), /HTTP 403/);
    await assert.rejects(cli('cat', path.join(root, 'missing.md')), /HTTP 404/);
  });
  await t.test('explicit URL does not inherit a credential for another endpoint', async () => {
    await assert.rejects(cli('--url', new URL('/other', url).href, 'ls'), /缺少访问令牌/);
  });
  await t.test('rename requires auth and stays inside the current directory', async () => {
    const rename = (body, options = {}) => fetch(`${url}api/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      body: JSON.stringify(body),
    });

    assert.equal((await rename({ path: renameFile, name: 'renamed.txt' })).status, 401);

    const renamedFile = path.join(dir, 'renamed.txt');
    let res = await rename({ path: renameFile, name: 'renamed.txt' }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      oldPath: renameFile,
      path: renamedFile,
      name: 'renamed.txt',
      isDir: false,
    });
    assert.equal(await fs.readFile(renamedFile, 'utf8'), 'rename me');

    res = await rename({ path: renameDir, name: 'Renamed Folder' }, { headers });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).isDir, true);
    await fs.access(path.join(root, 'Renamed Folder'));
    await assert.rejects(fs.stat(renameDir), { code: 'ENOENT' });

    res = await rename({ path: renamedFile, name: 'Documents/escape.txt' }, { headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /单个名称/);

    res = await rename({ path: renamedFile, name: 'sample.md' }, { headers });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /同名/);

    res = await rename({ path: path.join(root, 'outside.txt'), name: 'outside-2.txt' }, { headers });
    assert.equal(res.status, 404);

    res = await rename({ path: root, name: 'renamed-root' }, { headers });
    assert.equal(res.status, 403);
  });

  await t.test('upload is authenticated, scoped, atomic, and does not overwrite', async () => {
    const targetFile = path.join(uploadDir, 'api.txt');
    const mkdirPath = `${url}api/mkdir?p=${encodeURIComponent(uploadDir)}`;
    assert.equal((await fetch(mkdirPath, { method: 'POST' })).status, 401);

    let res = await fetch(`${url}api/upload?p=${encodeURIComponent(targetFile)}`, {
      method: 'POST',
      body: 'unauthorized',
    });
    assert.equal(res.status, 401);

    res = await postJSON(`api/mkdir?p=${encodeURIComponent(uploadDir)}`, {});
    assert.equal(res.status, 200);
    assert.equal((await res.json()).path, uploadDir);

    res = await fetch(`${url}api/upload?p=${encodeURIComponent(targetFile)}`, {
      method: 'POST',
      headers,
      body: 'uploaded content',
    });
    assert.equal(res.status, 201);
    assert.equal(await fs.readFile(targetFile, 'utf8'), 'uploaded content');

    res = await fetch(`${url}api/upload?p=${encodeURIComponent(targetFile)}`, {
      method: 'POST',
      headers,
      body: 'must not replace',
    });
    assert.equal(res.status, 409);
    assert.equal(await fs.readFile(targetFile, 'utf8'), 'uploaded content');

    res = await fetch(`${url}api/upload?p=${encodeURIComponent(path.join(tmp, 'outside.txt'))}`, {
      method: 'POST',
      headers,
      body: 'outside',
    });
    assert.equal(res.status, 403);

    const outside = path.join(tmp, 'outside');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(root, 'link-outside'));
    res = await fetch(`${url}api/upload?p=${encodeURIComponent(path.join(root, 'link-outside', 'escaped.txt'))}`, {
      method: 'POST',
      headers,
      body: 'escaped',
    });
    assert.equal(res.status, 403);

    const interrupted = path.join(uploadDir, 'interrupted.bin');
    await new Promise((resolve) => {
      const request = http.request(
        new URL(`api/upload?p=${encodeURIComponent(interrupted)}`, url),
        { method: 'POST', headers: { ...headers, 'Content-Length': '100000' } },
        (response) => { response.resume(); response.on('end', resolve); },
      );
      request.on('error', resolve);
      request.write(Buffer.alloc(10, 'x'));
      setTimeout(() => request.destroy(), 20);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await assert.rejects(fs.access(interrupted));
    const leftovers = (await fs.readdir(uploadDir)).filter((name) => name.includes('.remote-file-upload-'));
    assert.deepEqual(leftovers, []);
  });

  await t.test('CLI uploads files and folders recursively', async () => {
    const target = path.join(root, 'CliUploads');
    const fileOutput = await cli('upload', localSingleFile, target);
    assert.match(fileOutput, /完成：1 个文件/);
    assert.equal(await fs.readFile(path.join(target, path.basename(localSingleFile)), 'utf8'), 'single upload');

    const folderOutput = await cli('upload', localUploadDir, target);
    assert.match(folderOutput, /完成：2 个文件/);
    assert.equal(await fs.readFile(path.join(target, 'local-upload', 'root.txt'), 'utf8'), 'root upload');
    assert.equal(await fs.readFile(path.join(target, 'local-upload', 'nested', 'child.txt'), 'utf8'), 'nested upload');
    const emptyStat = await fs.stat(path.join(target, 'local-upload', 'nested', 'empty'));
    assert.equal(emptyStat.isDirectory(), true);
  });
});
