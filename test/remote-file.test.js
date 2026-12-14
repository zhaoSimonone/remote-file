'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const zlib = require('node:zlib');
const { spawn, execFile } = require('node:child_process');
const { once } = require('node:events');
const readline = require('node:readline');
const { promisify } = require('node:util');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* 测试用的最小 ZIP 写入器：条目形如 { name, data, method, mode, dir } */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data || '');
    const deflated = entry.method === 'deflate';
    const payload = deflated ? zlib.deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(deflated ? 8 : 0, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(deflated ? 8 : 0, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    const mode = entry.mode ?? (entry.dir ? 0o40755 : 0o100644);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, payload);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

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
  const moveSource = path.join(root, 'Move Source');
  const moveTarget = path.join(root, 'Move Target');
  const moveFileA = path.join(moveSource, 'move-a.txt');
  const moveFileB = path.join(dir, 'move-b.txt');
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(moveSource);
  await fs.mkdir(moveTarget);
  await fs.writeFile(file, 'sample');
  await fs.writeFile(moveFileA, 'move a');
  await fs.writeFile(moveFileB, 'move b');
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
      FB_TOKEN_ALIASES: 'simon1', FB_MAX_UPLOAD_BYTES: '4096' },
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
    assert.deepEqual(list.entries.map((e) => e.name), ['Documents', 'Move Source', 'Move Target', 'Rename Me']);
    const all = JSON.parse(await cli('ls', '--all', '--json'));
    assert.deepEqual(all.entries.map((e) => e.name), [
      'Documents', 'Move Source', 'Move Target', 'Rename Me', '.notes',
    ]);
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
  await t.test('revalidation answers 304 and versioned URLs are immutable', async () => {
    const cacheFile = path.join(dir, 'cache-fixture.txt');
    await fs.writeFile(cacheFile, 'cache fixture');
    const plain = `${url}f?p=${encodeURIComponent(cacheFile)}`;

    const first = await fetch(plain, { headers });
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    const lastModified = first.headers.get('last-modified');
    assert.ok(etag && lastModified, '响应应同时带 ETag 与 Last-Modified');
    assert.equal(first.headers.get('cache-control'), 'private, max-age=0, must-revalidate');
    assert.equal(await first.text(), 'cache fixture');

    const byEtag = await fetch(plain, { headers: { ...headers, 'If-None-Match': etag } });
    assert.equal(byEtag.status, 304);
    assert.equal(await byEtag.text(), '');

    const byDate = await fetch(plain, { headers: { ...headers, 'If-Modified-Since': lastModified } });
    assert.equal(byDate.status, 304);

    const stale = await fetch(plain, { headers: { ...headers, 'If-None-Match': '"deadbeef-1"' } });
    assert.equal(stale.status, 200);

    // 条件请求不能打断媒体分段加载
    const ranged = await fetch(plain, { headers: { ...headers, 'If-None-Match': etag, Range: 'bytes=0-4' } });
    assert.equal(ranged.status, 206);

    const versioned = await fetch(`${plain}&v=1-13`, { headers });
    assert.equal(versioned.headers.get('cache-control'), 'private, max-age=31536000, immutable');

    // 文件改动后旧验证器失效，必须回完整内容
    await fs.writeFile(cacheFile, 'cache fixture updated');
    const changed = await fetch(plain, { headers: { ...headers, 'If-None-Match': etag } });
    assert.equal(changed.status, 200);
    assert.equal(await changed.text(), 'cache fixture updated');

    const appJs = await fetch(`${url}app.js`);
    const appEtag = appJs.headers.get('etag');
    assert.ok(appEtag, '静态资源也应带 ETag');
    const appRevalidated = await fetch(`${url}app.js`, { headers: { 'If-None-Match': appEtag } });
    assert.equal(appRevalidated.status, 304);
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
    // 路径片段同样命中：目录本身和它下面的条目都算，范围外的兄弟目录不受影响
    const byFragment = await (await fetch(`${url}api/search?q=${encodeURIComponent('documents/sample')}`, { headers })).json();
    assert.deepEqual(byFragment.results.map((e) => e.path), [file]);
    const underDocuments = await (await fetch(`${url}api/search?q=Documents`, { headers })).json();
    const hitPaths = underDocuments.results.map((e) => e.path);
    assert.ok(hitPaths.includes(dir), '目录本身应命中');
    assert.ok(hitPaths.includes(file), '目录内的文件应命中');
    assert.ok(!hitPaths.includes(moveFileA), '其他目录下的文件不应命中');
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

  await t.test('rename rejects cross-site content types and keeps write endpoints hidden', async () => {
    const caseFile = path.join(dir, 'case.txt');
    await fs.writeFile(caseFile, 'case');

    // 只改大小写应成功（APFS 默认大小写不敏感，不能被当成同名冲突）
    let res = await fetch(`${url}api/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ path: caseFile, name: 'Case.TXT' }),
    });
    assert.equal(res.status, 200);
    assert.equal(await fs.readFile(path.join(dir, 'Case.TXT'), 'utf8'), 'case');

    // 跨站"简单请求"形态（text/plain）必须被拒
    res = await fetch(`${url}api/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', ...headers },
      body: JSON.stringify({ path: path.join(dir, 'Case.TXT'), name: 'x.txt' }),
    });
    assert.equal(res.status, 415);

    // 未鉴权时不应泄露写接口存在：应为 401 而不是 405
    for (const endpoint of ['api/rename', 'api/token', 'api/mkdir', 'api/upload', 'api/copy', 'api/delete', 'api/favorites']) {
      assert.equal((await fetch(`${url}${endpoint}`)).status, 401, endpoint);
      assert.equal((await fetch(`${url}${endpoint}`, { method: 'GET' })).status, 401, endpoint);
    }
  });

  await t.test('concurrent case-only renames do not lose data', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `case-${i}.txt`);
    for (const name of names) await fs.writeFile(path.join(dir, name), `data-${name}`);
    const upper = names.map((n) => n.toUpperCase());

    const results = await Promise.all(names.map((name, i) => fetch(`${url}api/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ path: path.join(dir, name), name: upper[i] }),
    })));
    assert.ok(results.every((r) => r.status === 200), '所有大小写改名都应成功');

    // 并发下中转名若冲突会互相覆盖，导致文件丢失或内容串号
    const remaining = await fs.readdir(dir);
    for (const name of upper) {
      assert.ok(remaining.includes(name), `${name} 应存在`);
      assert.equal(await fs.readFile(path.join(dir, name), 'utf8'), `data-${name.toLowerCase()}`);
    }
    assert.deepEqual(remaining.filter((n) => n.startsWith('.fb-rename-')), []);
  });

  await t.test('a hard link is not mistaken for a case-only rename', async () => {
    const a = path.join(dir, 'hard-a.txt');
    const b = path.join(dir, 'hard-b.txt');
    await fs.writeFile(a, 'hard');
    await fs.link(a, b);
    const res = await fetch(`${url}api/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ path: a, name: 'hard-b.txt' }),
    });
    assert.equal(res.status, 409);
    assert.equal(await fs.readFile(a, 'utf8'), 'hard');
    assert.equal(await fs.readFile(b, 'utf8'), 'hard');
  });

  await t.test('write endpoints reject cookie-only credentials', async () => {
    // Cookie 会被浏览器自动带上，跨站表单即可触发写操作
    const cookieOnly = { Cookie: `fbk=${token}` };
    const res = await fetch(`${url}api/mkdir?p=${encodeURIComponent(path.join(root, 'CookieDir'))}`, {
      method: 'POST', headers: cookieOnly,
    });
    assert.equal(res.status, 403);
    await assert.rejects(fs.stat(path.join(root, 'CookieDir')));

    // Cookie 有效但显式凭据是伪造值时同样拒绝：显式凭据必须本身有效
    const bogus = await fetch(`${url}api/mkdir?p=${encodeURIComponent(path.join(root, 'CookieDir2'))}`, {
      method: 'POST', headers: { ...cookieOnly, 'X-FB-Token': 'not-a-real-token' },
    });
    assert.equal(bogus.status, 403);
    await assert.rejects(fs.stat(path.join(root, 'CookieDir2')));

    const bogusQuery = await fetch(`${url}api/mkdir?p=${encodeURIComponent(path.join(root, 'CookieDir3'))}&k=bogus`, {
      method: 'POST', headers: cookieOnly,
    });
    assert.equal(bogusQuery.status, 403);
    await assert.rejects(fs.stat(path.join(root, 'CookieDir3')));
  });

  await t.test('upload rejects files above the size limit', async () => {
    // 服务以 FB_MAX_UPLOAD_BYTES=4096 启动
    const big = path.join(uploadDir, 'too-big.bin');
    await fs.mkdir(uploadDir, { recursive: true });
    let res = await fetch(`${url}api/upload?p=${encodeURIComponent(big)}`, {
      method: 'POST', headers, body: Buffer.alloc(8192, 1),
    });
    assert.equal(res.status, 413);
    await assert.rejects(fs.stat(big));

    // 未超限的上传仍然可用
    const small = path.join(uploadDir, 'small.bin');
    res = await fetch(`${url}api/upload?p=${encodeURIComponent(small)}`, {
      method: 'POST', headers, body: Buffer.alloc(1024, 2),
    });
    assert.equal(res.status, 201);
    assert.equal((await fs.stat(small)).size, 1024);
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

  await t.test('move is authenticated, cross-directory, and does not overwrite', async () => {
    const move = (body, options = {}) => fetch(`${url}api/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      body: JSON.stringify(body),
    });

    assert.equal((await move({ paths: [moveFileA], destination: moveTarget })).status, 401);

    let res = await move({ paths: [moveFileA, moveFileB], destination: moveTarget }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      destination: moveTarget,
      moved: [
        { source: moveFileA, target: path.join(moveTarget, 'move-a.txt') },
        { source: moveFileB, target: path.join(moveTarget, 'move-b.txt') },
      ],
    });
    assert.equal(await fs.readFile(path.join(moveTarget, 'move-a.txt'), 'utf8'), 'move a');
    assert.equal(await fs.readFile(path.join(moveTarget, 'move-b.txt'), 'utf8'), 'move b');

    await fs.writeFile(path.join(moveTarget, path.basename(file)), 'existing');
    res = await move({ paths: [file], destination: moveTarget }, { headers });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /目标已存在/);

    res = await move({ paths: [root], destination: moveTarget }, { headers });
    assert.equal(res.status, 403);

    await fs.mkdir(path.join(moveTarget, 'nested'));
    res = await move({ paths: [moveTarget], destination: path.join(moveTarget, 'nested') }, { headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /自身或其子目录/);

    res = await move({ paths: [path.join(tmp, 'outside.txt')], destination: moveTarget }, { headers });
    assert.equal(res.status, 403);
  });

  await t.test('copy is authenticated, keeps the source, and suffixes duplicate names', async () => {
    const copy = (body, options = {}) => fetch(`${url}api/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      body: JSON.stringify(body),
    });
    const copySource = path.join(root, 'Copy Source');
    const copyTarget = path.join(root, 'Copy Target');
    const copyFileA = path.join(copySource, 'copy-a.txt');
    const copyTree = path.join(copySource, 'tree');
    await fs.mkdir(path.join(copyTree, 'nested'), { recursive: true });
    await fs.mkdir(copyTarget);
    await fs.writeFile(copyFileA, 'copy a');
    await fs.writeFile(path.join(copyTree, 'root.txt'), 'root');
    await fs.writeFile(path.join(copyTree, 'nested', 'child.txt'), 'child');

    assert.equal((await copy({ paths: [copyFileA], destination: copyTarget })).status, 401);

    let res = await fetch(`${url}api/copy`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain', ...headers },
      body: JSON.stringify({ paths: [copyFileA], destination: copyTarget }),
    });
    assert.equal(res.status, 415);
    res = await fetch(`${url}api/copy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `fbk=${token}` },
      body: JSON.stringify({ paths: [copyFileA], destination: copyTarget }),
    });
    assert.equal(res.status, 403);

    // 文件和目录都能复制，源必须原封不动
    res = await copy({ paths: [copyFileA, copyTree], destination: copyTarget }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      destination: copyTarget,
      copied: [
        { source: copyFileA, target: path.join(copyTarget, 'copy-a.txt') },
        { source: copyTree, target: path.join(copyTarget, 'tree') },
      ],
    });
    assert.equal(await fs.readFile(path.join(copyTarget, 'copy-a.txt'), 'utf8'), 'copy a');
    assert.equal(await fs.readFile(path.join(copyTarget, 'tree', 'root.txt'), 'utf8'), 'root');
    assert.equal(await fs.readFile(path.join(copyTarget, 'tree', 'nested', 'child.txt'), 'utf8'), 'child');
    assert.equal(await fs.readFile(copyFileA, 'utf8'), 'copy a');
    assert.equal(await fs.readFile(path.join(copyTree, 'nested', 'child.txt'), 'utf8'), 'child');
    // 暂存名不能留在目标目录里
    assert.deepEqual((await fs.readdir(copyTarget)).sort(), ['copy-a.txt', 'tree']);

    // 同名目标不覆盖：自动换成 -V1、-V2，文件后缀加在扩展名之前，目录直接追加
    res = await copy({ paths: [copyFileA, copyTree], destination: copyTarget }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).copied, [
      { source: copyFileA, target: path.join(copyTarget, 'copy-a-V1.txt') },
      { source: copyTree, target: path.join(copyTarget, 'tree-V1') },
    ]);
    res = await copy({ paths: [copyFileA], destination: copyTarget }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).copied, [
      { source: copyFileA, target: path.join(copyTarget, 'copy-a-V2.txt') },
    ]);
    // 源目录里原地复制同样只加后缀，源文件保持不动
    res = await copy({ paths: [copyFileA], destination: copySource }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).copied, [
      { source: copyFileA, target: path.join(copySource, 'copy-a-V1.txt') },
    ]);
    assert.equal(await fs.readFile(path.join(copySource, 'copy-a-V1.txt'), 'utf8'), 'copy a');
    assert.equal(await fs.readFile(copyFileA, 'utf8'), 'copy a');
    // 同一批里的两个同名条目也不会互相覆盖
    const twin = path.join(copySource, 'twin');
    await fs.mkdir(twin);
    await fs.writeFile(path.join(twin, 'copy-a.txt'), 'twin a');
    res = await copy({ paths: [copyFileA, path.join(twin, 'copy-a.txt')], destination: copyTarget }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).copied, [
      { source: copyFileA, target: path.join(copyTarget, 'copy-a-V3.txt') },
      { source: path.join(twin, 'copy-a.txt'), target: path.join(copyTarget, 'copy-a-V4.txt') },
    ]);
    assert.equal(await fs.readFile(path.join(copyTarget, 'copy-a-V3.txt'), 'utf8'), 'copy a');
    assert.equal(await fs.readFile(path.join(copyTarget, 'copy-a-V4.txt'), 'utf8'), 'twin a');

    // 自身子目录、根目录、越界、非目录目标、重复与嵌套选择都要在动磁盘前拒绝
    res = await copy({ paths: [copyTree], destination: path.join(copyTree, 'nested') }, { headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /自身或其子目录/);
    res = await copy({ paths: [root], destination: copyTarget }, { headers });
    assert.equal(res.status, 403);
    res = await copy({ paths: [path.join(tmp, 'outside.txt')], destination: copyTarget }, { headers });
    assert.equal(res.status, 403);
    res = await copy({ paths: [copyFileA], destination: file }, { headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /不是目录/);
    res = await copy({ paths: [copyFileA, copyFileA], destination: copyTarget }, { headers });
    assert.equal(res.status, 400);
    res = await copy({ paths: [copySource, copyFileA], destination: copyTarget }, { headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /包含另一个/);
    res = await copy({ paths: [], destination: copyTarget }, { headers });
    assert.equal(res.status, 400);
    res = await copy({ paths: [copyFileA] }, { headers });
    assert.equal(res.status, 400);
    res = await copy({
      paths: Array.from({ length: 101 }, (_, i) => path.join(copySource, `bulk-${i}.txt`)),
      destination: copyTarget,
    }, { headers });
    assert.equal(res.status, 400);

    // 符号链接不复制
    const link = path.join(copySource, 'link.txt');
    await fs.symlink(copyFileA, link);
    res = await copy({ paths: [link], destination: copyTarget }, { headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /符号链接/);
    assert.deepEqual((await fs.readdir(copyTarget)).sort(), [
      'copy-a-V1.txt', 'copy-a-V2.txt', 'copy-a-V3.txt', 'copy-a-V4.txt', 'copy-a.txt', 'tree', 'tree-V1',
    ]);
  });

  await t.test('extract unzips into the current folder and never overwrites', async () => {
    const extract = (body, options = {}) => fetch(`${url}api/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      body: JSON.stringify(body),
    });
    const archiveDir = path.join(root, 'Archives');
    const outDir = path.join(root, 'Extract Target');
    const archive = path.join(archiveDir, 'bundle.zip');
    await fs.mkdir(archiveDir);
    await fs.mkdir(outDir);
    await fs.writeFile(archive, buildZip([
      { name: 'bundle/', dir: true },
      { name: 'bundle/a.txt', data: 'alpha' },
      { name: 'bundle/nested/b.txt', data: 'beta', method: 'deflate' },
      { name: 'bundle/empty/', dir: true },
      { name: 'top.txt', data: 'top' },
      { name: 'link.txt', data: '/etc/passwd', mode: 0o120777 },
    ]));

    assert.equal((await extract({ path: archive })).status, 401);
    let res = await fetch(`${url}api/extract`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `fbk=${token}` },
      body: JSON.stringify({ path: archive }),
    });
    assert.equal(res.status, 403);

    // 不填目标目录时解压到压缩包所在目录；源压缩包保留，符号链接跳过并如实报告
    res = await extract({ path: archive }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      destination: archiveDir,
      extracted: [
        { name: 'bundle', path: path.join(archiveDir, 'bundle') },
        { name: 'top.txt', path: path.join(archiveDir, 'top.txt') },
      ],
      skipped: [{ name: 'link.txt', reason: '符号链接' }],
    });
    assert.equal(await fs.readFile(path.join(archiveDir, 'bundle', 'a.txt'), 'utf8'), 'alpha');
    assert.equal(await fs.readFile(path.join(archiveDir, 'bundle', 'nested', 'b.txt'), 'utf8'), 'beta');
    assert.equal((await fs.stat(path.join(archiveDir, 'bundle', 'empty'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(archiveDir, 'top.txt'), 'utf8'), 'top');
    await assert.rejects(fs.stat(path.join(archiveDir, 'link.txt')), { code: 'ENOENT' });
    assert.equal((await fs.stat(archive)).isFile(), true);

    // 指定目标目录；同名条目自动加 -V1，已有内容原封不动
    await fs.writeFile(path.join(outDir, 'top.txt'), 'existing');
    res = await extract({ path: archive, destination: outDir }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).extracted, [
      { name: 'bundle', path: path.join(outDir, 'bundle') },
      { name: 'top-V1.txt', path: path.join(outDir, 'top-V1.txt') },
    ]);
    assert.equal(await fs.readFile(path.join(outDir, 'top.txt'), 'utf8'), 'existing');
    assert.equal(await fs.readFile(path.join(outDir, 'top-V1.txt'), 'utf8'), 'top');
    res = await extract({ path: archive, destination: outDir }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).extracted.map((item) => item.name), ['bundle-V1', 'top-V2.txt']);
    // 暂存目录不能留在目标目录里
    assert.deepEqual((await fs.readdir(outDir)).sort(), [
      'bundle', 'bundle-V1', 'top-V1.txt', 'top-V2.txt', 'top.txt',
    ]);

    // 路径穿越、非 ZIP、目录源和越界目标都要在动磁盘前拒绝，且不留任何文件
    const evil = path.join(archiveDir, 'evil.zip');
    await fs.writeFile(evil, buildZip([{ name: '../escaped.txt', data: 'nope' }]));
    res = await extract({ path: evil }, { headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /非法路径/);
    await assert.rejects(fs.stat(path.join(root, 'escaped.txt')), { code: 'ENOENT' });

    const notZip = path.join(archiveDir, 'not-a-zip.zip');
    await fs.writeFile(notZip, 'definitely not a zip');
    res = await extract({ path: notZip }, { headers });
    assert.equal(res.status, 400);

    res = await extract({ path: archiveDir }, { headers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /只能解压文件/);

    // 会落到屏蔽名单里的条目跳过并如实报告，其余照常解压
    const mixed = path.join(archiveDir, 'mixed.zip');
    await fs.writeFile(mixed, buildZip([
      { name: 'ok.txt', data: 'fine' },
      { name: '.env', data: 'SECRET=1' },
    ]));
    res = await extract({ path: mixed, destination: outDir }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      destination: outDir,
      extracted: [{ name: 'ok.txt', path: path.join(outDir, 'ok.txt') }],
      skipped: [{ name: '.env', reason: '目标路径不在允许范围内' }],
    });
    await assert.rejects(fs.stat(path.join(outDir, '.env')), { code: 'ENOENT' });

    res = await extract({ path: archive, destination: path.join(tmp, 'outside') }, { headers });
    assert.equal(res.status, 403);
    assert.deepEqual((await fs.readdir(outDir)).sort(), [
      'bundle', 'bundle-V1', 'ok.txt', 'top-V1.txt', 'top-V2.txt', 'top.txt',
    ]);
  });

  await t.test('CLI exits cleanly when the downstream pipe closes early', async () => {
    // 大文件保证 CLI 还在写的时候下游已经退出，稳定触发 EPIPE
    const big = path.join(dir, 'big.bin');
    await fs.writeFile(big, Buffer.alloc(1024 * 1024, 7));
    // pipefail 让管道整体状态反映 CLI 自身的退出码
    const { stdout, stderr } = await promisify(execFile)('bash', ['-o', 'pipefail', '-c',
      `"${process.execPath}" "${require.resolve('../bin/remote-file')}" cat "${big}" | head -c 1`], {
      env: { ...process.env, REMOTE_FILE_URL: url, REMOTE_FILE_TOKEN: token },
    });
    assert.equal(stdout.length, 1);
    assert.doesNotMatch(stderr, /EPIPE|Unhandled 'error' event/);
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

  await t.test('delete is authenticated, permanent, and refuses protected paths', async () => {
    const del = (body, options = {}) => fetch(`${url}api/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      body: JSON.stringify(body),
    });
    const base = path.join(root, 'Delete Me');
    const nested = path.join(base, 'nested');
    const fileB = path.join(nested, 'b.txt');
    const lone = path.join(dir, 'lone.txt');
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(path.join(base, 'a.txt'), 'a');
    await fs.writeFile(fileB, 'b');
    await fs.writeFile(lone, 'lone');

    assert.equal((await del({ paths: [lone] })).status, 401);

    let res = await del({ paths: [lone] }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, deleted: [{ path: lone, isDir: false }] });
    await assert.rejects(fs.stat(lone), { code: 'ENOENT' });

    // 目录连同子树一起删除
    res = await del({ paths: [base] }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).deleted, [{ path: base, isDir: true }]);
    await assert.rejects(fs.stat(fileB), { code: 'ENOENT' });

    // 不存在、越界、根目录都必须在动磁盘之前拒绝
    res = await del({ paths: [path.join(root, 'missing.txt')] }, { headers });
    assert.equal(res.status, 404);
    res = await del({ paths: [path.join(tmp, 'outside.txt')] }, { headers });
    assert.equal(res.status, 403);
    res = await del({ paths: [root] }, { headers });
    assert.equal(res.status, 403);
    await fs.access(root);

    // 重复路径与嵌套选择同样先整体拒绝，不留半截删除
    await fs.mkdir(nested, { recursive: true });
    res = await del({ paths: [base, base] }, { headers });
    assert.equal(res.status, 400);
    res = await del({ paths: [base, nested] }, { headers });
    assert.equal(res.status, 400);
    await fs.access(nested);

    // 符号链接不删，更不能顺着它删到别处
    const outside = path.join(tmp, 'keep.txt');
    await fs.writeFile(outside, 'keep');
    const link = path.join(base, 'link');
    await fs.symlink(outside, link);
    res = await del({ paths: [link] }, { headers });
    assert.equal(res.status, 400);
    assert.equal(await fs.readFile(outside, 'utf8'), 'keep');

    res = await del({ paths: [] }, { headers });
    assert.equal(res.status, 400);
    res = await del({ paths: Array.from({ length: 101 }, (_, i) => path.join(base, `f${i}`)) }, { headers });
    assert.equal(res.status, 400);
  });

  await t.test('favorites are stored on the server and survive a restart', async () => {
    const fav = (body, options = {}) => fetch(`${url}api/favorites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      body: JSON.stringify(body),
    });
    const stateFile = path.join(tmp, 'state', 'favorites.json');

    let res = await fetch(`${url}api/favorites`, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).favorites, []);

    // 未鉴权、跨站形态、仅 Cookie 都要拒绝
    assert.equal((await fetch(`${url}api/favorites`, { headers: { 'X-FB-Token': 'nope' } })).status, 401);
    assert.equal((await fav({ path: dir })).status, 401);
    res = await fetch(`${url}api/favorites`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain', ...headers },
      body: JSON.stringify({ path: dir }),
    });
    assert.equal(res.status, 415);
    res = await fetch(`${url}api/favorites`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `fbk=${token}` },
      body: JSON.stringify({ path: dir }),
    });
    assert.equal(res.status, 403);

    // 只收藏允许范围内真实存在的文件夹
    assert.equal((await fav({ path: file }, { headers })).status, 400);
    assert.equal((await fav({ path: path.join(root, 'missing') }, { headers })).status, 404);
    assert.equal((await fav({ path: path.join(tmp, 'outside') }, { headers })).status, 403);

    // 收藏落盘，重复收藏不产生重复项
    res = await fav({ path: dir }, { headers });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).favorites, [dir]);
    res = await fav({ path: moveTarget }, { headers });
    assert.deepEqual((await res.json()).favorites, [dir, moveTarget]);
    res = await fav({ path: dir }, { headers });
    assert.deepEqual((await res.json()).favorites, [dir, moveTarget]);
    assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')).favorites, [dir, moveTarget]);
    assert.equal((await fs.stat(stateFile)).mode & 0o777, 0o600);

    // 重启后仍在：收藏在部署机上，而不是某个浏览器里
    const second = spawn(process.execPath, [require.resolve('../server')], {
      env: { ...process.env, FB_TOKEN: token, PORT: '0', HOST: '127.0.0.1',
        FB_BASE_PATH: '/remote', FB_ROOTS: root, FB_STATE_DIR: path.join(tmp, 'state') },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const secondExited = once(second, 'exit');
    t.after(async () => { second.kill(); await secondExited; });
    const secondLines = readline.createInterface({ input: second.stdout });
    const [secondStartup] = await once(secondLines, 'line');
    const secondUrl = secondStartup.match(/http:\/\/127\.0\.0\.1:\d+\/remote\//)[0];
    res = await fetch(`${secondUrl}api/favorites`, { headers });
    assert.deepEqual((await res.json()).favorites, [dir, moveTarget]);

    // 取消收藏不校验路径：失效的收藏也清得掉
    res = await fav({ path: '/no/such/dir', action: 'remove' }, { headers });
    assert.equal(res.status, 200);
    res = await fav({ path: dir, action: 'remove' }, { headers });
    assert.deepEqual((await res.json()).favorites, [moveTarget]);

    // 上限 50 个：满了之后拒绝新增，已有列表保持不变
    const full = Array.from({ length: 50 }, (_, i) => `/full/${i}`);
    await fs.writeFile(stateFile, JSON.stringify({ favorites: full }));
    res = await fav({ path: dir }, { headers });
    assert.equal(res.status, 400);
    res = await fetch(`${url}api/favorites`, { headers });
    assert.deepEqual((await res.json()).favorites, full);
  });
});

