#!/usr/bin/env node
'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { pipeline } = require('stream/promises');

const VERSION = require('../package.json').version;
const DEFAULT_DEPTH = 2;
const MAX_TREE_DEPTH = 8;

// 下游管道提前关闭时（例如 `remote-file ls | head`），写 stdout 会触发 EPIPE。
// 这是正常的管道行为，应当静默结束，而不是打印一段未处理异常的堆栈。
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

function loadLocalEnv() {
  const values = {};
  let source;
  try {
    source = fs.readFileSync(path.join(__dirname, '..', '.env.local'), 'utf8');
  } catch (_) {
    return values;
  }
  source.split(/\r?\n/).forEach((line) => {
    const match = /^\s*(REMOTE_FILE_URL|REMOTE_FILE_TOKEN)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) return;
    let value = match[2];
    if (
      value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  });
  return values;
}

function printHelp() {
  process.stdout.write(`remote-file ${VERSION}

Read-only CLI for a remote-file server.

Usage:
  remote-file [options] ls [path]
  remote-file [options] tree [path]
  remote-file [options] cat <path>
  remote-file [options] upload <local-file-or-folder> <remote-directory>

Options:
  --url <url>       Server URL, or set REMOTE_FILE_URL
  --token <token>   Access token, or set REMOTE_FILE_TOKEN
  --json            Print machine-readable JSON
  --all             Include hidden entries
  --depth <n>       Tree depth (default: ${DEFAULT_DEPTH}, max: ${MAX_TREE_DEPTH})
  -h, --help        Show this help
  -v, --version     Show the version

Examples:
  REMOTE_FILE_URL='https://files.example.com/?k=TOKEN' remote-file ls
  remote-file --url https://files.example.com --token TOKEN ls /Users/me/Documents
  remote-file tree --depth 3 /Users/me/Documents
  remote-file cat /Users/me/Documents/README.md
  remote-file upload ./video.mp4 /Users/simon/Downloads
  remote-file upload ./assets /Users/macbook/Desktop
`);
}

function fail(message, code = 1) {
  process.stderr.write(`remote-file: ${message}\n`);
  process.exitCode = code;
}

