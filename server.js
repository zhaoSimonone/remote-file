#!/usr/bin/env node
'use strict';
/**
 * Web File Browser
 * - 文件浏览为只读，另提供受保护的重命名、创建目录和移动接口
 * - 目录树 + 面包屑 + 文件预览（图片/视频/音频/文本/PDF）
 * - 视频走 HTTP Range，支持拖动进度条
 * - 令牌鉴权 + 路径白名单 + 敏感目录屏蔽
 */
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const APP_DIR = __dirname;
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '127.0.0.1';
const STATE_DIR = process.env.FB_STATE_DIR || path.join(os.homedir(), '.filbrowser');
const TOKEN_FILE = path.join(STATE_DIR, 'token');
const FAVORITES_FILE = process.env.FB_FAVORITES_FILE || path.join(STATE_DIR, 'favorites.json');
const FAVORITES_MAX = 50;
// 反代到子路径时使用，例如 FB_BASE_PATH=/remote
const BASE_PATH = ('/' + (process.env.FB_BASE_PATH || '').replace(/^\/+|\/+$/g, '')).replace(/\/$/, '') || '';
// 单次上传的大小上限，避免公网服务被写满磁盘（默认 2 GiB）
const MAX_UPLOAD_BYTES = (() => {
  const fallback = 2 * 1024 * 1024 * 1024;
  const raw = process.env.FB_MAX_UPLOAD_BYTES;
  if (!raw) return fallback;
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1) {
    // 配置写错时回退到默认值，而不是静默降成 1 字节
    console.warn(`[fb] FB_MAX_UPLOAD_BYTES="${raw}" 无效，回退到默认 2 GiB`);
    return fallback;
  }
  return parsed;
})();
// 单次解压后的总大小上限，避免压缩炸弹把磁盘写满（默认 2 GiB）
const MAX_EXTRACT_BYTES = (() => {
  const fallback = 2 * 1024 * 1024 * 1024;
  const raw = process.env.FB_MAX_EXTRACT_BYTES;
  if (!raw) return fallback;
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1) {
    console.warn(`[fb] FB_MAX_EXTRACT_BYTES="${raw}" 无效，回退到默认 2 GiB`);
    return fallback;
  }
  return parsed;
})();
// 单个压缩包最多包含的条目数
const ZIP_MAX_ENTRIES = 20000;

// 令牌为可变状态：启动时读取，运行期可更新并落盘
let TOKEN = '';
const TOKEN_ALIASES = [...new Set(
  String(process.env.FB_TOKEN_ALIASES || '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => /^[A-Za-z0-9._~+/-]{1,256}$/.test(value)),
)];

function writeToken(t) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
}

function readOrCreateToken() {
  if (process.env.FB_TOKEN) return process.env.FB_TOKEN;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  } catch (_) {}
  const t = crypto.randomBytes(18).toString('base64url');
  try { writeToken(t); } catch (_) {}
  return t;
}
TOKEN = readOrCreateToken();

const HOME = os.homedir();
const defaultRoots = [HOME, '/Volumes'];
const ROOTS = (process.env.FB_ROOTS ? process.env.FB_ROOTS.split(':').filter(Boolean) : defaultRoots)
  .map((p) => path.resolve(p))
  .filter((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });

const BLOCKED = [
  STATE_DIR,
  path.join(HOME, '.ssh'),
  path.join(HOME, '.aws'),
  path.join(HOME, '.gnupg'),
  path.join(HOME, '.kube'),
  path.join(HOME, '.docker'),
  path.join(HOME, '.minimax'),
  path.join(HOME, '.config'),
  path.join(HOME, '.password-store'),
  path.join(HOME, 'Library', 'Keychains'),
  path.join(HOME, 'Library', 'Application Support', 'com.apple.TCC'),
  '/etc',
  '/private/var/db',
  '/System',
  '/private/etc',
].map((p) => path.resolve(p));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8', '.sh': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8', '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8', '.jsx': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8', '.rs': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8', '.c': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8', '.cpp': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8', '.sql': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8', '.toml': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.heic': 'image/heic',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv', '.ts': 'video/mp2t', '.3gp': 'video/3gpp',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.tar': 'application/x-tar',
  '.gz': 'application/gzip', '.bz2': 'application/x-bzip2',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const mimeOf = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';

function isUnder(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isBlocked(p) {
  return BLOCKED.some((b) => isUnder(p, b)) ||
    p.split(path.sep).some((part) => /^(?:\.env(?:\..*)?|\.git)$|\.(?:pem|key)$/i.test(part));
}

/**
 * 判断 p 的子树里是否存在被屏蔽的路径。
 * 改名会让整个子树换到新的绝对路径，屏蔽目录（如 ~/Library/Keychains）可能因此脱离屏蔽范围，
 * 因此含有屏蔽子目录的目录不允许改名。
 */
function containsBlocked(p) {
  return BLOCKED.some((b) => isUnder(b, p));
}

const START_DIR = ROOTS.some((r) => isUnder(HOME, r)) && !isBlocked(HOME)
  ? HOME : ROOTS.find((r) => !isBlocked(r));

/**
 * 解析并校验用户传入的路径：必须落在允许的根目录内，且不在屏蔽目录中。
 * 异步实现：macOS TCC 可能在受保护目录上无限期阻塞，同步调用会冻结整个事件循环。
 */
async function resolveSafe(input) {
  if (!input || typeof input !== 'string') return null;
  let p = input;
  if (!path.isAbsolute(p)) p = path.join(HOME, p);
  p = path.resolve(p);
  if (!ROOTS.some((r) => isUnder(p, r)) || isBlocked(p)) return null;
  // 跟随符号链接后再校验，防止软链逃逸
  let real;
  try {
    real = await withTimeout(fsp.realpath(p), 8000, '解析路径');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') throw Object.assign(new Error('权限受限'), { code: 403 });
    if (e.code === 504) throw e;
    throw Object.assign(new Error('路径不存在或不可读'), { code: 404 });
  }
  if (!ROOTS.some((r) => isUnder(real, r))) return null;
  return isBlocked(real) ? null : real;
}

async function visibleChild(full, dirent) {
  if (isBlocked(full)) return false;
  if (!dirent.isSymbolicLink()) return true;
  try { return Boolean(await resolveSafe(full)); } catch (_) { return false; }
}

/** 给文件系统操作加超时，避免单点阻塞拖垮整个服务。 */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(label + ' 超时'), { code: 504 })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function requestCredentials(req, urlObj) {
  const credentials = [];
  const q = urlObj.searchParams.get('k');
  if (q) credentials.push(q);
  const h = req.headers['x-fb-token'];
  if (typeof h === 'string' && h) credentials.push(h);
  const cookie = req.headers.cookie || '';
  const m = /(?:^|;\s*)fbk=([^;]+)/.exec(cookie);
  if (m) {
    try { credentials.push(decodeURIComponent(m[1])); } catch (_) {}
  }
  return credentials;
}

function safeTokenEqual(value, expected) {
  const actual = Buffer.from(value);
  const target = Buffer.from(expected);
  return actual.length === target.length && crypto.timingSafeEqual(actual, target);
}

function tokenOk(req, urlObj) {
  return requestCredentials(req, urlObj)
    .some((credential) => [TOKEN, ...TOKEN_ALIASES].some((candidate) => safeTokenEqual(credential, candidate)));
}

/**
 * 判断凭据是否显式提供且有效（请求头或查询参数），而非仅来自 Cookie。
 * Cookie 会被浏览器自动带上，跨站表单即可触发写操作；
 * 写操作必须显式携带有效令牌，避免 CSRF 形态。
 */
function hasExplicitCredential(req, urlObj) {
  const explicit = [req.headers['x-fb-token'], urlObj.searchParams.get('k')]
    .filter((value) => typeof value === 'string' && value);
  return explicit.some((credential) =>
    [TOKEN, ...TOKEN_ALIASES].some((candidate) => safeTokenEqual(credential, candidate)));
}

function authorizedCredential(req, urlObj) {
  return requestCredentials(req, urlObj)
    .find((credential) => [TOKEN, ...TOKEN_ALIASES].some((candidate) => safeTokenEqual(credential, candidate))) || '';
}