test('rename cannot expose blocked directories', { timeout: 20000 }, async (t) => {
  // 用临时 HOME 启动，使屏蔽名单（~/.ssh、~/Library/Keychains 等）落在测试目录内
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-file-block-')));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const keychains = path.join(home, 'Library', 'Keychains');
  const tcc = path.join(home, 'Library', 'Application Support', 'com.apple.TCC');
  await fs.mkdir(keychains, { recursive: true });
  await fs.writeFile(path.join(keychains, 'login.keychain-db'), 'KEYCHAIN-SECRET');
  await fs.mkdir(tcc, { recursive: true });
  await fs.writeFile(path.join(tcc, 'TCC.db'), 'TCC-SECRET');
  await fs.mkdir(path.join(home, '.ssh'), { recursive: true });
  await fs.writeFile(path.join(home, '.ssh', 'id_rsa'), 'SSH-SECRET');
  const token = 'blocklist-test-credential';
  const child = spawn(process.execPath, [require.resolve('../server')], {
    env: { ...process.env, HOME: home, FB_TOKEN: token, PORT: '0', HOST: '127.0.0.1',
      FB_ROOTS: home, FB_STATE_DIR: path.join(tmp, 'state') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const lines = readline.createInterface({ input: child.stdout });
  const [startup] = await once(lines, 'line');
  const url = startup.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  const headers = { 'X-FB-Token': token, 'Content-Type': 'application/json' };
  const rename = (body) => fetch(`${url}api/rename`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });

  await t.test('blocked descendants stay unreachable before and after a rename attempt', async () => {
    const before = await fetch(`${url}api/list?p=${encodeURIComponent(keychains)}`, { headers });
    assert.equal(before.status, 403);

    // 把含有屏蔽子目录的 Library 整体改名必须被拒
    const res = await rename({ path: path.join(home, 'Library'), name: 'Lib' });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /受保护内容/);

    // 屏蔽目录仍然屏蔽，密钥串内容不得泄漏
    await fs.access(path.join(home, 'Library'));
    const after = await fetch(`${url}api/list?p=${encodeURIComponent(keychains)}`, { headers });
    assert.equal(after.status, 403);
    const download = await fetch(`${url}f?p=${encodeURIComponent(path.join(keychains, 'login.keychain-db'))}`, { headers });
    assert.equal(download.status, 403);
    assert.doesNotMatch(await download.text(), /KEYCHAIN-SECRET/);
  });

  await t.test('case variants of a blocked path cannot be renamed either', async () => {
    // APFS 大小写不敏感：屏蔽名单按绝对路径比较，必须挡住大小写变体
    const variants = [
      path.join(home, 'Library', 'keychains'),      // Keychains 的小写变体
      path.join(home, 'library'),                   // Library 的小写变体
      path.join(home, '.SSH'),                      // .ssh 的大写变体
      path.join(home, 'Library', 'Keychains'),
    ];
    for (const variant of variants) {
      const res = await rename({ path: variant, name: `escaped-${path.basename(variant)}` });
      assert.equal(res.status, 403, `${variant} 应被拒绝`);
    }
    // 屏蔽目录必须原封不动
    await fs.access(path.join(home, 'Library', 'Keychains', 'login.keychain-db'));
    await fs.access(path.join(home, '.ssh', 'id_rsa'));
    assert.deepEqual((await fs.readdir(home)).sort(), ['.ssh', 'Library']);
  });

  await t.test('moving a directory cannot expose blocked directories', async () => {
    // 把含有屏蔽子目录的目录整体搬到别处，会让受保护内容换个路径继续可读，
    // 与改名的屏蔽名单绕过是同一类问题
    const documents = path.join(home, 'Documents');
    await fs.mkdir(documents, { recursive: true });
    const move = (body) => fetch(`${url}api/move`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });

    let res = await move({ paths: [path.join(home, 'Library')], destination: documents });
    assert.equal(res.status, 403, '含有屏蔽子目录的目录不得被搬走');
    await fs.access(path.join(home, 'Library', 'Keychains', 'login.keychain-db'));

    res = await move({
      paths: [path.join(home, 'Library', 'Application Support')],
      destination: documents,
    });
    assert.equal(res.status, 403, '含有 TCC 数据库的目录不得被搬走');

    // 屏蔽目录本身也不可搬走
    res = await move({
      paths: [path.join(home, 'Library', 'Keychains')],
      destination: documents,
    });
    assert.equal(res.status, 403);

    // 搬走之后，钥匙串与 TCC 内容仍然不能通过接口读出
    for (const secretPath of [
      path.join(documents, 'Library', 'Keychains', 'login.keychain-db'),
      path.join(documents, 'Library', 'Application Support', 'com.apple.TCC', 'TCC.db'),
    ]) {
      const download = await fetch(`${url}f?p=${encodeURIComponent(secretPath)}`, { headers });
      assert.notEqual(download.status, 200, secretPath);
      assert.doesNotMatch(await download.text(), /SECRET/);
    }

    // 普通文件搬进 Library 不应被误伤
    const plain = path.join(documents, 'report.txt');
    await fs.writeFile(plain, 'plain');
    res = await move({ paths: [plain], destination: path.join(home, 'Library') });
    assert.equal(res.status, 200, '普通文件应能移入 Library');
    assert.equal(await fs.readFile(path.join(home, 'Library', 'report.txt'), 'utf8'), 'plain');
  });

  await t.test('copying a directory cannot duplicate blocked content', async () => {
    // 复制同样会让受保护内容多出一份可读副本，必须和搬走一样先拒绝
    const documents = path.join(home, 'Documents');
    await fs.mkdir(documents, { recursive: true });
    const copy = (body) => fetch(`${url}api/copy`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });

    let res = await copy({ paths: [path.join(home, 'Library')], destination: documents });
    assert.equal(res.status, 403, '含有屏蔽子目录的目录不得被复制');
    res = await copy({
      paths: [path.join(home, 'Library', 'Application Support')],
      destination: documents,
    });
    assert.equal(res.status, 403, '含有 TCC 数据库的目录不得被复制');
    res = await copy({
      paths: [path.join(home, 'Library', 'Keychains')],
      destination: documents,
    });
    assert.equal(res.status, 403);

    // 复制到屏蔽目录里同样不行
    res = await copy({ paths: [documents], destination: path.join(home, 'Library', 'Keychains') });
    assert.equal(res.status, 403);

    assert.deepEqual((await fs.readdir(documents)).sort(), []);
    await fs.access(path.join(home, 'Library', 'Keychains', 'login.keychain-db'));
  });

  await t.test('deleting a directory cannot destroy blocked content', async () => {
    const del = (body) => fetch(`${url}api/delete`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });

    // 整体删掉含屏蔽子树的目录，会连带毁掉钥匙串与 TCC 数据库，必须先拒绝
    let res = await del({ paths: [path.join(home, 'Library')] });
    assert.equal(res.status, 403, '含有屏蔽子目录的目录不得被删除');
    await fs.access(path.join(home, 'Library', 'Keychains', 'login.keychain-db'));

    for (const target of [
      path.join(home, 'Library', 'Keychains'),
      path.join(home, 'library'),
      path.join(home, '.SSH'),
      home,
    ]) {
      res = await del({ paths: [target] });
      assert.equal(res.status, 403, `${target} 应被拒绝`);
    }
    await fs.access(path.join(home, 'Library', 'Keychains', 'login.keychain-db'));
    await fs.access(path.join(home, '.ssh', 'id_rsa'));
  });
});