function parseArgs(argv) {
  const options = {
    url: '',
    token: '',
    json: false,
    all: false,
    depth: DEFAULT_DEPTH,
  };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (['--url', '--token', '--depth'].includes(arg)) {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error(`${arg} 缺少有效参数`);
      options[arg.slice(2)] = arg === '--depth' ? (/^\d+$/.test(val) ? Number(val) : NaN) : val;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--all') {
      options.all = true;
    } else if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '-v' || arg === '--version') {
      options.version = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数 ${arg}，使用 --help 查看用法`);
    } else {
      positional.push(arg);
    }
  }

  options.command = positional[0] || 'ls';
  if (options.command === 'upload') {
    if (positional.length !== 3) {
      throw new Error('upload 需要本地文件或文件夹、远端目标目录两个参数');
    }
    options.localPath = positional[1];
    options.remotePath = positional[2];
  } else {
    options.path = positional[1] || '';
    if (positional.length > 2) {
      throw new Error('只接受一个远端路径参数');
    }
  }
  return options;
}

function resolveConnection(options) {
  const local = loadLocalEnv();
  const url = options.url || process.env.REMOTE_FILE_URL || local.REMOTE_FILE_URL;
  if (!url) {
    throw new Error('缺少服务器地址，请设置 REMOTE_FILE_URL 或传入 --url');
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    throw new Error('服务器地址无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('服务器地址必须使用 http:// 或 https://');
  }

  const tokenFromUrl = parsed.searchParams.get('k') || '';
  // Do not send a stored credential to a different server selected with --url.
  const token = options.token || tokenFromUrl ||
    ((!options.url || url === process.env.REMOTE_FILE_URL) && process.env.REMOTE_FILE_TOKEN) ||
    (url === local.REMOTE_FILE_URL && local.REMOTE_FILE_TOKEN);
  if (!token) {
    throw new Error('缺少访问令牌，请设置 REMOTE_FILE_TOKEN 或传入 --token');
  }

  const basePath = parsed.pathname.replace(/\/+$/, '');
  return { origin: parsed.origin, basePath, token };
}

function requestUrl(connection, pathname, searchParams = {}) {
  const query = new URLSearchParams(searchParams);
  return new URL(`${connection.origin}${connection.basePath}${pathname}?${query}`);
}

function request(connection, pathname, searchParams = {}) {
  const url = requestUrl(connection, pathname, searchParams);
  const transport = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.get(url, { headers: { 'X-FB-Token': connection.token } }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        readText(res).then((body) => {
          let detail = body.trim();
          try { detail = JSON.parse(body).error || detail; } catch (_) {}
          reject(new Error(`HTTP ${res.statusCode} ${detail || res.statusMessage || '请求失败'}`));
        }).catch(reject);
        return;
      }
      resolve(res);
    });
    req.setTimeout(30000, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

function post(connection, pathname, searchParams = {}, headers = {}, body = null) {
  const url = requestUrl(connection, pathname, searchParams);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(url, {
      method: 'POST',
      headers: { 'X-FB-Token': connection.token, ...headers },
    }, (res) => {
      readText(res).then((text) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let detail = text.trim();
          try { detail = JSON.parse(text).error || detail; } catch (_) {}
          reject(new Error(`HTTP ${res.statusCode} ${detail || res.statusMessage || '请求失败'}`));
          return;
        }
        resolve({ statusCode: res.statusCode, text });
      }).catch(reject);
    });
    req.setTimeout(30 * 60 * 1000, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body) {
      body.on('error', (error) => req.destroy(error));
      body.pipe(req);
    } else {
      req.end();
    }
  });
}

async function readText(response) {
  let text = '';
  response.setEncoding('utf8');
  for await (const chunk of response) text += chunk;
  return text;
}

async function listDirectory(connection, remotePath) {
  const response = await request(connection, '/api/list', remotePath ? { p: remotePath } : {});
  const body = await readText(response);
  try {
    return JSON.parse(body);
  } catch (_) {
    throw new Error('服务器返回了无效 JSON');
  }
}

function fmtSize(bytes) {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / (1024 ** index);
  return `${index === 0 ? value : value.toFixed(value >= 10 ? 0 : 1)} ${units[index]}`;
}

function fmtTime(ms) {
  if (!ms) return '-';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toISOString().replace('T', ' ').slice(0, 16);
}

function visibleEntries(entries, includeHidden) {
  return includeHidden ? entries : entries.filter((entry) => !entry.hidden && !entry.name.startsWith('.'));
}

function printList(data, options, prefix = '') {
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ...data, entries: visibleEntries(data.entries, options.all) }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${data.path}\n`);
  for (const entry of visibleEntries(data.entries || [], options.all)) {
    const type = entry.isDir ? 'd' : 'f';
    const size = entry.isDir ? '-' : fmtSize(entry.size);
    const time = fmtTime(entry.mtime);
    process.stdout.write(`${prefix}${type}  ${size.padStart(8)}  ${time}  ${entry.name}\n`);
  }
}

async function printTree(connection, remotePath, options) {
  const root = await listDirectory(connection, remotePath);
  if (!options.json) process.stdout.write(`${root.path}\n`);
  async function walk(data, prefix, depth) {
    const entries = depth === 0 ? [] : visibleEntries(data.entries || [], options.all);
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const last = index === entries.length - 1;
      if (!options.json) process.stdout.write(`${prefix}${last ? '└── ' : '├── '}${entry.isDir ? `${entry.name}/` : entry.name}\n`);
      if (entry.isDir && depth > 1) {
        try {
          const child = await listDirectory(connection, entry.path);
          const children = await walk(child, `${prefix}${last ? '    ' : '│   '}`, depth - 1);
          if (options.json) entry.entries = children;
        } catch (error) {
          process.stderr.write(`remote-file: 无法读取 ${entry.path}：${error.message}\n`);
          process.exitCode = 1;
        }
      }
    }
    return entries;
  }
  const entries = await walk(root, '', options.depth);
  if (options.json) process.stdout.write(`${JSON.stringify({ ...root, entries }, null, 2)}\n`);
}