function classify(name) {
  const ext = path.extname(name).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.heic', '.avif'].includes(ext)) return 'image';
  if (['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.mpg', '.mpeg', '.wmv', '.flv', '.ts', '.3gp'].includes(ext)) return 'video';
  if (['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg'].includes(ext)) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (['.zip', '.tar', '.gz', '.bz2', '.rar', '.7z', '.dmg', '.pkg', '.app'].includes(ext)) return 'archive';
  if (['.js', '.mjs', '.ts', '.tsx', '.jsx', '.json', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.swift', '.sql', '.sh', '.css', '.html', '.xml', '.yml', '.yaml', '.toml', '.ini'].includes(ext)) return 'code';
  if (['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.pages', '.numbers', '.key'].includes(ext)) return 'doc';
  if (MIME[ext] && MIME[ext].startsWith('text/')) return 'text';
  return 'file';
}

async function listDir(dir) {
  const dirents = await withTimeout(fsp.readdir(dir, { withFileTypes: true }), 15000, '读取目录');
  const entries = [];
  for (const d of dirents) {
    const full = path.join(dir, d.name);
    if (!await visibleChild(full, d)) continue;
    let isDir = d.isDirectory();
    let size = 0;
    let mtime = null;
    try {
      const st = await withTimeout(fsp.lstat(full), 8000, '读取属性');
      size = st.size;
      mtime = st.mtimeMs;
      if (d.isSymbolicLink()) {
        try {
          const rst = await withTimeout(fsp.stat(full), 8000, '读取属性');
          isDir = rst.isDirectory();
          size = rst.size;
        } catch (_) {}
      }
    } catch (_) {}
    entries.push({
      name: d.name,
      path: full,
      isDir,
      size,
      mtime,
      kind: isDir ? 'dir' : classify(d.name),
      hidden: d.name.startsWith('.'),
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const ah = a.hidden, bh = b.hidden;
    if (ah !== bh) return ah ? 1 : -1;
    return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  });
  return entries;
}

function parentOf(p) {
  const par = path.dirname(p);
  if (!ROOTS.some((r) => isUnder(par, r))) return null;
  if (isBlocked(par)) return null;
  return par;
}

function normalizePathInput(input) {
  if (!input || typeof input !== 'string') return null;
  return path.resolve(path.isAbsolute(input) ? input : path.join(HOME, input));
}

async function resolveSafeCreationPath(input) {
  const target = normalizePathInput(input);
  if (!target || !ROOTS.some((r) => isUnder(target, r)) || isBlocked(target)) return null;

  let existing = target;
  while (true) {
    try {
      await withTimeout(fsp.lstat(existing), 8000, '检查目录');
      break;
    } catch (e) {
      if (e.code === 'ENOENT') {
        const next = path.dirname(existing);
        if (next === existing) return null;
        existing = next;
        continue;
      }
      if (e.code === 504) throw e;
      if (e.code === 'EACCES' || e.code === 'EPERM') {
        throw Object.assign(new Error('权限受限'), { code: 403 });
      }
      throw Object.assign(new Error('路径不可用'), { code: 404 });
    }
  }

  const existingStat = await withTimeout(fsp.lstat(existing), 8000, '检查目录');
  if (!existingStat.isDirectory()) return null;
  const safeExisting = await resolveSafe(existing);
  if (!safeExisting || safeExisting !== existing) return null;
  return target;
}

async function resolveUploadTarget(input) {
  const target = normalizePathInput(input);
  if (!target || target === path.parse(target).root) return null;
  if (!ROOTS.some((r) => isUnder(target, r)) || isBlocked(target)) return null;

  const parent = path.dirname(target);
  const safeParent = await resolveSafe(parent);
  if (!safeParent || safeParent !== parent) return null;

  let existing = null;
  try {
    existing = await withTimeout(fsp.lstat(target), 8000, '检查目标');
  } catch (e) {
    if (e.code === 504) throw e;
    if (e.code !== 'ENOENT') {
      if (e.code === 'EACCES' || e.code === 'EPERM') {
        throw Object.assign(new Error('权限受限'), { code: 403 });
      }
      throw Object.assign(new Error('无法检查目标路径'), { code: 403 });
    }
  }
  return { target, parent, existing };
}

async function resolveSafeEntry(input) {
  const target = normalizePathInput(input);
  if (!target || !ROOTS.some((r) => isUnder(target, r)) || isBlocked(target)) {
    throw Object.assign(new Error('路径不在允许范围内'), { code: 403 });
  }

  let stat;
  try {
    stat = await withTimeout(fsp.lstat(target), 8000, '读取属性');
  } catch (e) {
    if (e.code === 504) throw e;
    if (e.code === 'ENOENT') {
      throw Object.assign(new Error('文件或文件夹不存在'), { code: 404 });
    }
    if (e.code === 'EACCES' || e.code === 'EPERM') {
      throw Object.assign(new Error('权限受限'), { code: 403 });
    }
    throw Object.assign(new Error('无法读取路径'), { code: 403 });
  }
  if (stat.isSymbolicLink()) {
    throw Object.assign(new Error('不支持操作符号链接'), { code: 400 });
  }

  const safeTarget = await resolveSafe(target);
  if (!safeTarget || safeTarget !== target) {
    throw Object.assign(new Error('路径不在允许范围内'), { code: 403 });
  }
  return { path: target, stat };
}

/* ---------- 同名冲突：自动加 -V1、-V2 后缀 ---------- */
/* 落点必须既在允许的根目录内，又不在屏蔽名单里，也不是屏蔽目录的祖先 */
const isWritableTarget = (p) =>
  ROOTS.some((r) => isUnder(p, r)) && !isBlocked(p) && !containsBlocked(p);

/* 后缀插在扩展名之前，文件夹没有扩展名就直接追加 */
function versionedName(name, n, isDir) {
  const ext = isDir ? '' : path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const suffix = `-V${n}${ext}`;
  const chars = Array.from(stem);
  // 名称本身已接近 255 字节时截断主干，避免生成根本创建不了的文件名
  while (chars.length && Buffer.byteLength(chars.join('') + suffix, 'utf8') > 255) chars.pop();
  return chars.join('') + suffix;
}

async function pathExists(p) {
  try {
    await withTimeout(fsp.lstat(p), 8000, '检查目标');
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    if (e.code === 504) throw e;
    throw Object.assign(new Error('无法检查目标路径'), { code: 403 });
  }
}

/* reserved 里是本次请求已经占用的落点，避免同一批条目互相撞名 */
async function findFreeName(dir, name, isDir, reserved) {
  for (let n = 1; n <= 999; n += 1) {
    const candidate = versionedName(name, n, isDir);
    if (reserved && reserved.has(path.join(dir, candidate))) continue;
    if (!await pathExists(path.join(dir, candidate))) return candidate;
  }
  throw Object.assign(new Error('同名条目过多，无法生成新名称'), { code: 409 });
}

/* 目标名在检查之后可能被别人占用：文件用 link 独占创建（已存在会 EEXIST），
   目录没有独占创建的手段，只能靠 rename */
async function placeExclusive(from, to, isDir, label) {
  if (isDir) {
    await withTimeout(fsp.rename(from, to), 15000, label);
    return;
  }
  let linked = false;
  try {
    await withTimeout(fsp.link(from, to), 15000, label);
    linked = true;
  } catch (err) {
    // 文件系统不支持硬链接时退回 rename
    if (!['EPERM', 'EXDEV', 'ENOTSUP', 'EMLINK'].includes(err.code)) throw err;
  }
  if (!linked) {
    await withTimeout(fsp.rename(from, to), 15000, label);
    return;
  }
  try {
    await withTimeout(fsp.unlink(from), 15000, label);
  } catch (e) {
    await fsp.unlink(to).catch(() => {});
    throw e;
  }
}

async function handleMkdir(urlObj, res) {
  const input = urlObj.searchParams.get('p');
  if (!input) return sendJSON(res, 400, { error: '缺少目标目录路径' });

  let target;
  try {
    target = await resolveSafeCreationPath(input);
  } catch (e) {
    return sendJSON(res, e.code || 500, { error: e.message });
  }
  if (!target) return sendJSON(res, 403, { error: '目标目录不在允许范围内' });

  try {
    const existing = await withTimeout(fsp.lstat(target), 8000, '检查目录');
    if (existing.isSymbolicLink()) {
      return sendJSON(res, 400, { error: '不支持写入符号链接目录' });
    }
    if (!existing.isDirectory()) {
      return sendJSON(res, 409, { error: '目标路径不是目录' });
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      return sendJSON(res, e.code === 504 ? 504 : 403, {
        error: e.code === 504 ? e.message : '无法检查目标目录',
      });
    }
    try {
      await withTimeout(fsp.mkdir(target, { recursive: true, mode: 0o755 }), 15000, '创建目录');
    } catch (createError) {
      if (createError.code === 'EEXIST') {
        return sendJSON(res, 409, { error: '目标路径不是目录' });
      }
      return sendJSON(res, createError.code === 504 ? 504 : 403, {
        error: createError.code === 504 ? createError.message : '创建目录失败',
      });
    }
  }

  let safeTarget;
  try {
    safeTarget = await resolveSafe(target);
  } catch (e) {
    return sendJSON(res, e.code || 500, { error: e.message });
  }
  if (!safeTarget || safeTarget !== target) {
    return sendJSON(res, 403, { error: '目标目录不在允许范围内' });
  }
  return sendJSON(res, 200, { ok: true, path: target });
}

async function handleMove(req, res) {
  // 与 /api/rename、/api/token 保持一致：只接受 application/json，
  // 挡住跨站"简单请求"形态的 CSRF
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    return sendJSON(res, 415, { error: '只接受 application/json' });
  }
  let body;
  try {
    body = await readJSONBody(req, 16 * 1024);
  } catch (e) {
    return sendJSON(res, e.code || 400, { error: e.message });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  const rawPaths = Array.isArray(body.paths)
    ? body.paths
    : typeof body.path === 'string' ? [body.path] : [];
  const destinationInput = typeof body.destination === 'string' ? body.destination : '';
  if (!rawPaths.length || rawPaths.some((item) => typeof item !== 'string') || !destinationInput) {
    return sendJSON(res, 400, { error: '缺少待移动路径或目标目录' });
  }
  if (rawPaths.length > 100) {
    return sendJSON(res, 400, { error: '一次最多移动 100 个条目' });
  }

  const uniqueInputs = [...new Set(rawPaths)];
  if (uniqueInputs.length !== rawPaths.length) {
    return sendJSON(res, 400, { error: '待移动路径不能重复' });
  }

  let destination;
  try {
    destination = await resolveSafeEntry(destinationInput);
  } catch (e) {
    return sendJSON(res, e.code || 500, { error: e.message });
  }
  if (!destination.stat.isDirectory()) {
    return sendJSON(res, 400, { error: '目标路径不是目录' });
  }

  const sources = [];
  try {
    for (const input of uniqueInputs) sources.push(await resolveSafeEntry(input));
  } catch (e) {
    return sendJSON(res, e.code || 500, { error: e.message });
  }

  if (sources.some(({ path: source }) => ROOTS.includes(source))) {
    return sendJSON(res, 403, { error: '不能移动允许的根目录' });
  }
  // 整体搬走含有屏蔽子目录的目录，会让受保护内容换一个绝对路径继续暴露：
  // 把 ~/Library 搬到 ~/Documents 后，原先被屏蔽的 ~/Library/Keychains
  // 就变成了 ~/Documents/Library/Keychains，可以被直接读出。
  // 这与改名的屏蔽名单绕过是同一类问题，移动接口必须沿用同一把尺子。
  for (const { path: source } of sources) {
    if (containsBlocked(source)) {
      return sendJSON(res, 403, { error: '该目录包含受保护内容，不支持移动' });
    }
  }
  for (let i = 0; i < sources.length; i += 1) {
    for (let j = i + 1; j < sources.length; j += 1) {
      if (sources[i].stat.isDirectory() && isUnder(sources[j].path, sources[i].path)) {
        return sendJSON(res, 400, { error: '待移动目录不能包含另一个待移动条目' });
      }
      if (sources[j].stat.isDirectory() && isUnder(sources[i].path, sources[j].path)) {
        return sendJSON(res, 400, { error: '待移动目录不能包含另一个待移动条目' });
      }
    }
  }

  const moves = [];
  const targets = new Set();
  for (const source of sources) {
    if (source.stat.isDirectory() && isUnder(destination.path, source.path)) {
      return sendJSON(res, 400, { error: '不能把文件夹移动到自身或其子目录中' });
    }
    const target = path.join(destination.path, path.basename(source.path));
    // 落点本身不能是屏蔽路径，也不能是屏蔽目录的祖先目录，
    // 否则搬过去之后受保护内容就换了个位置继续暴露
    if (!ROOTS.some((r) => isUnder(target, r)) || isBlocked(target) || containsBlocked(target)) {
      return sendJSON(res, 403, { error: '目标路径不在允许范围内' });
    }
    if (targets.has(target)) {
      return sendJSON(res, 409, { error: '移动目标名称重复' });
    }
    targets.add(target);
    try {
      await withTimeout(fsp.lstat(target), 8000, '检查目标');
      return sendJSON(res, 409, { error: `目标已存在：${path.basename(target)}` });
    } catch (e) {
      if (e.code === 504) return sendJSON(res, 504, { error: e.message });
      if (e.code !== 'ENOENT') return sendJSON(res, 403, { error: '无法检查移动目标' });
    }
    moves.push({ source: source.path, target, isDir: source.stat.isDirectory() });
  }

  const moved = [];
  try {
    for (const item of moves) {
      if (item.isDir) {
        await withTimeout(fsp.rename(item.source, item.target), 15000, '移动');
      } else {
        // 先用 link 独占创建目标（目标已存在会 EEXIST），再删除源。
        // 直接 rename 会静默覆盖同名文件，与"不覆盖同名目标"的约定不符
        let linked = false;
        try {
          await withTimeout(fsp.link(item.source, item.target), 15000, '移动');
          linked = true;
        } catch (err) {
          // 文件系统不支持硬链接时退回 rename
          if (!['EPERM', 'EXDEV', 'ENOTSUP', 'EMLINK'].includes(err.code)) throw err;
        }
        if (linked) {
          try {
            await withTimeout(fsp.unlink(item.source), 15000, '移动');
          } catch (err) {
            await fsp.unlink(item.target).catch(() => {});  // 回滚，避免留下两份
            throw err;
          }
        } else {
          await withTimeout(fsp.rename(item.source, item.target), 15000, '移动');
        }
      }
      moved.push({ source: item.source, target: item.target });
    }
  } catch (e) {
    if (e.code === 'EEXIST' || e.code === 'ENOTEMPTY') {
      return sendJSON(res, 409, { error: '目标位置已存在同名文件或文件夹', moved });
    }
    return sendJSON(res, e.code === 504 ? 504 : 500, {
      error: e.code === 504 ? e.message : '移动失败：' + e.message,
      moved,
    });
  }

  return sendJSON(res, 200, { ok: true, destination: destination.path, moved });
}

/* 复制不动源文件，但会把内容落到新的绝对路径上，所以沿用移动接口的护栏：
   含屏蔽子树的目录、符号链接、嵌套选择一律先拒绝，再动磁盘。
   与移动的差别是源必须保留：先复制到同目录的临时名，成功后再改名，
   中途失败不会留下半截文件，目标名也不会提前出现。
   目标已存在时不覆盖，自动换成 xxx-V1、xxx-V2 这样的新名字。 */
async function handleCopy(req, res) {
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    return sendJSON(res, 415, { error: '只接受 application/json' });
  }
  let body;
  try {
    body = await readJSONBody(req, 16 * 1024);
  } catch (e) {
    return sendJSON(res, e.code || 400, { error: e.message });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  const rawPaths = Array.isArray(body.paths)
    ? body.paths
    : typeof body.path === 'string' ? [body.path] : [];
  const destinationInput = typeof body.destination === 'string' ? body.destination : '';
  if (!rawPaths.length || rawPaths.some((item) => typeof item !== 'string') || !destinationInput) {
    return sendJSON(res, 400, { error: '缺少待复制路径或目标目录' });
  }
  if (rawPaths.length > 100) {
    return sendJSON(res, 400, { error: '一次最多复制 100 个条目' });
  }

  const uniqueInputs = [...new Set(rawPaths)];
  if (uniqueInputs.length !== rawPaths.length) {
    return sendJSON(res, 400, { error: '待复制路径不能重复' });
  }

  let destination;
  try {
    destination = await resolveSafeEntry(destinationInput);
  } catch (e) {
    return sendJSON(res, e.code || 500, { error: e.message });
  }
  if (!destination.stat.isDirectory()) {
    return sendJSON(res, 400, { error: '目标路径不是目录' });
  }

  const sources = [];
  try {
    for (const input of uniqueInputs) sources.push(await resolveSafeEntry(input));
  } catch (e) {
    return sendJSON(res, e.code || 500, { error: e.message });
  }

  if (sources.some(({ path: source }) => ROOTS.includes(source))) {
    return sendJSON(res, 403, { error: '不能复制允许的根目录' });
  }
  // 复制会让受保护内容多出一份可读副本，和搬走是同一类绕过
  for (const { path: source } of sources) {
    if (containsBlocked(source)) {
      return sendJSON(res, 403, { error: '该目录包含受保护内容，不支持复制' });
    }
  }
  for (let i = 0; i < sources.length; i += 1) {
    for (let j = i + 1; j < sources.length; j += 1) {
      if (sources[i].stat.isDirectory() && isUnder(sources[j].path, sources[i].path)) {
        return sendJSON(res, 400, { error: '待复制目录不能包含另一个待复制条目' });
      }
      if (sources[j].stat.isDirectory() && isUnder(sources[i].path, sources[j].path)) {
        return sendJSON(res, 400, { error: '待复制目录不能包含另一个待复制条目' });
      }
    }
  }

  const copies = [];
  const reserved = new Set();
  try {
    for (const source of sources) {
      if (source.stat.isDirectory() && isUnder(destination.path, source.path)) {
        return sendJSON(res, 400, { error: '不能把文件夹复制到自身或其子目录中' });
      }
      const isDir = source.stat.isDirectory();
      const name = path.basename(source.path);
      // 先按原名把关：原名落在屏蔽范围内就直接拒绝，不能靠加后缀把受保护内容复制出来
      let target = path.join(destination.path, name);
      if (!isWritableTarget(target)) {
        return sendJSON(res, 403, { error: '目标路径不在允许范围内' });
      }
      if (reserved.has(target) || await pathExists(target)) {
        target = path.join(destination.path, await findFreeName(destination.path, name, isDir, reserved));
        if (!isWritableTarget(target)) {
          return sendJSON(res, 403, { error: '目标路径不在允许范围内' });
        }
      }
      reserved.add(target);
      copies.push({ source: source.path, target, isDir });
    }
  } catch (e) {
    return sendJSON(res, Number.isInteger(e.code) ? e.code : 500, { error: e.message });
  }

  const copied = [];
  for (const item of copies) {
    const staging = path.join(
      path.dirname(item.target),
      `.fb-copy-${process.pid}-${Date.now()}-${path.basename(item.target)}`
    );
    let copying;
    try {
      copying = fsp.cp(item.source, staging, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
      });
      await withTimeout(copying, 300000, '复制');
      await placeExclusive(staging, item.target, item.isDir, '复制');
      copied.push({ source: item.source, target: item.target });
    } catch (e) {
      // 超时后 cp 可能还在后台写，等它结束再清理，否则会删掉写了一半的目录
      Promise.resolve(copying).catch(() => {})
        .then(() => fsp.rm(staging, { recursive: true, force: true }))
        .catch(() => {});
      if (e.code === 'EEXIST' || e.code === 'ENOTEMPTY') {
        return sendJSON(res, 409, { error: '目标位置已存在同名文件或文件夹', copied });
      }
      return sendJSON(res, e.code === 504 ? 504 : 500, {
        error: e.code === 504 ? e.message : '复制失败：' + e.message,
        copied,
      });
    }
  }

  return sendJSON(res, 200, { ok: true, destination: destination.path, copied });
}

/* 删除是永久性的，没有回收站可还原，因此沿用移动接口的全部护栏：
   根目录、含屏蔽子树的目录、符号链接、嵌套选择一律先拒绝，再动磁盘。 */
async function handleDelete(req, res) {
  // 与 /api/rename、/api/move 保持一致：只接受 application/json，
  // 挡住跨站"简单请求"形态的 CSRF
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    return sendJSON(res, 415, { error: '只接受 application/json' });
  }
  let body;
  try {
    body = await readJSONBody(req, 16 * 1024);
  } catch (e) {
    return sendJSON(res, e.code || 400, { error: e.message });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  const rawPaths = Array.isArray(body.paths)
    ? body.paths
    : typeof body.path === 'string' ? [body.path] : [];
  if (!rawPaths.length || rawPaths.some((item) => typeof item !== 'string')) {
    return sendJSON(res, 400, { error: '缺少待删除路径' });
  }
  if (rawPaths.length > 100) {
    return sendJSON(res, 400, { error: '一次最多删除 100 个条目' });
  }

  const uniqueInputs = [...new Set(rawPaths)];
  if (uniqueInputs.length !== rawPaths.length) {
    return sendJSON(res, 400, { error: '待删除路径不能重复' });
  }

  const targets = [];
  try {
    for (const input of uniqueInputs) targets.push(await resolveSafeEntry(input));
  } catch (e) {
    return sendJSON(res, e.code || 500, { error: e.message });
  }

  if (targets.some(({ path: target }) => ROOTS.includes(target))) {
    return sendJSON(res, 403, { error: '不能删除允许的根目录' });
  }
  // 删掉含屏蔽子树的目录会连带毁掉受保护内容（整个 ~/Library 消失），
  // 与改名、移动一样按屏蔽名单把关
  for (const { path: target } of targets) {
    if (containsBlocked(target)) {
      return sendJSON(res, 403, { error: '该目录包含受保护内容，不支持删除' });
    }
  }
  for (let i = 0; i < targets.length; i += 1) {
    for (let j = i + 1; j < targets.length; j += 1) {
      if (targets[i].stat.isDirectory() && isUnder(targets[j].path, targets[i].path)) {
        return sendJSON(res, 400, { error: '待删除目录不能包含另一个待删除条目' });
      }
      if (targets[j].stat.isDirectory() && isUnder(targets[i].path, targets[j].path)) {
        return sendJSON(res, 400, { error: '待删除目录不能包含另一个待删除条目' });
      }
    }
  }

  const deleted = [];
  for (const target of targets) {
    try {
      await withTimeout(fsp.rm(target.path, { recursive: true, force: false }), 60000, '删除');
      deleted.push({ path: target.path, isDir: target.stat.isDirectory() });
    } catch (e) {
      return sendJSON(res, e.code === 504 ? 504 : 500, {
        error: e.code === 504 ? e.message : '删除失败：' + e.message,
        deleted,
      });
    }
  }

  return sendJSON(res, 200, { ok: true, deleted });
}

/* ---------- ZIP 解压 ---------- */
/* 只支持 ZIP：store 与 deflate 都由 Node 自带的 zlib 处理，不依赖系统命令。
   护栏与复制一致（路径白名单、屏蔽名单、不覆盖、同名加 -V1 后缀），外加压缩包自身的安全检查：
   绝对路径、.. 穿越、加密和不支持的压缩方式在动磁盘之前就整包拒绝；
   符号链接、特殊文件和会落到屏蔽路径的条目跳过并如实报告。
   先解压到目标目录里的暂存目录，全部成功后再逐个落到最终名字，中途失败不留半截文件。 */
const ZIP_EOCD = 0x06054b50;
const ZIP_EOCD64 = 0x06064b50;
const ZIP_EOCD64_LOCATOR = 0x07064b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_LOCAL = 0x04034b50;

const zipError = (message, code = 400) => Object.assign(new Error(message), { code });

const utf8Strict = new TextDecoder('utf-8', { fatal: true });
let legacyNameDecoder = null;
/* 没打 UTF-8 标记的包多半是 Windows 中文包（GBK），按 UTF-8 严格解码失败就退回 GB18030 */
function decodeZipName(buf, flags) {
  if (flags & 0x0800) return buf.toString('utf8');
  try { return utf8Strict.decode(buf); } catch (_) { /* 交给 GB18030 */ }
  if (!legacyNameDecoder) {
    try { legacyNameDecoder = new TextDecoder('gb18030'); }
    catch (_) { legacyNameDecoder = new TextDecoder('latin1'); }
  }
  return legacyNameDecoder.decode(buf);
}

/* 压缩包里的路径一律当相对路径处理：绝对路径、盘符和 .. 穿越都视为恶意条目 */
function zipSegments(rawName) {
  if (!rawName || rawName.includes('\0')) return null;
  if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) return null;
  const segments = rawName.split('/').filter((seg) => seg && seg !== '.');
  return segments.length && !segments.includes('..') ? segments : null;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32Update(value, buf) {
  let c = ~value;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
/* Node 20.15+/22.2+ 自带 zlib.crc32，比逐字节实现快得多；更早的版本退回上面的实现 */
const updateCrc = typeof zlib.crc32 === 'function'
  ? (value, buf) => zlib.crc32(buf, value)
  : crc32Update;

async function readZipEntries(handle, fileSize) {
  const tailLen = Math.min(fileSize, 22 + 65535);
  if (tailLen < 22) throw zipError('不是有效的 ZIP 文件');
  const tail = Buffer.alloc(tailLen);
  await handle.read(tail, 0, tailLen, fileSize - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === ZIP_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw zipError('不是有效的 ZIP 文件');

  let entryCount = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // ZIP64 的真实数值在 EOCD64 记录里，它的定位器紧挨在 EOCD 之前
    const locator = eocd - 20;
    if (locator < 0 || tail.readUInt32LE(locator) !== ZIP_EOCD64_LOCATOR) {
      throw zipError('ZIP64 索引损坏');
    }
    const record = Buffer.alloc(56);
    const { bytesRead } = await handle.read(record, 0, 56, Number(tail.readBigUInt64LE(locator + 8)));
    if (bytesRead < 56 || record.readUInt32LE(0) !== ZIP_EOCD64) throw zipError('ZIP64 索引损坏');
    entryCount = Number(record.readBigUInt64LE(32));
    cdSize = Number(record.readBigUInt64LE(40));
    cdOffset = Number(record.readBigUInt64LE(48));
  }
  if (entryCount > ZIP_MAX_ENTRIES) {
    throw zipError(`压缩包条目过多（最多 ${ZIP_MAX_ENTRIES} 个）`, 413);
  }
  if (cdSize > 64 * 1024 * 1024 || cdOffset + cdSize > fileSize) throw zipError('ZIP 中央目录损坏');

  const cd = Buffer.alloc(cdSize);
  const { bytesRead: cdBytes } = await handle.read(cd, 0, cdSize, cdOffset);
  if (cdBytes < cdSize) throw zipError('ZIP 中央目录损坏');

  const entries = [];
  let pos = 0;
  while (pos + 46 <= cd.length) {
    if (cd.readUInt32LE(pos) !== ZIP_CENTRAL) break;
    const host = cd.readUInt16LE(pos + 4) >> 8;
    const flags = cd.readUInt16LE(pos + 8);
    const method = cd.readUInt16LE(pos + 10);
    const crc = cd.readUInt32LE(pos + 16);
    let compSize = cd.readUInt32LE(pos + 20);
    let uncompSize = cd.readUInt32LE(pos + 24);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    const externalAttrs = cd.readUInt32LE(pos + 38);
    let localOffset = cd.readUInt32LE(pos + 42);
    const nameEnd = pos + 46 + nameLen;
    const extraEnd = nameEnd + extraLen;
    if (extraEnd + commentLen > cd.length) throw zipError('ZIP 中央目录损坏');
    const name = decodeZipName(cd.subarray(pos + 46, nameEnd), flags);
    const extra = cd.subarray(nameEnd, extraEnd);
    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      for (let ep = 0; ep + 4 <= extra.length;) {
        const size = extra.readUInt16LE(ep + 2);
        if (ep + 4 + size > extra.length) break;
        if (extra.readUInt16LE(ep) !== 0x0001) { ep += 4 + size; continue; }
        const wanted = [uncompSize, compSize, localOffset].map((value) => value === 0xffffffff);
        let at = ep + 4;
        if (at + wanted.filter(Boolean).length * 8 > extra.length) throw zipError('ZIP64 扩展字段损坏');
        if (wanted[0]) { uncompSize = Number(extra.readBigUInt64LE(at)); at += 8; }
        if (wanted[1]) { compSize = Number(extra.readBigUInt64LE(at)); at += 8; }
        if (wanted[2]) { localOffset = Number(extra.readBigUInt64LE(at)); at += 8; }
        break;
      }
    }
    // 只有 Unix 系的包才带 Unix 权限位；DOS 包靠目录属性位区分文件夹
    const mode = host === 3 || host === 19 ? externalAttrs >>> 16 : 0;
    entries.push({
      name,
      flags,
      method,
      crc,
      compSize,
      uncompSize,
      localOffset,
      mode,
      isDir: name.endsWith('/') || (mode & 0xf000) === 0x4000 ||
        (host === 0 && (externalAttrs & 0x10) !== 0),
    });
    pos = extraEnd + commentLen;
  }
  return entries;
}

async function writeZipEntry(handle, archivePath, fileSize, entry, target) {
  const header = Buffer.alloc(30);
  const { bytesRead } = await handle.read(header, 0, 30, entry.localOffset);
  if (bytesRead < 30 || header.readUInt32LE(0) !== ZIP_LOCAL) throw zipError('ZIP 条目头损坏');
  // 数据区起点只能靠本地头的两个长度字段算，尺寸则一律以中央目录为准
  const dataStart = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > fileSize) throw zipError('ZIP 条目越界');

  if (entry.compSize === 0) {
    await withTimeout(fsp.writeFile(target, Buffer.alloc(0), { flag: 'wx' }), 15000, '写入文件');
    if (entry.uncompSize !== 0 || entry.crc !== 0) throw zipError('压缩包内容已损坏');
    return;
  }

  let written = 0;
  let checksum = 0;
  const guard = new Transform({
    transform(chunk, _enc, cb) {
      written += chunk.length;
      if (written > MAX_EXTRACT_BYTES) { cb(zipError('解压后的大小超过上限', 413)); return; }
      checksum = updateCrc(checksum, chunk);
      cb(null, chunk);
    },
  });
  const source = fs.createReadStream(archivePath, {
    fd: handle.fd,
    start: dataStart,
    end: dataEnd - 1,
    autoClose: false,
  });
  const output = fs.createWriteStream(target, { flags: 'wx' });
  const stages = entry.method === 8 ? [source, zlib.createInflateRaw(), guard] : [source, guard];
  try {
    await withTimeout(pipeline(...stages, output), 300000, '解压');
  } catch (e) {
    source.destroy();
    output.destroy();
    throw e;
  }
  if (written !== entry.uncompSize || checksum !== entry.crc) throw zipError('压缩包内容已损坏');
}

async function handleExtract(req, res) {
  // 与其他写接口保持一致：只接受 application/json，挡住跨站"简单请求"形态的 CSRF
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    return sendJSON(res, 415, { error: '只接受 application/json' });
  }
  let body;
  try {
    body = await readJSONBody(req, 16 * 1024);
  } catch (e) {
    return sendJSON(res, e.code || 400, { error: e.message });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  const sourceInput = typeof body.path === 'string' ? body.path : '';
  if (!sourceInput) return sendJSON(res, 400, { error: '缺少压缩包路径' });

  let archive;
  let destination;
  try {
    archive = await resolveSafeEntry(sourceInput);
    if (!archive.stat.isFile()) return sendJSON(res, 400, { error: '只能解压文件' });
    // 不填目标目录时，解压到压缩包所在的目录
    destination = await resolveSafeEntry(
      typeof body.destination === 'string' && body.destination
        ? body.destination
        : path.dirname(archive.path),
    );
  } catch (e) {
    return sendJSON(res, Number.isInteger(e.code) ? e.code : 500, { error: e.message });
  }
  if (!destination.stat.isDirectory()) return sendJSON(res, 400, { error: '目标路径不是目录' });

  let handle;
  let staging;
  try {
    handle = await withTimeout(fsp.open(archive.path, 'r'), 15000, '打开压缩包');
    const entries = await readZipEntries(handle, archive.stat.size);

    const plan = [];
    const skipped = [];
    let total = 0;
    for (const entry of entries) {
      if (entry.flags & 0x0001) throw zipError('不支持加密的压缩包');
      if (entry.method !== 0 && entry.method !== 8) {
        throw zipError(`不支持的压缩方式（${entry.method}）`);
      }
      const segments = zipSegments(entry.name);
      if (!segments) throw zipError(`压缩包含有非法路径：${entry.name}`);
      const type = entry.mode & 0xf000;
      if (type === 0xa000) { skipped.push({ name: entry.name, reason: '符号链接' }); continue; }
      if (type && type !== 0x8000 && type !== 0x4000) {
        skipped.push({ name: entry.name, reason: '特殊文件' });
        continue;
      }
      if (!isWritableTarget(path.join(destination.path, ...segments))) {
        skipped.push({ name: entry.name, reason: '目标路径不在允许范围内' });
        continue;
      }
      total += entry.uncompSize;
      if (total > MAX_EXTRACT_BYTES) throw zipError('解压后的大小超过上限', 413);
      plan.push({ entry, segments, isDir: entry.isDir });
    }
    if (!plan.length) return sendJSON(res, 400, { error: '压缩包里没有可解压的内容' });

    staging = await withTimeout(fsp.mkdtemp(path.join(destination.path, '.fb-extract-')), 15000, '创建暂存目录');
    const staged = new Set();
    for (const item of plan) {
      const parentDir = path.join(staging, ...item.segments.slice(0, -1));
      await withTimeout(fsp.mkdir(parentDir, { recursive: true }), 15000, '创建目录');
      const leaf = item.segments[item.segments.length - 1];
      let target = path.join(parentDir, leaf);
      if (staged.has(target)) {
        target = path.join(parentDir, await findFreeName(parentDir, leaf, item.isDir, staged));
      }
      staged.add(target);
      // 目录条目可能重复出现，也可能排在子文件之后，递归创建才能容忍这两种顺序
      if (item.isDir) {
        await withTimeout(fsp.mkdir(target, { recursive: true }), 15000, '创建目录');
      } else {
        await writeZipEntry(handle, archive.path, archive.stat.size, item.entry, target);
      }
    }

    const extracted = [];
    const taken = new Set();
    const topNames = await withTimeout(fsp.readdir(staging), 15000, '读取目录');
    for (const name of topNames.sort()) {
      const from = path.join(staging, name);
      const isDir = (await fsp.lstat(from)).isDirectory();
      const original = path.join(destination.path, name);
      const finalName = taken.has(original) || await pathExists(original)
        ? await findFreeName(destination.path, name, isDir, taken)
        : name;
      const to = path.join(destination.path, finalName);
      taken.add(to);
      await placeExclusive(from, to, isDir, '解压');
      extracted.push({ name: finalName, path: to });
    }
    return sendJSON(res, 200, { ok: true, destination: destination.path, extracted, skipped });
  } catch (e) {
    const known = Number.isInteger(e.code);
    return sendJSON(res, known ? e.code : 500, {
      error: known ? e.message : '解压失败：' + e.message,
    });
  } finally {
    if (staging) await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    if (handle) await handle.close().catch(() => {});
  }
}

/* ---------- 收藏 ---------- */
/* 收藏列表落在 STATE_DIR：它本身在屏蔽名单里，不会被浏览或下载到。
   读写串行化，避免并发请求互相覆盖。 */
function readFavorites() {
  try {
    const raw = JSON.parse(fs.readFileSync(FAVORITES_FILE, 'utf8'));
    const list = raw && Array.isArray(raw.favorites) ? raw.favorites : [];
    return [...new Set(list.filter((p) => typeof p === 'string' && path.isAbsolute(p)))].slice(0, FAVORITES_MAX);
  } catch (_) {
    return [];
  }
}

function writeFavorites(list) {
  fs.mkdirSync(path.dirname(FAVORITES_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${FAVORITES_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ favorites: list }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, FAVORITES_FILE);
}

let favoritesChain = Promise.resolve();
function updateFavorites(mutate) {
  const run = favoritesChain.then(() => {
    const result = mutate(readFavorites());
    if (result.favorites) writeFavorites(result.favorites);
    return result;
  });
  favoritesChain = run.catch(() => {});
  return run;
}

function handleFavoritesGet(res) {
  return sendJSON(res, 200, { favorites: readFavorites() });
}

async function handleFavoritesPost(req, res) {
  // 与其他写接口一致：只接受 application/json，挡住跨站"简单请求"形态
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    return sendJSON(res, 415, { error: '只接受 application/json' });
  }
  let body;
  try {
    body = await readJSONBody(req, 8 * 1024);
  } catch (e) {
    return sendJSON(res, e.code || 400, { error: e.message });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  const input = typeof body.path === 'string' ? body.path : '';
  const action = body.action === 'remove' ? 'remove' : 'add';
  if (!input) return sendJSON(res, 400, { error: '缺少路径' });

  // 新增时先校验：只收藏允许范围内真实存在的文件夹。
  // 取消收藏不校验，失效的收藏（目录已删除或已越界）才能被清掉。
  let target = null;
  if (action === 'add') {
    try {
      target = await resolveSafeEntry(input);
    } catch (e) {
      return sendJSON(res, e.code || 500, { error: e.message });
    }
    if (!target.stat.isDirectory()) return sendJSON(res, 400, { error: '只能收藏文件夹' });
  }

  let result;
  try {
    result = await updateFavorites((current) => {
      if (action === 'remove') {
        return { favorites: current.filter((p) => p !== input) };
      }
      if (current.includes(target.path)) return { favorites: current };
      if (current.length >= FAVORITES_MAX) return { error: `最多收藏 ${FAVORITES_MAX} 个文件夹` };
      return { favorites: [...current, target.path] };
    });
  } catch (e) {
    return sendJSON(res, 500, { error: '保存收藏失败：' + e.message });
  }
  if (result.error) return sendJSON(res, 400, { error: result.error });
  return sendJSON(res, 200, { ok: true, favorites: result.favorites });
}

async function handleUpload(req, urlObj, res) {
  const input = urlObj.searchParams.get('p');
  if (!input) return sendJSON(res, 400, { error: '缺少目标文件路径' });

  let resolved;
  try {
    resolved = await resolveUploadTarget(input);
  } catch (e) {
    return sendJSON(res, e.code || 500, { error: e.message });
  }
  if (!resolved) return sendJSON(res, 403, { error: '目标路径不在允许范围内' });
  if (resolved.existing) {
    if (resolved.existing.isSymbolicLink()) {
      return sendJSON(res, 400, { error: '不支持覆盖符号链接' });
    }
    return sendJSON(res, 409, { error: '目标文件已存在，上传不会覆盖已有文件' });
  }

  // 提前拒绝超限的上传，避免把磁盘写满
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
    return sendJSON(res, 413, { error: '文件超过上传大小上限' });
  }

  const tempPath = path.join(
    resolved.parent,
    `.remote-file-upload-${process.pid}-${crypto.randomBytes(10).toString('hex')}.tmp`,
  );
  try {
    const output = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
    // 流式计数，未声明 Content-Length 时同样在超限处中断
    let written = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        written += chunk.length;
        if (written > MAX_UPLOAD_BYTES) {
          cb(Object.assign(new Error('文件超过上传大小上限'), { code: 413 }));
          return;
        }
        cb(null, chunk);
      },
    });
    await pipeline(req, limiter, output);
    // 同目录硬链接让最终文件在完整写入后一次性出现，同时拒绝并发覆盖。
    await withTimeout(fsp.link(tempPath, resolved.target), 15000, '写入文件');
    await withTimeout(fsp.unlink(tempPath), 8000, '清理临时文件');
  } catch (e) {
    try { await fsp.unlink(tempPath); } catch (_) {}
    if (e.code === 413) {
      return sendJSON(res, 413, { error: '文件超过上传大小上限' });
    }
    if (e.code === 'EEXIST') {
      return sendJSON(res, 409, { error: '目标文件已存在，上传不会覆盖已有文件' });
    }
    if (e.code === 'EACCES' || e.code === 'EPERM') {
      return sendJSON(res, 403, { error: '没有写入目标目录的权限' });
    }
    if (e.code === 'ABORT_ERR' || e.code === 'ECONNRESET' || req.destroyed) return;
    return sendJSON(res, e.code === 504 ? 504 : 500, {
      error: e.code === 504 ? e.message : '上传失败',
    });
  }

  let stat;
  try {
    stat = await withTimeout(fsp.stat(resolved.target), 8000, '读取文件');
  } catch (_) {
    return sendJSON(res, 500, { error: '上传完成但无法读取目标文件' });
  }
  return sendJSON(res, 201, { ok: true, path: resolved.target, size: stat.size });
}

