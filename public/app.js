/* 远端文件浏览器 - 文件浏览与受保护文件操作 */
(function () {
  'use strict';

  const CFG = window.__RF_CONFIG__ || {};
  const BASE = CFG.basePath || '';
  const params = new URLSearchParams(location.search);
  let TOKEN = params.get('k') || sessionStorage.getItem('fbk') || CFG.token || '';
  const initialPath = params.get('p') || '';
  if (TOKEN) sessionStorage.setItem('fbk', TOKEN);

  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  const state = {
    path: null, entries: [], parent: null, home: '', roots: [], quickSet: new Set(),
    selectedPath: null, selectedEntries: new Map(), renameEntry: null,
    videoCache: new Map(), activeVideoKey: null,
  };

  const kindLabel = (e) => {
    if (e.isDir) return '文件夹';
    return {
      image: '图片', video: '视频', audio: '音频', pdf: 'PDF 文档',
      text: '文本', code: '代码', archive: '压缩包', doc: '文档', file: '文件',
    }[e.kind] || '文件';
  };

  function fmtSize(b) {
    if (b == null) return '';
    if (b === 0) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    const v = b / Math.pow(1024, i);
    return (i === 0 ? v : v.toFixed(v >= 10 ? 0 : 1)) + ' ' + u[i];
  }
  function fmtTime(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const wasYesterday = d.getFullYear() === yesterday.getFullYear() &&
      d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate();
    const clock = `${p(d.getHours())}:${p(d.getMinutes())}`;
    if (sameDay) return `今天 ${clock}`;
    if (wasYesterday) return `昨天 ${clock}`;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
  }

  const api = (path) =>
    fetch(`${BASE}/api/list?p=${encodeURIComponent(path)}&k=${encodeURIComponent(TOKEN)}`).then(async (r) => {
      if (r.status === 401) throw new Error('密钥无效');
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '加载失败');
      return j;
    });

  const fileUrl = (p, dl, version) => {
    const query = new URLSearchParams({ p, k: TOKEN });
    if (dl) query.set('dl', '1');
    if (version) query.set('v', version);
    return `${BASE}/f?${query.toString()}`;
  };

  const videoVersion = (entry) => `${entry.mtime || 0}-${entry.size || 0}`;

  function accessUrl(path) {
    const url = new URL(`${BASE || ''}/`, location.origin);
    const query = new URLSearchParams();
    if (TOKEN) query.set('k', TOKEN);
    if (path) query.set('p', path);
    url.search = query.toString();
    return url.href;
  }

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(t._t);
    t._t = setTimeout(() => t.classList.add('hidden'), 2200);
  }

  async function copyText(text, successMessage) {
    if (!text) {
      toast('当前没有可复制的路径');
      return;
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      toast(successMessage || `已复制：${text}`);
    } catch (_) {
      toast(`复制失败，路径：${text}`);
    }
  }

  /* ---------- 面包屑 ---------- */
  function renderCrumbs(p, parent) {
    const box = $('#crumbs');
    box.innerHTML = '';
    const roots = state.roots.length ? state.roots : ['/'];
    const root = roots.find((r) => p === r || p.startsWith(r + '/')) || roots[0];
    const mk = (label, target, cls) => {
      const a = el('a', cls, label);
      a.onclick = () => navigate(target);
      return a;
    };
    box.appendChild(mk(root, root, ''));
    const rest = p.slice(root.length).replace(/^\//, '');
    if (rest) {
      let acc = root;
      rest.split('/').forEach((seg, i, arr) => {
        acc += '/' + seg;
        box.appendChild(el('span', 'sep', '›'));
        box.appendChild(mk(seg, acc, i === arr.length - 1 ? 'current' : ''));
      });
    }
    const up = el('a', '', '↑');
    up.title = '上一级';
    up.onclick = () => parent && navigate(parent);
    up.style.marginLeft = '8px';
    box.appendChild(up);
  }

  /* ---------- 主列表 ---------- */
  function renderList() {
    const box = $('#listing');
    box.innerHTML = '';
    box.appendChild(renderListHead());

    state.entries.forEach((e) => {
      box.appendChild(renderEntryRow(e));
    });

    const dirs = state.entries.filter((e) => e.isDir).length;
    const files = state.entries.length - dirs;
    $('#status').textContent =
      `${state.entries.length} 个条目（${dirs} 个文件夹，${files} 个文件） · 已选 ${state.selectedEntries.size} 项`;
    updateSelectionControls();
  }

  function renderListHead() {
    const head = el('div', 'row head');
    head.appendChild(el('div', 'head-label', ''));
    head.appendChild(el('div', 'head-label', ''));
    head.appendChild(el('div', 'head-label', '名称'));
    head.appendChild(el('div', 'head-label', '修改日期'));
    head.appendChild(el('div', 'head-label align-right', '大小'));
    head.appendChild(el('div', 'head-label', '种类'));
    head.appendChild(el('div', 'head-label', '操作'));
    return head;
  }

  function renderEntryRow(e) {
    const row = el('div', `row${e.isDir ? ' directory' : ''}`);
    row.dataset.path = e.path;
    row.classList.toggle('selected', state.selectedPath === e.path || state.selectedEntries.has(e.path));
    const select = el('input', 'row-select');
    select.type = 'checkbox';
    select.checked = state.selectedEntries.has(e.path);
    select.title = `选择 ${e.name}`;
    select.setAttribute('aria-label', `选择 ${e.name}`);
    select.onclick = (ev) => {
      ev.stopPropagation();
      if (select.checked) state.selectedEntries.set(e.path, e);
      else state.selectedEntries.delete(e.path);
      row.classList.toggle('selected', select.checked || state.selectedPath === e.path);
      updateSelectionControls();
      updateStatus();
    };
    row.appendChild(select);
    row.appendChild(el('span', `ico ${e.isDir ? 'folder' : e.kind || 'file'}`, ''));
    const name = el('div', 'name');
    if (e.isDir) name.appendChild(el('span', 'folder-chevron', '›'));
    const label = el('span', 'fname', e.name);
    label.title = e.path;
    name.appendChild(label);
    row.appendChild(name);
    row.appendChild(el('div', 'meta time', fmtTime(e.mtime)));
    row.appendChild(el('div', 'meta size', e.isDir ? '—' : fmtSize(e.size)));
    row.appendChild(el('div', 'file-type', kindLabel(e)));
    const actions = el('div', 'row-actions');
    if (!e.isDir) {
      const downloadButton = el('a', 'row-download', '↓ 下载');
      downloadButton.href = fileUrl(e.path, true);
      downloadButton.download = '';
      downloadButton.title = `下载 ${e.name}`;
      downloadButton.setAttribute('aria-label', `下载 ${e.name}`);
      downloadButton.onclick = (ev) => ev.stopPropagation();
      actions.appendChild(downloadButton);
    }
    const copyButton = el('button', 'row-copy', '⧉ 复制');
    copyButton.type = 'button';
    copyButton.title = '复制完整路径';
    copyButton.setAttribute('aria-label', `复制 ${e.path}`);
    copyButton.onclick = (ev) => {
      ev.stopPropagation();
      copyText(e.path);
    };
    actions.appendChild(copyButton);
    const renameButton = el('button', 'row-rename', '✎ 重命名');
    renameButton.type = 'button';
    renameButton.title = `重命名 ${e.name}`;
    renameButton.setAttribute('aria-label', `重命名 ${e.name}`);
    renameButton.onclick = (ev) => {
      ev.stopPropagation();
      openRename(e);
    };
    actions.appendChild(renameButton);
    row.appendChild(actions);
    row.onclick = () => {
      state.selectedPath = e.path;
      if (e.isDir) navigate(e.path);
      else openPreview(e);
      document.querySelectorAll('.row[data-path]').forEach((item) => {
        item.classList.toggle('selected', item.dataset.path === state.selectedPath);
      });
    };
    return row;
  }

  function updateStatus() {
    const dirs = state.entries.filter((e) => e.isDir).length;
    const files = state.entries.length - dirs;
    $('#status').textContent =
      `${state.entries.length} 个条目（${dirs} 个文件夹，${files} 个文件） · 已选 ${state.selectedEntries.size} 项`;
  }

  function updateSelectionControls() {
    const button = $('#moveSelected');
    const count = state.selectedEntries.size;
    button.disabled = count === 0;
    button.textContent = count ? `移动（${count}）` : '移动';
  }

  /* ---------- 目录树 ---------- */
  function treeNode(path, label, depth) {
    const wrap = el('div', 'tree-node');
    const row = el('div', 'tree-row');
    const toggle = el('span', 'tree-toggle', '▶');
    row.appendChild(toggle);
    row.appendChild(el('span', 'ico folder', ''));
    row.appendChild(el('span', 'tree-label', label));
    row.title = path;
    wrap.appendChild(row);

    const kids = el('div', 'tree-children hidden');
    wrap.appendChild(kids);
    let loaded = false;

    toggle.onclick = (ev) => {
      ev.stopPropagation();
      if (!loaded) {
        loaded = true;
        api(path).then((d) => {
          const dirs = d.entries.filter((x) => x.isDir);
          if (!dirs.length) { toggle.style.visibility = 'hidden'; return; }
          dirs.forEach((x) => kids.appendChild(treeNode(x.path, x.name, depth + 1)));
        }).catch(() => {});
      }
      kids.classList.toggle('hidden');
      toggle.classList.toggle('open');
    };
    row.onclick = () => navigate(path);
    return wrap;
  }

  function renderTree() {
    const box = $('#tree');
    box.innerHTML = '';
    state.roots.forEach((r) => {
      box.appendChild(treeNode(r, r === state.home ? '主目录' : r, 0));
    });
  }

  function renderQuick() {
    const ul = $('#quick');
    ul.innerHTML = '';
    const home = state.home;
    const items = [
      ['⌂', '主目录', home],
      ['▣', '桌面', home + '/Desktop'],
      ['▤', '文稿', home + '/Documents'],
      ['↓', '下载', home + '/Downloads'],
      ['◉', '图片', home + '/Pictures'],
      ['▶', '影片', home + '/Movies'],
      ['♪', '音乐', home + '/Music'],
    ];
    state.roots.filter((r) => r !== home).forEach((r) => items.push(['▱', r.replace('/Volumes/', '磁盘: '), r]));
    items.forEach(([ico, label, p]) => {
      const li = el('li');
      li.appendChild(el('span', 'ico', ico));
      li.appendChild(el('span', '', label));
      li.onclick = () => navigate(p);
      li.dataset.path = p;
      ul.appendChild(li);
    });
  }

  function markActiveQuick(p) {
    document.querySelectorAll('#quick li').forEach((li) => {
      li.classList.toggle('active', li.dataset.path === p);
    });
  }

  /* ---------- 导航 ---------- */
  async function navigate(p) {
    try {
      const d = await api(p);
      state.path = d.path;
      state.entries = d.entries;
      state.parent = d.parent;
      state.selectedPath = null;
      // 切换目录时清空勾选，避免在别的目录里移动上一目录的文件
      state.selectedEntries.clear();
      if (d.roots) state.roots = d.roots;
      if (d.home) state.home = d.home;
      $('#hostTag').textContent = `可重命名、创建文件夹和移动文件 · 无法删除文件 · ${state.home}`;
      renderCrumbs(state.path, state.parent);
      renderList();
      markActiveQuick(state.path);
      if (!state.quickSet.size) { renderQuick(); markActiveQuick(state.path); state.quickSet.add(1); }
      history.replaceState(null, '', accessUrl(state.path));
    } catch (err) {
      $('#status').textContent = '打开失败：' + err.message;
    }
  }

  /* ---------- 新建文件夹 ---------- */
  function openFolder() {
    if (!state.path) return;
    $('#folderInput').value = '';
    $('#folderMeta').textContent = `将在当前目录下创建：${state.path}`;
    $('#folderModal').classList.remove('hidden');
    $('#folderInput').focus();
  }

  function closeFolder() {
    $('#folderModal').classList.add('hidden');
  }

  async function saveFolder() {
    const name = $('#folderInput').value;
    if (!name.trim()) {
      toast('文件夹名称不能为空');
      return;
    }
    if (name !== name.trim() || name === '.' || name === '..' || /[\/\\\0]/.test(name)) {
      toast('文件夹名称只能是当前目录中的单个名称');
      return;
    }
    const target = `${state.path}/${name}`;
    let res;
    let body;
    try {
      res = await fetch(`${BASE}/api/mkdir?p=${encodeURIComponent(target)}&k=${encodeURIComponent(TOKEN)}`, {
        method: 'POST',
        headers: { 'X-FB-Token': TOKEN },
      });
      body = await res.json();
    } catch (e) {
      toast('创建失败：' + e.message);
      return;
    }
    if (!res.ok) {
      toast('创建失败：' + (body.error || res.status));
      return;
    }
    closeFolder();
    toast(`已创建文件夹：${name}`);
    navigate(state.path);
  }

  /* ---------- 移动 ---------- */
  function openMove() {
    const entries = [...state.selectedEntries.values()];
    if (!entries.length) {
      toast('请先选择要移动的条目');
      return;
    }
    $('#moveCount').textContent = `已选择 ${entries.length} 项`;
    const list = $('#moveList');
    list.innerHTML = '';
    entries.forEach((entry) => {
      const item = el('div', 'move-item');
      item.appendChild(el('span', `ico ${entry.isDir ? 'folder' : entry.kind || 'file'}`, ''));
      item.appendChild(el('span', '', entry.path));
      list.appendChild(item);
    });
    $('#moveInput').value = state.path || state.home;
    $('#moveModal').classList.remove('hidden');
    $('#moveInput').focus();
    $('#moveInput').select();
  }

  function closeMove() {
    $('#moveModal').classList.add('hidden');
  }

  async function saveMove() {
    const paths = [...state.selectedEntries.keys()];
    const destination = $('#moveInput').value.trim();
    if (!paths.length) {
      closeMove();
      return;
    }
    if (!destination) {
      toast('目标文件夹不能为空');
      return;
    }
    let res;
    let body;
    try {
      res = await fetch(`${BASE}/api/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FB-Token': TOKEN },
        body: JSON.stringify({ paths, destination }),
      });
      body = await res.json();
    } catch (e) {
      toast('移动失败：' + e.message);
      return;
    }
    if (!res.ok) {
      const detail = body.moved?.length ? `（已移动 ${body.moved.length} 项）` : '';
      toast('移动失败：' + (body.error || res.status) + detail);
      if (body.moved?.length) {
        body.moved.forEach((item) => state.selectedEntries.delete(item.source));
        await navigate(state.path || state.home);
      }
      return;
    }
    body.moved.forEach((item) => state.selectedEntries.delete(item.source));
    closeMove();
    toast(`已移动 ${body.moved.length} 项`);
    navigate(state.path || state.home);
  }

  /* ---------- 重命名 ---------- */
  function openRename(e) {
    state.renameEntry = e;
    $('#renameInput').value = e.name;
    $('#renameMeta').textContent = `${e.isDir ? '文件夹' : kindLabel(e)} · 仅修改当前目录中的名称，不会移动文件。`;
    $('#renameModal').classList.remove('hidden');
    $('#renameInput').focus();
    $('#renameInput').select();
  }

  function closeRename() {
    state.renameEntry = null;
    $('#renameModal').classList.add('hidden');
  }

  async function saveRename() {
    const entry = state.renameEntry;
    const name = $('#renameInput').value;
    if (!entry) return;
    if (!name.trim()) {
      toast('名称不能为空');
      return;
    }
    let res;
    let body;
    try {
      res = await fetch(`${BASE}/api/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FB-Token': TOKEN },
        body: JSON.stringify({ path: entry.path, name }),
      });
      body = await res.json();
    } catch (e) {
      toast('重命名失败：' + e.message);
      return;
    }
    if (!res.ok) {
      toast('重命名失败：' + (body.error || res.status));
      return;
    }
    closeRename();
    toast(`已重命名为：${name}`);
    navigate(state.path || state.home);
  }

  /* ---------- 预览 ---------- */
  function detachActiveVideo() {
    if (!state.activeVideoKey) return;
    const entry = state.videoCache.get(state.activeVideoKey);
    if (entry?.element) {
      entry.element.pause();
      if (entry.element.parentNode) entry.element.remove();
    }
    state.activeVideoKey = null;
  }

  function rememberVideo(key, video) {
    state.videoCache.delete(key);
    state.videoCache.set(key, { element: video });
    while (state.videoCache.size > 3) {
      const oldestKey = [...state.videoCache.keys()].find((candidate) => candidate !== state.activeVideoKey);
      if (!oldestKey) break;
      const oldest = state.videoCache.get(oldestKey);
      oldest.element.pause();
      oldest.element.removeAttribute('src');
      oldest.element.load();
      state.videoCache.delete(oldestKey);
    }
  }

  function closePreview() {
    detachActiveVideo();
    $('#preview').classList.add('hidden');
    $('#pvBody').innerHTML = '';
  }

  async function openPreview(e) {
    state.selectedPath = e.path;
    const pv = $('#preview');
    pv.classList.remove('hidden');
    $('#pvTitle').textContent = e.name;
    $('#pvMeta').textContent = `${e.path} · ${fmtSize(e.size)} · ${fmtTime(e.mtime)}`;
    const dl = $('#pvDownload');
    dl.href = fileUrl(e.path, true);
    const body = $('#pvBody');
    detachActiveVideo();
    body.innerHTML = '';

    const kind = e.kind;
    if (kind === 'image') {
      const img = el('img');
      img.src = fileUrl(e.path);
      img.alt = e.name;
      body.appendChild(img);
    } else if (kind === 'video') {
      const key = `${e.path}\0${videoVersion(e)}`;
      let v = state.videoCache.get(key)?.element;
      if (!v) {
        v = el('video');
        v.src = fileUrl(e.path, false, videoVersion(e));
        rememberVideo(key, v);
      } else {
        state.videoCache.delete(key);
        state.videoCache.set(key, { element: v });
      }
      v.controls = true;
      v.preload = 'auto';
      v.playsInline = true;
      state.activeVideoKey = key;
      body.appendChild(v);
      const note = el('div', 'pv-note', '支持拖动进度条（HTTP Range 分段传输）');
      body.appendChild(note);
    } else if (kind === 'audio') {
      const a = el('audio');
      a.controls = true;
      a.src = fileUrl(e.path);
      body.appendChild(a);
    } else if (kind === 'pdf') {
      const f = el('iframe');
      f.src = fileUrl(e.path);
      body.appendChild(f);
    } else if (kind === 'text' || kind === 'code') {
      if (e.size > 512 * 1024) {
        body.appendChild(el('div', 'pv-empty', '文件较大（' + fmtSize(e.size) + '），仅支持下载查看'));
      } else {
        const pre = el('pre', '', '加载中…');
        body.appendChild(pre);
        fetch(fileUrl(e.path)).then((r) => r.text()).then((t) => {
          pre.textContent = t.length > 200000 ? t.slice(0, 200000) + '\n…（已截断）' : t;
        }).catch(() => { pre.textContent = '读取失败'; });
      }
    } else {
      body.appendChild(el('div', 'pv-empty', '该类型暂不支持预览，可点击右上角"下载"'));
    }
  }

  /* ---------- 搜索 ---------- */
  async function doSearch(q) {
    if (!q.trim()) return navigate(state.path || state.home);
    const box = $('#listing');
    box.innerHTML = '';
    box.appendChild(renderListHead());
    $('#status').textContent = '搜索中…';
    try {
      const r = await fetch(`${BASE}/api/search?q=${encodeURIComponent(q)}&p=${encodeURIComponent(state.home)}&k=${encodeURIComponent(TOKEN)}`);
      const j = await r.json();
      $('#status').textContent = `搜索 "${q}" 命中 ${j.results.length} 项（最多 300 条）`;
      j.results.forEach((e) => {
        box.appendChild(renderEntryRow(e));
      });
    } catch (err) {
      $('#status').textContent = '搜索失败：' + err.message;
    }
  }

  /* ---------- 设置面板 ---------- */
  function openSettings() {
    $('#tokenInput').value = TOKEN;
    $('#linkInput').value = accessUrl(state.path || initialPath || state.home);
    const roots = $('#rootsList');
    roots.innerHTML = '';
    (state.roots || []).forEach((r) => roots.appendChild(el('code', '', r)));
    $('#settings').classList.remove('hidden');
    $('#tokenInput').focus();
    $('#tokenInput').select();
  }
  function closeSettings() {
    $('#settings').classList.add('hidden');
  }

  async function saveToken() {
    const next = $('#tokenInput').value.trim();
    if (next === TOKEN) { toast('令牌未变化'); return; }
    if (next.length < 16) { toast('令牌至少 16 个字符'); return; }
    let res, j;
    try {
      res = await fetch(`${BASE}/api/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FB-Token': TOKEN },
        body: JSON.stringify({ token: next }),
      });
      j = await res.json();
    } catch (e) {
      toast('保存失败：' + e.message);
      return;
    }
    if (!res.ok) { toast('保存失败：' + (j.error || res.status)); return; }
    TOKEN = next;
    sessionStorage.setItem('fbk', TOKEN);
    history.replaceState(null, '', accessUrl(state.path || initialPath || state.home));
    closeSettings();
    toast('令牌已更新，旧链接已失效');
    navigate(state.path || state.home);
  }

  /* ---------- 启动 ---------- */
  $('#pvClose').onclick = closePreview;
  $('#settingsBtn').onclick = openSettings;
  $('#settingsClose').onclick = closeSettings;
  $('#settingsCancel').onclick = closeSettings;
  $('#tokenSave').onclick = saveToken;
  $('#renameClose').onclick = closeRename;
  $('#renameCancel').onclick = closeRename;
  $('#renameSave').onclick = saveRename;
  $('#newFolder').onclick = openFolder;
  $('#folderClose').onclick = closeFolder;
  $('#folderCancel').onclick = closeFolder;
  $('#folderSave').onclick = saveFolder;
  $('#moveSelected').onclick = openMove;
  $('#moveClose').onclick = closeMove;
  $('#moveCancel').onclick = closeMove;
  $('#moveSave').onclick = saveMove;
  $('#copyLink').onclick = async () => {
    copyText($('#linkInput').value, '已复制访问地址');
  };
  $('#tokenInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') saveToken();
    if (ev.key === 'Escape') closeSettings();
  });
  $('#renameInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') saveRename();
    if (ev.key === 'Escape') closeRename();
  });
  $('#folderInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') saveFolder();
    if (ev.key === 'Escape') closeFolder();
  });
  $('#moveInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') saveMove();
    if (ev.key === 'Escape') closeMove();
  });
  $('#refresh').onclick = () => state.path && navigate(state.path);
  $('#copyPath').onclick = () => copyText(state.path);
  $('#searchBtn').onclick = () => doSearch($('#search').value);
  $('#search').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') doSearch($('#search').value);
    if (ev.key === 'Escape') { $('#search').value = ''; navigate(state.path || state.home); }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (!$('#settings').classList.contains('hidden')) closeSettings();
      else if (!$('#renameModal').classList.contains('hidden')) closeRename();
      else if (!$('#folderModal').classList.contains('hidden')) closeFolder();
      else if (!$('#moveModal').classList.contains('hidden')) closeMove();
      else closePreview();
    }
  });

  api(state.home).then((d) => {
    state.roots = d.roots; state.home = d.home;
    renderQuick(); renderTree();
    navigate(initialPath || d.home);
  }).catch((err) => {
    document.body.innerHTML = `<div style="padding:40px;font-family:sans-serif">打开失败：${err.message}<br><br>请使用带 ?k=密钥 的链接访问。</div>`;
  });
})();