async function printCat(connection, remotePath, options) {
  if (!remotePath) throw new Error('cat 需要一个远端文件路径');
  const response = await request(connection, '/f', { p: remotePath });
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ path: remotePath, content: await readText(response) })}\n`);
  } else {
    await pipeline(response, process.stdout);
  }
}

function parseJSON(text, message) {
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new Error(message);
  }
}

function joinRemote(base, name) {
  return base ? path.posix.join(base, name) : name;
}

async function makeRemoteDirectory(connection, remotePath) {
  const result = await post(connection, '/api/mkdir', { p: remotePath }, { 'Content-Length': '0' });
  return parseJSON(result.text, '服务器返回了无效 JSON');
}

async function uploadFile(connection, localPath, remotePath) {
  const stat = await fs.promises.lstat(localPath);
  if (!stat.isFile()) {
    if (stat.isSymbolicLink()) throw new Error(`不支持上传符号链接：${localPath}`);
    throw new Error(`不是普通文件：${localPath}`);
  }
  const input = fs.createReadStream(localPath);
  const result = await post(
    connection,
    '/api/upload',
    { p: remotePath },
    { 'Content-Length': String(stat.size) },
    input,
  );
  return parseJSON(result.text, '服务器返回了无效 JSON');
}

async function uploadDirectory(connection, localPath, remotePath, results) {
  await makeRemoteDirectory(connection, remotePath);
  const entries = await fs.promises.readdir(localPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  for (const entry of entries) {
    const childLocal = path.join(localPath, entry.name);
    const childRemote = joinRemote(remotePath, entry.name);
    if (entry.isDirectory()) {
      await uploadDirectory(connection, childLocal, childRemote, results);
    } else if (entry.isFile()) {
      const uploaded = await uploadFile(connection, childLocal, childRemote);
      results.push({ localPath: childLocal, ...uploaded });
    } else {
      throw new Error(`不支持上传特殊文件或符号链接：${childLocal}`);
    }
  }
}

async function uploadSource(connection, localInput, remoteDirectory, options) {
  const localPath = path.resolve(localInput);
  const stat = await fs.promises.lstat(localPath);
  if (stat.isSymbolicLink()) throw new Error(`不支持上传符号链接：${localInput}`);
  await makeRemoteDirectory(connection, remoteDirectory);

  const results = [];
  if (stat.isFile()) {
    const uploaded = await uploadFile(connection, localPath, joinRemote(remoteDirectory, path.basename(localPath)));
    results.push({ localPath, ...uploaded });
  } else if (stat.isDirectory()) {
    await uploadDirectory(connection, localPath, joinRemote(remoteDirectory, path.basename(localPath)), results);
  } else {
    throw new Error(`不支持上传该类型：${localInput}`);
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ source: localPath, target: remoteDirectory, files: results }, null, 2)}\n`);
  } else {
    for (const result of results) {
      process.stdout.write(`uploaded ${result.localPath} -> ${result.path} (${fmtSize(result.size)})\n`);
    }
    process.stdout.write(`完成：${results.length} 个文件\n`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return printHelp();
  if (options.version) return process.stdout.write(`${VERSION}\n`);
  if (!['ls', 'tree', 'cat', 'upload'].includes(options.command)) {
    throw new Error(`未知命令 ${options.command}，使用 --help 查看用法`);
  }
  if (!Number.isInteger(options.depth) || options.depth < 0 || options.depth > MAX_TREE_DEPTH) {
    throw new Error(`--depth 必须是 0 到 ${MAX_TREE_DEPTH} 之间的整数`);
  }

  const connection = resolveConnection(options);
  if (options.command === 'ls') {
    const data = await listDirectory(connection, options.path);
    printList(data, options);
  } else if (options.command === 'tree') {
    await printTree(connection, options.path, options);
  } else if (options.command === 'cat') {
    await printCat(connection, options.path, options);
  } else {
    await uploadSource(connection, options.localPath, options.remotePath, options);
  }
}

main().catch((error) => {
  // 流式输出（cat）时管道被关闭，同样按正常结束处理
  if (error && error.code === 'EPIPE') process.exit(0);
  fail(error.message);
});