async function readJSONBody(req, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        tooBig = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) {
        reject(Object.assign(new Error('请求体过大'), { code: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (_) {
        reject(Object.assign(new Error('JSON 格式错误'), { code: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function handleRename(req, res) {
  // 只接受 application/json：跨站表单无法触发该 Content-Type（会先发 CORS 预检），
  // 从源头挡住"简单请求"形态的 CSRF。
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    return sendJSON(res, 415, { error: '只接受 application/json' });
  }
  let body;
  try {
    body = await readJSONBody(req);
  } catch (e) {
    return sendJSON(res, e.code || 400, { error: e.message });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  const sourceInput = typeof body.path === 'string' ? body.path : '';
  const nextName = typeof body.name === 'string' ? body.name : '';
  if (!sourceInput || !nextName.trim()) {
    return sendJSON(res, 400, { error: '缺少文件路径或新名称' });
  }
  if (nextName !== nextName.trim()) {
    return sendJSON(res, 400, { error: '名称首尾不能有空格' });
  }
  if (nextName === '.' || nextName === '..' || /[\/\\\0]/.test(nextName)) {
    return sendJSON(res, 400, { error: '新名称只能是当前目录中的单个名称' });
  }
  if (nextName.length > 255 || Buffer.byteLength(nextName, 'utf8') > 255) {
    return sendJSON(res, 400, { error: '名称过长' });
  }

  const source = path.resolve(sourceInput);
  if (!ROOTS.some((r) => isUnder(source, r))) {
    return sendJSON(res, 403, { error: '路径不在允许范围内' });
  }

  let sourceStat;
  try {
    sourceStat = await withTimeout(fsp.lstat(source), 8000, '读取属性');
  } catch (e) {
    return sendJSON(res, e.code === 504 ? 504 : 404, {
      error: e.code === 504 ? e.message : '文件或文件夹不存在',
    });
  }
  if (sourceStat.isSymbolicLink()) {
    return sendJSON(res, 400, { error: '不支持重命名符号链接' });
  }

  // APFS 默认大小写不敏感：请求里的路径大小写可能与磁盘上的真实大小写不同。
  // 屏蔽名单按绝对路径做字符串比较，必须用 realpath 规范化后的路径判断，
  // 否则 ~/Library/keychains 这类大小写变体可以绕过屏蔽名单。
  let sourceReal;
  try {
    sourceReal = await withTimeout(fsp.realpath(source), 8000, '解析路径');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      return sendJSON(res, 403, { error: '权限受限' });
    }
    return sendJSON(res, e.code === 504 ? 504 : 404, {
      error: e.code === 504 ? e.message : '文件或文件夹不存在',
    });
  }
  if (!ROOTS.some((r) => isUnder(sourceReal, r)) || isBlocked(sourceReal)) {
    return sendJSON(res, 403, { error: '路径不在允许范围内' });
  }
  // 改名会让子树整体换到新的绝对路径，屏蔽目录可能因此脱离屏蔽范围
  if (containsBlocked(sourceReal)) {
    return sendJSON(res, 403, { error: '该目录包含受保护内容，不支持重命名' });
  }

  const sourceParent = path.dirname(source);
  let parent;
  try {
    parent = await resolveSafe(sourceParent);
  } catch (e) {
    return sendJSON(res, e.code, { error: e.message });
  }
  if (!parent || parent !== sourceParent) {
    return sendJSON(res, 403, { error: '父目录不在允许范围内' });
  }

  const target = path.join(parent, nextName);
  if (target === source) {
    return sendJSON(res, 400, { error: '新名称与原名称相同' });
  }
  if (!ROOTS.some((r) => isUnder(target, r)) || isBlocked(target) || containsBlocked(target)) {
    return sendJSON(res, 403, { error: '目标路径不在允许范围内' });
  }
  let caseOnlyRename = false;
  try {
    const targetStat = await withTimeout(fsp.lstat(target), 8000, '检查目标');
    // APFS 默认大小写不敏感：只改大小写时会命中自身，此时不算同名冲突。
    // 仅凭 inode 相同不够——两个硬链接也是同一 inode，需同时满足"名字仅大小写不同"。
    const sameInode = targetStat.dev === sourceStat.dev && targetStat.ino === sourceStat.ino;
    caseOnlyRename = sameInode &&
      path.basename(sourceReal).toLowerCase() === path.basename(target).toLowerCase();
    if (!caseOnlyRename) {
      return sendJSON(res, 409, { error: '同名文件或文件夹已存在' });
    }
  } catch (e) {
    if (e.code === 504) return sendJSON(res, 504, { error: e.message });
    if (e.code !== 'ENOENT') return sendJSON(res, 403, { error: '无法检查目标路径' });
  }

  try {
    if (caseOnlyRename) {
      // POSIX 规定"同一文件改名"是空操作，大小写改名需经中转两步完成。
      // 中转目录用 mkdtemp 保证唯一：固定名字的中转文件在并发下会互相覆盖，导致数据丢失。
      let tempDir;
      try {
        tempDir = await fsp.mkdtemp(path.join(parent, '.fb-rename-'));
      } catch (err) {
        return sendJSON(res, 500, { error: '重命名失败：' + err.message });
      }
      const staged = path.join(tempDir, 'staged');
      try {
        await withTimeout(fsp.rename(sourceReal, staged), 15000, '重命名');
        await withTimeout(fsp.rename(staged, target), 15000, '重命名');
      } catch (err) {
        try {
          await fsp.rename(staged, sourceReal);
        } catch (rollbackErr) {
          // 回滚失败：如实告知文件当前的实际位置，不能静默吞掉
          console.error(`[fb] 重命名回滚失败，文件可能停留在 ${staged}: ${rollbackErr.message}`);
          await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
          return sendJSON(res, 500, { error: `重命名失败，文件暂时位于 ${staged}` });
        }
        await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    } else if (sourceStat.isFile()) {
      // 先用 link 独占创建目标（目标已存在会 EEXIST），再删除源。
      // 直接 rename 会静默覆盖同名文件，与"不支持覆盖"的说法不符。
      let linked = false;
      try {
        await withTimeout(fsp.link(sourceReal, target), 15000, '重命名');
        linked = true;
      } catch (err) {
        // 文件系统不支持硬链接时退回 rename
        if (!['EPERM', 'EXDEV', 'ENOTSUP', 'EMLINK'].includes(err.code)) throw err;
      }
      if (linked) {
        try {
          await withTimeout(fsp.unlink(sourceReal), 15000, '重命名');
        } catch (err) {
          await fsp.unlink(target).catch(() => {});  // 回滚，避免留下两份
          throw err;
        }
      } else {
        await withTimeout(fsp.rename(sourceReal, target), 15000, '重命名');
      }
    } else {
      await withTimeout(fsp.rename(sourceReal, target), 15000, '重命名');
    }
  } catch (e) {
    if (e.code === 504) return sendJSON(res, 504, { error: e.message });
    if (e.code === 'EEXIST') return sendJSON(res, 409, { error: '同名文件或文件夹已存在' });
    if (e.code === 'EACCES' || e.code === 'EPERM') {
      return sendJSON(res, 403, { error: '没有重命名权限' });
    }
    if (e.code === 'ENOENT') return sendJSON(res, 404, { error: '文件或文件夹不存在' });
    return sendJSON(res, 500, { error: '重命名失败：' + e.message });
  }

  return sendJSON(res, 200, {
    ok: true,
    oldPath: sourceReal,
    path: target,
    name: nextName,
    isDir: sourceStat.isDirectory(),
  });
}

async function handleList(urlObj, res) {
  const raw = urlObj.searchParams.get('p');
  let dir;
  try {
    dir = await resolveSafe(raw || START_DIR);
  } catch (e) {
    return sendJSON(res, e.code, { error: e.message });
  }
  if (!dir) return sendJSON(res, 403, { error: '路径不在允许范围内' });
  let st;
  try { st = await withTimeout(fsp.stat(dir), 8000, '读取目录'); } catch (e) {
    return sendJSON(res, e.code === 504 ? 504 : 404, { error: e.code === 504 ? e.message : '目录不存在或不可读' });
  }
  if (!st.isDirectory()) return sendJSON(res, 400, { error: '不是目录' });
  let entries;
  try {
    entries = await listDir(dir);
  } catch (e) {
    return sendJSON(res, e.code === 504 ? 504 : 403, { error: e.message || '目录不可读' });
  }
  sendJSON(res, 200, {
    path: dir,
    parent: parentOf(dir),
    roots: ROOTS,
    home: START_DIR,
    entries,
  });
}

async function handleSearch(urlObj, res) {
  const q = (urlObj.searchParams.get('q') || '').trim();
  let root;
  try {
    root = await resolveSafe(urlObj.searchParams.get('p') || START_DIR);
  } catch (e) {
    return sendJSON(res, e.code, { error: e.message });
  }
  if (!root) return sendJSON(res, 403, { error: '路径不在允许范围内' });
  if (!q) return sendJSON(res, 200, { results: [] });
  const needle = q.toLowerCase();
  const results = [];
  const MAX = 300;
  async function walk(dir, depth) {
    if (results.length >= MAX || depth > 8) return;
    let dirents;
    try { dirents = await withTimeout(fsp.readdir(dir, { withFileTypes: true }), 10000, '遍历目录'); } catch (_) { return; }
    for (const d of dirents) {
      if (results.length >= MAX) return;
      const full = path.join(dir, d.name);
      if (!await visibleChild(full, d)) continue;
      // 按完整路径匹配：路径以文件名结尾，所以文件名匹配自然包含在内，
      // 同时输入 Desktop/AIGC 这样的路径片段也能命中该目录下的条目
      if (full.toLowerCase().includes(needle)) {
        let isDir = d.isDirectory();
        let size = 0;
        try { const st = await withTimeout(fsp.stat(full), 5000, '读取属性'); isDir = st.isDirectory(); size = st.size; } catch (_) {}
        results.push({ name: d.name, path: full, isDir, size, kind: isDir ? 'dir' : classify(d.name) });
      }
      if (d.isDirectory()) await walk(full, depth + 1);
    }
  }
  await walk(root, 0);
  sendJSON(res, 200, { results });
}

/* 协商缓存：判断客户端手里的副本是否仍然有效。
 * If-None-Match 优先于 If-Modified-Since（RFC 9110），两者都没有则视为需要重传。 */
function isFresh(req, etag, mtimeMs) {
  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch) {
    return String(ifNoneMatch).split(',').some((candidate) => {
      const c = candidate.trim();
      return c === '*' || c === etag || c === `W/${etag}`;
    });
  }
  const ifModifiedSince = req.headers['if-modified-since'];
  if (!ifModifiedSince) return false;
  const since = Date.parse(String(ifModifiedSince));
  // HTTP 日期只有秒精度，与 mtime 对齐到秒再比较
  return !Number.isNaN(since) && since >= Math.floor(mtimeMs / 1000) * 1000;
}

/* 验证器由 size + mtime 组成：不读文件内容即可生成，文件一变即失效 */
const validatorsOf = (st) => ({
  etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
  lastModified: new Date(st.mtime).toUTCString(),
});

async function serveFile(req, res, filePath, urlObj) {
  let st;
  try {
    st = await withTimeout(fsp.stat(filePath), 10000, '读取文件');
  } catch (e) {
    res.writeHead(e.code === 504 ? 504 : 404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(e.code === 504 ? e.message : '文件不存在或不可读');
  }
  if (!st.isFile()) { res.writeHead(400); return res.end('not a file'); }
  const type = mimeOf(filePath);
  const download = urlObj.searchParams.get('dl') === '1';
  const base = path.basename(filePath);
  const disp = download
    ? `attachment; filename*=UTF-8''${encodeURIComponent(base)}`
    : `inline; filename*=UTF-8''${encodeURIComponent(base)}`;

  const range = req.headers.range;
  // 地址里带 v（前端用 mtime-size 生成）时内容即不可变，可以让浏览器长期强缓存；
  // 不带 v 的地址（外链、渲染文档里的相对资源）一律走 ETag 协商，每次只花一个往返。
  const versioned = urlObj.searchParams.has('v');
  const { etag, lastModified } = validatorsOf(st);
  const cacheControl = versioned
    ? 'private, max-age=31536000, immutable'
    : type.startsWith('video/')
      ? 'private, max-age=3600'
      : 'private, max-age=0, must-revalidate';
  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    ETag: etag,
    'Last-Modified': lastModified,
    'Content-Disposition': disp,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Referrer-Policy': 'no-referrer',
  };

  // 条件请求：If-None-Match 优先于 If-Modified-Since（RFC 9110）。
  // 带 Range 时不回 304，避免打断媒体分段加载与拖动进度条。
  if (!range && isFresh(req, etag, st.mtimeMs)) {
    res.writeHead(304, { 'Cache-Control': cacheControl, ETag: etag, 'Last-Modified': lastModified });
    return res.end();
  }

  // 读取流若卡在 TCC 授权上，超过 30 秒断开，避免连接悬挂
  const stream = (opts) => {
    const s = fs.createReadStream(filePath, opts);
    const timer = setTimeout(() => { s.destroy(new Error('读取超时')); }, 30000);
    s.on('close', () => clearTimeout(timer));
    s.on('error', () => clearTimeout(timer));
    return s;
  };

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      let start = m[1] === '' ? null : parseInt(m[1], 10);
      let end = m[2] === '' ? null : parseInt(m[2], 10);
      if (start === null) { start = Math.max(0, st.size - (end || 0)); end = st.size - 1; }
      if (end === null || end >= st.size) end = st.size - 1;
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return stream({ start, end }).pipe(res);
    }
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  return stream().pipe(res);
}

function serveStatic(req, res, name, type) {
  const p = path.join(PUBLIC_DIR, name);
  if (!p.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.stat(p, (statErr, st) => {
    if (statErr || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    const { etag, lastModified } = validatorsOf(st);
    // 保持 no-cache：每次都重新验证，但命中 ETag 时只回 304，不再重传整个文件
    const headers = { 'Cache-Control': 'no-cache', ETag: etag, 'Last-Modified': lastModified };
    if (isFresh(req, etag, st.mtimeMs)) { res.writeHead(304, headers); return res.end(); }
    fs.readFile(p, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': type, ...headers });
      res.end(buf);
    });
  });
}

const server = http.createServer(async (req, res) => {
  let urlObj;
  try { urlObj = new URL(req.url, 'http://localhost'); }
  catch (_) { return sendJSON(res, 400, { error: '请求地址无效' }); }

  // 剥离反代基路径（如 /remote），使其余路由与部署方式无关
  if (BASE_PATH) {
    if (urlObj.pathname === BASE_PATH) {
      urlObj.pathname = '/';
    } else if (urlObj.pathname.startsWith(BASE_PATH + '/')) {
      urlObj.pathname = urlObj.pathname.slice(BASE_PATH.length);
    } else if (urlObj.pathname !== '/') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
  }

  // 文件读取仅允许 GET/HEAD；令牌轮换、改名、建目录、移动、复制、上传、删除与解压是受鉴权保护的 POST 接口
  const isTokenEndpoint = urlObj.pathname === '/api/token';
  const isRenameEndpoint = urlObj.pathname === '/api/rename';
  const isMkdirEndpoint = urlObj.pathname === '/api/mkdir';
  const isMoveEndpoint = urlObj.pathname === '/api/move';
  const isUploadEndpoint = urlObj.pathname === '/api/upload';
  const isCopyEndpoint = urlObj.pathname === '/api/copy';
  const isDeleteEndpoint = urlObj.pathname === '/api/delete';
  const isExtractEndpoint = urlObj.pathname === '/api/extract';
  const isFavoritesEndpoint = urlObj.pathname === '/api/favorites';
  const isWriteEndpoint = isTokenEndpoint || isRenameEndpoint || isMkdirEndpoint ||
    isMoveEndpoint || isUploadEndpoint || isCopyEndpoint || isDeleteEndpoint || isExtractEndpoint ||
    isFavoritesEndpoint;
  // 收藏是唯一同时提供读取（GET）和写入（POST）的接口
  const isFavoritesRead = isFavoritesEndpoint && (req.method === 'GET' || req.method === 'HEAD');
  if (!isWriteEndpoint && req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Allow': 'GET, HEAD' });
    return res.end('不支持该操作');
  }

  // 静态资源
  if (urlObj.pathname === '/app.js') return serveStatic(req, res, 'app.js', 'text/javascript; charset=utf-8');
  if (urlObj.pathname === '/app.css') return serveStatic(req, res, 'app.css', 'text/css; charset=utf-8');
  // 浏览器请求 favicon 时不会携带令牌，需与其他静态资源一样直接放行
  if (urlObj.pathname === '/favicon.svg') return serveStatic(req, res, 'favicon.svg', 'image/svg+xml');

  if (!tokenOk(req, urlObj)) {
    if (urlObj.pathname === '/') {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<meta charset="utf-8"><h3>需要访问密钥</h3><p>请使用带 ?k=密钥 的链接访问。</p>');
    }
    return sendJSON(res, 401, { error: '需要访问密钥' });
  }

  // 写接口的方法校验放在鉴权之后，避免未授权者通过 405 探测写接口是否存在
  if (isWriteEndpoint && !isFavoritesRead && req.method !== 'POST') {
    res.writeHead(405, { 'Allow': 'POST' });
    return res.end('method not allowed');
  }

  // 写操作不接受仅来自 Cookie 的凭据：Cookie 由浏览器自动携带，跨站表单即可触发
  if (isWriteEndpoint && !isFavoritesRead && !hasExplicitCredential(req, urlObj)) {
    return sendJSON(res, 403, { error: '写操作需要显式提供访问令牌' });
  }

  // 首页：下发带密钥的入口
  if (urlObj.pathname === '/') {
    fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err, buf) => {
      if (err) { res.writeHead(500); return res.end('missing ui'); }
      let html = buf.toString('utf8');
      // 只把本次请求携带的凭据注入页面，避免别名访问时泄露主令牌。
      const cfg = JSON.stringify({ basePath: BASE_PATH, token: authorizedCredential(req, urlObj) })
        .replace(/</g, '\\u003c');
      html = html.replace('/*__REMOTE_FILE_CONFIG__*/', `window.__RF_CONFIG__=${cfg};`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    return;
  }

  if (urlObj.pathname === '/api/config') {
    return sendJSON(res, 200, {
      basePath: BASE_PATH,
      token: authorizedCredential(req, urlObj),
      roots: ROOTS,
      home: START_DIR,
    });
  }

  // 轮换令牌：需携带当前有效令牌
  if (urlObj.pathname === '/api/token') {
    // 同样只接受 application/json，挡住跨站"简单请求"形态
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
      return sendJSON(res, 415, { error: '只接受 application/json' });
    }
    let body;
    try {
      body = await readJSONBody(req);
    } catch (e) {
      return sendJSON(res, e.code || 400, { error: e.message });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
    const next = String(body.token || '').trim();
    if (next.length < 16) return sendJSON(res, 400, { error: '令牌至少 16 个字符' });
    if (next.length > 256) return sendJSON(res, 400, { error: '令牌过长' });
    if (!/^[A-Za-z0-9._~+\/-]+$/.test(next)) {
      return sendJSON(res, 400, { error: '令牌只能包含字母、数字与 . _ ~ + / -' });
    }
    try {
      writeToken(next);
    } catch (e) {
      return sendJSON(res, 500, { error: '写入令牌文件失败：' + e.message });
    }
    TOKEN = next;
    console.log(`[fb] 令牌已轮换`);
    return sendJSON(res, 200, { ok: true, token: next });
  }

  if (urlObj.pathname === '/api/rename') return handleRename(req, res);
  if (urlObj.pathname === '/api/mkdir') return handleMkdir(urlObj, res);
  if (urlObj.pathname === '/api/move') return handleMove(req, res);
  if (urlObj.pathname === '/api/copy') return handleCopy(req, res);
  if (urlObj.pathname === '/api/delete') return handleDelete(req, res);
  if (urlObj.pathname === '/api/extract') return handleExtract(req, res);
  if (isFavoritesEndpoint) {
    return isFavoritesRead ? handleFavoritesGet(res) : handleFavoritesPost(req, res);
  }
  if (urlObj.pathname === '/api/upload') return handleUpload(req, urlObj, res);
  if (urlObj.pathname === '/api/list') return handleList(urlObj, res);
  if (urlObj.pathname === '/api/search') return handleSearch(urlObj, res);

  if (urlObj.pathname === '/f') {
    let p;
    try {
      p = await resolveSafe(urlObj.searchParams.get('p'));
    } catch (e) {
      res.writeHead(e.code, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(e.message);
    }
    if (!p) { res.writeHead(403); return res.end('forbidden'); }
    return serveFile(req, res, p, urlObj);
  }

  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, HOST, () => {
  console.log(`[fb] local  http://${HOST}:${server.address().port}${BASE_PATH}/`);
  console.log(`[fb] token source: ${process.env.FB_TOKEN ? 'FB_TOKEN' : TOKEN_FILE}`);
  console.log(`[fb] roots  ${ROOTS.join('  ')}`);
});
