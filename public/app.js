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
    visibleEntries: [],
    selectedPath: null, selectedEntries: new Map(), renameEntry: null,
    videoCache: new Map(), activeVideoKey: null, previewEntry: null,
    previewText: null, previewTruncated: false, previewRendered: false,
    textCache: new Map(),
    favs: [],
  };

  /* ---------- 图标 ---------- */
  const svgIcon = (inner, box) =>
    `<svg viewBox="0 0 ${box || 24} ${box || 24}" aria-hidden="true" focusable="false">${inner}</svg>`;

  /* 文件夹：参考 macOS Finder 的双层结构（后层深、前层浅），配色改用站点暖黄 */
  const FOLDER_SHAPE =
    '<path d="M2 6.3c0-1.1.9-2 2-2h4.4c.5 0 1 .2 1.4.6l1.3 1.4H20c1.1 0 2 .9 2 2v9.8c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2z" fill="#d8a32a"/>' +
    '<rect x="2" y="8.7" width="20" height="11.4" rx="2" fill="#f6cf62"/>' +
    '<rect x="3.3" y="9.6" width="17.4" height="1.1" rx=".55" fill="#fff" opacity=".55"/>';

  /* 文件：带折角的纸页 + 类型色标 */
  const PAGE_SHAPE =
    '<path d="M6.2 2.7h6.9l5.9 5.9v11.7c0 .9-.7 1.6-1.6 1.6H6.2c-.9 0-1.6-.7-1.6-1.6V4.3c0-.9.7-1.6 1.6-1.6z" fill="#fffdf8" stroke="#d5cdb4" stroke-width="1.1" stroke-linejoin="round"/>' +
    '<path d="M13.1 2.9v4.3c0 .8.6 1.4 1.4 1.4h4.3" fill="#efe7cf" stroke="#d5cdb4" stroke-width="1.1" stroke-linejoin="round"/>';

  const KIND_COLOR = {
    image: '#d08341', video: '#8f83b7', audio: '#8f83b7', pdf: '#c46d68',
    text: '#6d8fc4', code: '#6d8fc4', archive: '#9a8c63', doc: '#5c9b70', file: '#b3ab90',
  };

  const KIND_GLYPH = {
    image: (c) =>
      `<circle cx="9.3" cy="12.1" r="1.3" fill="${c}"/><path d="M6.9 18.5l3.1-4 2.3 2.7 1.7-2 3.1 3.3z" fill="${c}"/>`,
    video: (c) => `<path d="M9.7 11.5v6l5.1-3z" fill="${c}" stroke="${c}" stroke-width="1" stroke-linejoin="round"/>`,
    audio: (c) =>
      `<path d="M10.2 16.3v-5.2l4.6-1v5.2" fill="none" stroke="${c}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<circle cx="8.9" cy="16.3" r="1.4" fill="${c}"/><circle cx="13.5" cy="15.3" r="1.4" fill="${c}"/>`,
    pdf: (c) =>
      `<rect x="6.3" y="13.1" width="11.4" height="5.1" rx="1.3" fill="${c}"/>` +
      `<path d="M8.4 15.7h5.2" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/>`,
    text: (c) =>
      `<path d="M7.4 12.4h9M7.4 15h9M7.4 17.6h5.4" stroke="${c}" stroke-width="1.3" stroke-linecap="round"/>`,
    code: (c) =>
      `<path d="M9.7 12.3l-2.4 2.5 2.4 2.5M13.3 12.3l2.4 2.5-2.4 2.5M12.1 11.6l-1.2 6.4" fill="none" stroke="${c}" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>`,
    archive: (c) =>
      `<rect x="7" y="10.6" width="9" height="7.6" rx="1.3" fill="${c}" opacity=".2"/>` +
      `<path d="M11 9.8v6.8" stroke="${c}" stroke-width="1.9" stroke-dasharray="1.5 1.4" stroke-linecap="round"/>`,
    doc: (c) =>
      `<rect x="7.3" y="11.3" width="8.4" height="1.8" rx=".9" fill="${c}"/>` +
      `<path d="M7.4 15.4h8.2M7.4 17.8h5" stroke="${c}" stroke-width="1.25" stroke-linecap="round"/>`,
    file: (c) => `<path d="M7.4 13.4h9M7.4 16.4h6" stroke="${c}" stroke-width="1.25" stroke-linecap="round"/>`,
  };

  const ICON = { folder: svgIcon(FOLDER_SHAPE) };
  Object.keys(KIND_GLYPH).forEach((kind) => {
    ICON[kind] = svgIcon(PAGE_SHAPE + KIND_GLYPH[kind](KIND_COLOR[kind]));
  });

  const stroke20 = (inner) =>
    svgIcon(
      `<g fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${inner}</g>`,
      20
    );

  const CHEVRON = stroke20('<path d="M7.8 5.2 12.6 10l-4.8 4.8"/>');

  const QUICK_ICON = {
    home: stroke20('<path d="M3.2 9.6 10 3.8l6.8 5.8v6.6a1 1 0 0 1-1 1h-3.4v-4.3H7.6v4.3H4.2a1 1 0 0 1-1-1z"/>'),
    desktop: stroke20('<rect x="2.6" y="3.8" width="14.8" height="9.6" rx="1.4"/><path d="M7 16.6h6M10 13.4v3.2"/>'),
    documents: stroke20('<path d="M5.6 2.9h5.6l3.4 3.4v9.8a1 1 0 0 1-1 1H5.6a1 1 0 0 1-1-1V3.9a1 1 0 0 1 1-1z"/><path d="M7.3 10.6h5.4M7.3 13.2h5.4"/>'),
    downloads: stroke20('<path d="M10 3.4v8.4M6.6 8.8 10 12.2l3.4-3.4"/><path d="M3.6 14.2v1.6a1 1 0 0 0 1 1h10.8a1 1 0 0 0 1-1v-1.6"/>'),
    pictures: stroke20('<rect x="2.8" y="4.2" width="14.4" height="11.6" rx="1.6"/><circle cx="7.4" cy="8.2" r="1.2"/><path d="M3.4 14.4 7.6 10.4l2.6 2.5 2-1.9 4.2 3.6"/>'),
    movies: stroke20('<rect x="2.8" y="4.2" width="14.4" height="11.6" rx="1.6"/><path d="M8.4 7.6v5.2l4.4-2.6z"/>'),
    music: stroke20('<path d="M8 14.2V4.6l7-1.4v9.6"/><circle cx="6.1" cy="14.4" r="1.9"/><circle cx="13.1" cy="12.9" r="1.9"/>'),
    disk: stroke20('<rect x="2.8" y="5.4" width="14.4" height="9.2" rx="1.8"/><path d="M2.8 11.4h14.4"/><circle cx="14.7" cy="13.3" r=".6" fill="currentColor"/>'),
  };

  function iconEl(cls, markup) {
    const node = el('span', cls);
    node.innerHTML = markup;
    return node;
  }
  const entryIcon = (e) => iconEl('ico', e.isDir ? ICON.folder : ICON[e.kind] || ICON.file);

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
    fetch(`${BASE}/api/list?p=${encodeURIComponent(path)}`, {
      headers: { 'X-FB-Token': TOKEN },
    }).then(async (r) => {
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

  /* 版本号 = mtime + size。带上它之后地址与内容一一对应，服务端会回 immutable 强缓存，
     文件一改地址就变，所以重复打开图片/音频/PDF/文档都可以零往返命中。 */
  const entryVersion = (entry) => `${entry.mtime || 0}-${entry.size || 0}`;
  const entryUrl = (entry, dl) => fileUrl(entry.path, dl, entryVersion(entry));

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

  /* execCommand 兜底：剪贴板 API 不可用或被拒绝时使用，自身不抛错 */
  function legacyCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { /* 退回失败提示 */ }
    area.remove();
    return ok;
  }

  async function copyText(text, successMessage, failMessage) {
    if (!text) {
      toast('当前没有可复制的内容');
      return;
    }
    const done = () => toast(successMessage || `已复制：${text}`);
    const fail = () => toast(failMessage || `复制失败，路径：${text}`);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else if (!legacyCopy(text)) {
        return fail();
      }
      return done();
    } catch (_) {
      // 剪贴板 API 存在但被拒绝（权限策略、受限容器、自动化环境）时，退回 execCommand 再试一次
      if (legacyCopy(text)) return done();
      fail();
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
    // 窄屏下面包屑可横向滚动，默认滚到最右，保证当前目录名可见
    if (window.matchMedia('(max-width: 620px)').matches) box.scrollLeft = box.scrollWidth;
  }

  /* ---------- 主列表 ---------- */
  function renderList() {
    const box = $('#listing');
    box.innerHTML = '';
    state.visibleEntries = state.entries;
    box.appendChild(renderListHead());

    state.entries.forEach((e) => {
      box.appendChild(renderEntryRow(e));
    });
    if (!state.entries.length) box.appendChild(renderEmpty('这个文件夹是空的', '可以点击右上角「新建文件夹」创建目录'));

    updateStatus();
    updateSelectionControls();
  }

  function renderEmpty(title, hint) {
    const wrap = el('div', 'empty-state');
    wrap.appendChild(iconEl('empty-ico', ICON.folder));
    wrap.appendChild(el('div', 'empty-title', title));
    if (hint) wrap.appendChild(el('div', 'empty-hint', hint));
    return wrap;
  }

  function renderListHead() {
    const head = el('div', 'row head');
    const selectAll = el('input', 'row-select select-all');
    selectAll.type = 'checkbox';
    selectAll.title = '全选当前目录条目';
    selectAll.setAttribute('aria-label', '全选当前目录条目');
    selectAll.onchange = () => {
      const entries = state.visibleEntries || [];
      if (selectAll.checked) {
        entries.forEach((entry) => state.selectedEntries.set(entry.path, entry));
      } else {
        entries.forEach((entry) => state.selectedEntries.delete(entry.path));
      }
      document.querySelectorAll('#listing .row[data-path]').forEach((row) => {
        const checked = state.selectedEntries.has(row.dataset.path);
        const checkbox = row.querySelector('.row-select');
        if (checkbox) checkbox.checked = checked;
        row.classList.toggle('selected', checked || state.selectedPath === row.dataset.path);
      });
      updateSelectionControls();
      updateStatus();
    };
    head.appendChild(selectAll);
    head.appendChild(el('div', 'head-label', ''));
    head.appendChild(el('div', 'head-label', '名称'));
    head.appendChild(el('div', 'head-label time', '修改日期'));
    head.appendChild(el('div', 'head-label size align-right', '大小'));
    head.appendChild(el('div', 'head-label file-type', '种类'));
    head.appendChild(el('div', 'head-label align-right', '操作'));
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
    row.appendChild(entryIcon(e));
    const name = el('div', 'name');
    /* 文件夹和文件都占位一个箭头，保证两列名称左对齐 */
    const chevron = iconEl('folder-chevron', CHEVRON);
    if (!e.isDir) chevron.classList.add('placeholder');
    name.appendChild(chevron);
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
      downloadButton.href = entryUrl(e, true);
      downloadButton.download = '';
      downloadButton.title = `下载 ${e.name}`;
      downloadButton.setAttribute('aria-label', `下载 ${e.name}`);
      downloadButton.onclick = (ev) => ev.stopPropagation();
      actions.appendChild(downloadButton);
      if (/\.zip$/i.test(e.name)) {
        const extractButton = el('button', 'row-extract', '⤓ 解压');
        extractButton.type = 'button';
        extractButton.title = `解压 ${e.name}`;
        extractButton.setAttribute('aria-label', `解压 ${e.name}`);
        extractButton.onclick = (ev) => {
          ev.stopPropagation();
          openExtract(e);
        };
        actions.appendChild(extractButton);
      }
    }
    const copyButton = el('button', 'row-copy', '⧉ 路径');
    copyButton.type = 'button';
    copyButton.title = '复制完整路径';
    copyButton.setAttribute('aria-label', `复制 ${e.path} 的路径`);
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
    const deleteButton = el('button', 'row-delete', '✕ 删除');
    deleteButton.type = 'button';
    deleteButton.title = `永久删除 ${e.name}`;
    deleteButton.setAttribute('aria-label', `删除 ${e.name}`);
    deleteButton.onclick = (ev) => {
      ev.stopPropagation();
      openDelete([e]);
    };
    actions.appendChild(deleteButton);
    /* 窄屏（≤680px）只露出「下载」和「更多」，其余操作收进底部菜单，名称才有足够宽度 */
    const moreButton = el('button', 'row-more', '⋯');
    moreButton.type = 'button';
    moreButton.title = `更多操作：${e.name}`;
    moreButton.setAttribute('aria-label', `更多操作 ${e.name}`);
    moreButton.onclick = (ev) => {
      ev.stopPropagation();
      openRowActions(e);
    };
    actions.appendChild(moreButton);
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
    const entries = state.visibleEntries || state.entries;
    const dirs = entries.filter((e) => e.isDir).length;
    const files = entries.length - dirs;
    const count = state.selectedEntries.size;
    const box = $('#status');
    const query = $('#search').value.trim();
    box.textContent = query && entries !== state.entries
      ? `搜索 "${query}" 命中 ${entries.length} 项（最多 300 条）`
      : `${entries.length} 个条目（${dirs} 个文件夹，${files} 个文件）`;
    if (count) {
      box.appendChild(el('span', 'status-pill', `已选 ${count} 项`));
    } else {
      box.appendChild(el('span', 'status-hint', '点击一行预览文件，勾选后可批量移动、复制'));
    }
  }

  function updateSelectionControls() {
    const count = state.selectedEntries.size;
    const moveButton = $('#moveSelected');
    moveButton.disabled = count === 0;
    moveButton.textContent = count ? `移动（${count}）` : '移动';
    const copyButton = $('#copySelected');
    copyButton.disabled = count === 0;
    copyButton.textContent = count ? `复制到（${count}）` : '复制到';
    const deleteButton = $('#deleteSelected');
    deleteButton.disabled = count === 0;
    deleteButton.textContent = count ? `删除（${count}）` : '删除';
    const entries = state.visibleEntries || [];
    const selectedVisible = entries.filter((entry) => state.selectedEntries.has(entry.path)).length;
    const selectAll = $('#listing .select-all');
    if (selectAll) {
      selectAll.disabled = entries.length === 0;
      selectAll.checked = entries.length > 0 && selectedVisible === entries.length;
      selectAll.indeterminate = selectedVisible > 0 && selectedVisible < entries.length;
    }
  }

  function goParent() {
    if (state.parent) navigate(state.parent);
  }

  function updateNavigationControls() {
    const button = $('#goParent');
    if (!button) return;
    button.disabled = !state.parent;
    button.title = state.parent ? `返回上一级：${state.parent}` : '已在根目录';
  }

  /* ---------- 目录树 ---------- */
  function treeNode(path, label, depth) {
    const wrap = el('div', 'tree-node');
    const row = el('div', 'tree-row');
    const toggle = iconEl('tree-toggle', CHEVRON);
    row.appendChild(toggle);
    row.appendChild(iconEl('ico', ICON.folder));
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
      ['home', '主目录', home],
      ['desktop', '桌面', home + '/Desktop'],
      ['documents', '文稿', home + '/Documents'],
      ['downloads', '下载', home + '/Downloads'],
      ['pictures', '图片', home + '/Pictures'],
      ['movies', '影片', home + '/Movies'],
      ['music', '音乐', home + '/Music'],
    ];
    state.roots.filter((r) => r !== home).forEach((r) => items.push(['disk', r.replace('/Volumes/', '磁盘: '), r]));
    items.forEach(([ico, label, p]) => {
      const li = el('li');
      li.appendChild(iconEl('ico', QUICK_ICON[ico] || QUICK_ICON.disk));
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

  /* ---------- 收藏 ---------- */
  /* 收藏保存在部署机上（STATE_DIR/favorites.json），换设备、换浏览器都能看到同一份 */
  const STAR_PATH = 'M10 3.4l2 4.2 4.6.6-3.4 3.2.9 4.6L10 13.9l-4.1 2.1.9-4.6L3.4 8.2 8 7.6z';
  const STAR = stroke20(`<path d="${STAR_PATH}"/>`);
  const STAR_ON = svgIcon(
    `<path d="${STAR_PATH}" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>`,
    20
  );
  /* 收藏列表用线性文件夹：颜色跟随文字，高亮行里才不会被黄底吃掉 */
  const FAV_ICON = stroke20(
    '<path d="M2.8 6c0-.9.7-1.6 1.6-1.6h3.2c.4 0 .8.2 1.1.5l1 1.1h6.5c.9 0 1.6.7 1.6 1.6v6.8c0 .9-.7 1.6-1.6 1.6H4.4c-.9 0-1.6-.7-1.6-1.6z"/>'
  );

  const requestFavs = async (body) => {
    const res = await fetch(`${BASE}/api/favorites`, body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-FB-Token': TOKEN }, body: JSON.stringify(body) }
      : { headers: { 'X-FB-Token': TOKEN } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '收藏请求失败');
    return Array.isArray(data.favorites) ? data.favorites : [];
  };

  let favBusy = false;
  async function changeFav(p, action) {
    if (favBusy) return;
    favBusy = true;
    try {
      state.favs = await requestFavs({ path: p, action });
      renderFavs();
      toast(action === 'remove' ? '已取消收藏' : `已收藏：${p}`);
    } catch (err) {
      toast('收藏失败：' + err.message);
    } finally {
      favBusy = false;
    }
  }

  function toggleFav() {
    const p = state.path;
    if (!p) return;
    changeFav(p, state.favs.includes(p) ? 'remove' : 'add');
  }

  function updateFavToggle() {
    const button = $('#favToggle');
    if (!button) return;
    const on = !!state.path && state.favs.includes(state.path);
    button.innerHTML = on ? STAR_ON : STAR;
    button.classList.toggle('on', on);
    button.title = on ? '取消收藏当前目录' : '收藏当前目录';
    button.setAttribute('aria-pressed', String(on));
  }

  function markActiveFav() {
    document.querySelectorAll('#favs li[data-path]').forEach((li) => {
      li.classList.toggle('active', li.dataset.path === state.path);
    });
  }

  function renderFavs() {
    const ul = $('#favs');
    ul.innerHTML = '';
    if (!state.favs.length) {
      ul.appendChild(el('li', 'fav-empty', '点工具栏的星标，把当前目录收藏到这里'));
    }
    state.favs.forEach((p) => {
      const li = el('li');
      li.dataset.path = p;
      li.title = p;
      li.appendChild(iconEl('ico', FAV_ICON));
      li.appendChild(el('span', 'fav-label', p.slice(p.lastIndexOf('/') + 1) || p));
      const remove = el('button', 'fav-remove', '×');
      remove.type = 'button';
      remove.title = '取消收藏';
      remove.setAttribute('aria-label', `取消收藏 ${p}`);
      remove.onclick = (ev) => {
        ev.stopPropagation();
        changeFav(p, 'remove');
      };
      li.appendChild(remove);
      li.onclick = async () => {
        // 收藏可能指向已被改名或删除的目录，失败原因要提示出来而不是静默无反应
        const err = await navigate(p);
        if (err) toast('无法打开收藏：' + err.message);
      };
      ul.appendChild(li);
    });
    markActiveFav();
    updateFavToggle();
  }

  /* ---------- 导航 ---------- */
  /* 成功返回 null，失败返回 Error：调用方大多忽略返回值，
     需要知道结果的（比如路径跳转）据此决定要不要提示 */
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
      $('#hostTag').textContent = `可重命名、创建文件夹、移动、复制、删除文件和解压 ZIP · ${state.home}`;
      renderCrumbs(state.path, state.parent);
      renderList();
      updateNavigationControls();
      markActiveQuick(state.path);
      markActiveFav();
      updateFavToggle();
      if (!state.quickSet.size) { renderQuick(); markActiveQuick(state.path); state.quickSet.add(1); }
      history.replaceState(null, '', accessUrl(state.path));
      return null;
    } catch (err) {
      $('#status').textContent = '打开失败：' + err.message;
      return err;
    }
  }

  /* ---------- 跳转到指定目录 ---------- */
  function openGoto() {
    $('#gotoInput').value = state.path || state.home || '';
    $('#gotoModal').classList.remove('hidden');
    $('#gotoInput').focus();
    $('#gotoInput').select();
  }

  function closeGoto() {
    $('#gotoModal').classList.add('hidden');
  }

  async function saveGoto() {
    const target = $('#gotoInput').value.trim();
    if (!target) {
      toast('请输入要跳转的目录路径');
      return;
    }
    // 失败原因要留在弹窗里提示：navigate 自己只写状态栏，而状态栏被弹窗挡住
    const err = await navigate(target);
    if (err) {
      toast('无法打开：' + err.message);
      return;
    }
    closeGoto();
    toast(`已跳转到：${state.path}`);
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
      res = await fetch(`${BASE}/api/mkdir?p=${encodeURIComponent(target)}`, {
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
      item.appendChild(entryIcon(entry));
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

  /* ---------- 复制 ---------- */
  function openCopy() {
    const entries = [...state.selectedEntries.values()];
    if (!entries.length) {
      toast('请先选择要复制的条目');
      return;
    }
    $('#copyCount').textContent = `已选择 ${entries.length} 项`;
    const list = $('#copyList');
    list.innerHTML = '';
    entries.forEach((entry) => {
      const item = el('div', 'move-item');
      item.appendChild(entryIcon(entry));
      item.appendChild(el('span', '', entry.path));
      list.appendChild(item);
    });
    $('#copyInput').value = state.path || state.home;
    $('#copyModal').classList.remove('hidden');
    $('#copyInput').focus();
    $('#copyInput').select();
  }

  function closeCopy() {
    $('#copyModal').classList.add('hidden');
  }

  async function saveCopy() {
    const paths = [...state.selectedEntries.keys()];
    const destination = $('#copyInput').value.trim();
    if (!paths.length) {
      closeCopy();
      return;
    }
    if (!destination) {
      toast('目标文件夹不能为空');
      return;
    }
    let res;
    let body;
    try {
      res = await fetch(`${BASE}/api/copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FB-Token': TOKEN },
        body: JSON.stringify({ paths, destination }),
      });
      body = await res.json();
    } catch (e) {
      toast('复制失败：' + e.message);
      return;
    }
    if (!res.ok) {
      const detail = body.copied?.length ? `（已复制 ${body.copied.length} 项）` : '';
      toast('复制失败：' + (body.error || res.status) + detail);
      // 源文件还在，弹窗和勾选都保留，方便改目标路径后重试
      return;
    }
    closeCopy();
    const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
    const renamed = body.copied.some((item) => baseName(item.target) !== baseName(item.source));
    toast(`已复制 ${body.copied.length} 项到 ${body.destination}${renamed ? '（同名条目已自动加后缀）' : ''}`);
    navigate(state.path || state.home);
  }

  /* ---------- 解压 ---------- */
  let pendingExtract = null;

  function openExtract(entry) {
    pendingExtract = entry;
    const list = $('#extractList');
    list.innerHTML = '';
    const item = el('div', 'move-item');
    item.appendChild(entryIcon(entry));
    item.appendChild(el('span', '', entry.path));
    list.appendChild(item);
    // 默认解压到压缩包所在的目录
    $('#extractInput').value = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/';
    $('#extractModal').classList.remove('hidden');
    $('#extractInput').focus();
    $('#extractInput').select();
  }

  function closeExtract() {
    pendingExtract = null;
    $('#extractModal').classList.add('hidden');
  }

  async function saveExtract() {
    const entry = pendingExtract;
    if (!entry) {
      closeExtract();
      return;
    }
    const destination = $('#extractInput').value.trim();
    if (!destination) {
      toast('目标文件夹不能为空');
      return;
    }
    // 大压缩包可能要解压很久，期间禁用按钮，避免重复提交多出一份 -V1 副本
    const save = $('#extractSave');
    save.disabled = true;
    save.textContent = '解压中…';
    let res;
    let body;
    try {
      res = await fetch(`${BASE}/api/extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FB-Token': TOKEN },
        body: JSON.stringify({ path: entry.path, destination }),
      });
      body = await res.json();
    } catch (e) {
      toast('解压失败：' + e.message);
      return;
    } finally {
      save.disabled = false;
      save.textContent = '确认解压';
    }
    if (!res.ok) {
      toast('解压失败：' + (body.error || res.status));
      return;
    }
    closeExtract();
    const skipped = body.skipped?.length ? `，跳过 ${body.skipped.length} 项` : '';
    toast(`已解压 ${body.extracted.length} 项到 ${body.destination}${skipped}`);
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

  /* ---------- 窄屏「更多」操作菜单 ---------- */
  function openRowActions(entry) {
    $('#actionTitle').textContent = entry.name;
    const list = $('#actionList');
    list.innerHTML = '';
    const add = (label, cls, run) => {
      const button = el('button', `action-item${cls ? ' ' + cls : ''}`, label);
      button.type = 'button';
      button.onclick = (ev) => {
        ev.stopPropagation();
        closeRowActions();
        run();
      };
      list.appendChild(button);
    };
    if (!entry.isDir) {
      add('↓ 下载', '', () => {
        const link = document.createElement('a');
        link.href = entryUrl(entry, true);
        link.download = '';
        document.body.appendChild(link);
        link.click();
        link.remove();
      });
      if (/\.zip$/i.test(entry.name)) add('⤓ 解压 ZIP', '', () => openExtract(entry));
    }
    add('⧉ 复制路径', '', () => copyText(entry.path));
    add('✎ 重命名', '', () => openRename(entry));
    add('✕ 删除', 'danger', () => openDelete([entry]));
    $('#actionModal').classList.remove('hidden');
  }

  function closeRowActions() {
    $('#actionModal').classList.add('hidden');
  }

  /* ---------- 删除 ---------- */
  /* 删除后清掉与该路径相关的内存缓存；删的是目录时要连同子树一起清 */
  function forgetPath(p) {
    state.selectedEntries.delete(p);
    const gone = (key) => key === p || key.startsWith(`${p}\0`) || key.startsWith(`${p}/`);
    for (const key of [...state.textCache.keys()]) if (gone(key)) state.textCache.delete(key);
    for (const key of [...state.videoCache.keys()]) if (gone(key)) state.videoCache.delete(key);
    if (state.selectedPath && gone(state.selectedPath)) state.selectedPath = null;
    if (state.previewEntry && gone(state.previewEntry.path)) closePreview();
  }

  let pendingDelete = [];

  function openDelete(entries) {
    if (!entries.length) {
      toast('请先选择要删除的条目');
      return;
    }
    pendingDelete = entries;
    $('#deleteCount').textContent = `将永久删除 ${entries.length} 项`;
    const list = $('#deleteList');
    list.innerHTML = '';
    entries.forEach((entry) => {
      const item = el('div', 'move-item');
      item.appendChild(entryIcon(entry));
      item.appendChild(el('span', '', entry.path));
      list.appendChild(item);
    });
    $('#deleteModal').classList.remove('hidden');
    $('#deleteCancel').focus();
  }

  function closeDelete() {
    pendingDelete = [];
    $('#deleteModal').classList.add('hidden');
  }

  async function saveDelete() {
    const paths = pendingDelete.map((entry) => entry.path);
    if (!paths.length) {
      closeDelete();
      return;
    }
    let res;
    let body;
    try {
      res = await fetch(`${BASE}/api/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FB-Token': TOKEN },
        body: JSON.stringify({ paths }),
      });
      body = await res.json();
    } catch (e) {
      toast('删除失败：' + e.message);
      return;
    }
    // 部分成功也要清掉已删项的缓存并刷新，否则界面上会留下已经消失的条目
    const deleted = Array.isArray(body.deleted) ? body.deleted : [];
    deleted.forEach((item) => forgetPath(item.path));
    if (!res.ok) {
      const detail = deleted.length ? `（已删除 ${deleted.length} 项）` : '';
      toast('删除失败：' + (body.error || res.status) + detail);
      if (deleted.length) await navigate(state.path || state.home);
      return;
    }
    closeDelete();
    toast(`已删除 ${deleted.length} 项`);
    navigate(state.path || state.home);
  }

  /* ---------- Markdown / HTML 渲染 ---------- */
  /* 文件内容不可信：渲染结果一律走白名单清洗，HTML 走 sandbox iframe，
     绝不能让文档里的脚本拿到页面中的访问令牌。 */
  const RENDER_EXT = new Set(['.md', '.markdown', '.html', '.htm']);
  const SAFE_TAGS = new Set([
    'P', 'BR', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'STRONG', 'B', 'EM', 'I', 'DEL', 'S', 'U',
    'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'A', 'IMG', 'TABLE', 'THEAD', 'TBODY', 'TFOOT',
    'TR', 'TH', 'TD', 'CAPTION', 'SPAN', 'DIV', 'SUP', 'SUB', 'KBD', 'DETAILS', 'SUMMARY', 'INPUT',
    'FIGURE', 'FIGCAPTION', 'DL', 'DT', 'DD', 'ABBR', 'MARK', 'SMALL', 'Q', 'CITE', 'VAR', 'SAMP',
    'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'TIME', 'ADDRESS', 'HGROUP',
  ]);
  /* 这些标签连同子树一起丢弃（脚本、样式、嵌入对象、表单） */
  const DROP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'OBJECT', 'EMBED', 'IFRAME', 'FRAME', 'FRAMESET',
    'LINK', 'META', 'BASE', 'FORM', 'SVG', 'MATH', 'APPLET', 'AUDIO', 'VIDEO', 'SOURCE', 'TRACK',
    'CANVAS', 'BUTTON', 'SELECT', 'TEXTAREA', 'OPTION', 'PICTURE', 'DIALOG', 'SLOT',
  ]);
  const SAFE_ATTRS = new Set([
    'href', 'src', 'alt', 'title', 'width', 'height', 'colspan', 'rowspan', 'align', 'start',
    'reversed', 'type', 'checked', 'disabled', 'id', 'open', 'datetime', 'lang', 'dir', 'span',
  ]);

  const resolvePath = (baseDir, rel) => {
    const out = [];
    for (const seg of (rel.startsWith('/') ? rel : baseDir + '/' + rel).split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { out.pop(); continue; }
      out.push(seg);
    }
    return out.length ? '/' + out.join('/') : null;
  };

  /* 绝对地址只放行 http(s)/mailto/ftp/tel；相对地址换算成文件接口地址 */
  const resolveRef = (raw, baseDir, allowData) => {
    const v = (raw || '').trim();
    if (!v || v.startsWith('#')) return v || null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('//')) {
      if (/^(https?:|mailto:|ftp:|tel:)/i.test(v)) return v;
      if (allowData && /^data:image\/(png|jpe?g|gif|webp|bmp|avif);/i.test(v)) return v;
      return null;
    }
    const pathPart = v.split(/[?#]/)[0];
    let decoded = pathPart;
    try { decoded = decodeURIComponent(pathPart); } catch (_) { /* 非法转义就按原样处理 */ }
    const target = resolvePath(baseDir, decoded);
    return target ? fileUrl(target) : null;
  };

  /* 把 HTML 字符串清洗成安全片段：白名单外的标签丢弃或拆壳，事件属性与危险协议一律剔除 */
  function sanitizeHtml(html, baseDir) {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const walk = (node, out) => {
      for (const child of [...node.childNodes]) {
        if (child.nodeType === 3) {
          out.appendChild(document.createTextNode(child.nodeValue));
          continue;
        }
        if (child.nodeType !== 1) continue;
        const tag = child.tagName;
        if (DROP_TAGS.has(tag)) continue;
        if (!SAFE_TAGS.has(tag)) { walk(child, out); continue; }
        const node2 = document.createElement(tag.toLowerCase());
        for (const attr of [...child.attributes]) {
          const name = attr.name.toLowerCase();
          if (!SAFE_ATTRS.has(name)) continue;
          if (name === 'href' || name === 'src') {
            const url = resolveRef(attr.value, baseDir, name === 'src');
            if (!url) continue;
            node2.setAttribute(name, url);
            if (name === 'href') {
              node2.setAttribute('target', '_blank');
              node2.setAttribute('rel', 'noopener noreferrer');
            }
            continue;
          }
          if (name === 'type' && node2.tagName === 'INPUT' && attr.value !== 'checkbox') continue;
          node2.setAttribute(name, attr.value);
        }
        walk(child, node2);
        out.appendChild(node2);
      }
    };
    const frag = document.createDocumentFragment();
    walk(parsed.body, frag);
    return frag;
  }

  /* 极简 Markdown：标题、段落、列表、任务项、引用、围栏代码、表格、分割线、
     行内强调/代码/链接/图片。原始 HTML 片段原样透出，交给 sanitizeHtml 裁决。 */
  function mdToHtml(src) {
    const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const inline = (text) => {
      let out = '';
      let i = 0;
      while (i < text.length) {
        const rest = text.slice(i);
        const prev = i > 0 ? text[i - 1] : '';
        let m;
        if ((m = rest.match(/^(`+)([\s\S]*?)\1/))) {
          out += '<code>' + esc(m[2].replace(/^ | $/g, '')) + '</code>';
        } else if ((m = rest.match(/^!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"([^"]*)")?\s*\)/))) {
          out += `<img src="${esc(m[2])}" alt="${esc(m[1])}"${m[3] ? ` title="${esc(m[3])}"` : ''}>`;
        } else if ((m = rest.match(/^\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"([^"]*)")?\s*\)/))) {
          out += `<a href="${esc(m[2])}"${m[3] ? ` title="${esc(m[3])}"` : ''}>${inline(m[1])}</a>`;
        } else if ((m = rest.match(/^<((?:https?|mailto|ftp):[^>\s]+)>/))) {
          out += `<a href="${esc(m[1])}">${esc(m[1])}</a>`;
        } else if ((m = rest.match(/^(https?:\/\/[^\s<]+)/))) {
          out += `<a href="${esc(m[1])}">${esc(m[1])}</a>`;
        } else if ((m = rest.match(/^(\*\*|__)(?=\S)([\s\S]*?\S)\1/))) {
          out += '<strong>' + inline(m[2]) + '</strong>';
        } else if ((m = rest.match(/^~~(?=\S)([\s\S]*?\S)~~/))) {
          out += '<del>' + inline(m[1]) + '</del>';
        } else if ((m = rest.match(/^(\*)(?=\S)([\s\S]*?\S)\1/))) {
          out += '<em>' + inline(m[2]) + '</em>';
        } else if ((m = rest.match(/^(_)(?=\S)([\s\S]*?\S)\1/)) && !/[\w]/.test(prev)) {
          out += '<em>' + inline(m[2]) + '</em>';
        } else if ((m = rest.match(/^\\([\\`*_{}[\]()#+\-.!>~|])/))) {
          out += esc(m[1]);
        } else if ((m = rest.match(/^<\/?[a-zA-Z][^>]*>/))) {
          out += m[0];
        } else {
          out += esc(text[i]);
          i += 1;
          continue;
        }
        i += m[0].length;
      }
      return out;
    };

    const splitRow = (line) => {
      const cells = [];
      let cur = '';
      const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
      for (let k = 0; k < s.length; k += 1) {
        if (s[k] === '\\' && s[k + 1] === '|') { cur += '|'; k += 1; continue; }
        if (s[k] === '|') { cells.push(cur.trim()); cur = ''; continue; }
        cur += s[k];
      }
      cells.push(cur.trim());
      return cells;
    };
    const isTableSep = (line) => line.includes('-') && /^\s{0,3}\|?(\s*:?-{1,}:?\s*\|)+\s*:?-{1,}:?\s*\|?\s*$/.test(line);
    const listMatch = (line) => line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+([\s\S]*)$/);
    const fenceMatch = (line) => line.match(/^\s{0,3}(`{3,}|~{3,})\s*([\w+#-]*)\s*$/);
    const startsBlock = (line) =>
      !line.trim() ||
      /^\s{0,3}#{1,6}\s/.test(line) ||
      /^\s{0,3}>/.test(line) ||
      /^\s{0,3}</.test(line) ||
      /^\s{0,3}([-*_])\s*(\1\s*){2,}$/.test(line) ||
      !!fenceMatch(line) ||
      !!listMatch(line);

    const renderList = (buf) => {
      const items = [];
      let cur = null;
      for (const line of buf) {
        const m = listMatch(line);
        if (m && (!cur || m[1].length <= cur.indent)) {
          if (cur) items.push(cur);
          cur = { indent: m[1].length, ordered: /\d/.test(m[2]), marker: m[2], lines: [m[3]] };
        } else if (cur) {
          cur.lines.push(line.replace(new RegExp('^\\s{0,' + (cur.indent + 2) + '}'), ''));
        } else {
          cur = { indent: 0, ordered: false, marker: '-', lines: [line] };
        }
      }
      if (cur) items.push(cur);
      const ordered = items[0].ordered;
      const startNum = parseInt(items[0].marker, 10);
      const startAttr = ordered && startNum > 1 ? ` start="${startNum}"` : '';
      const body = items.map((item) => {
        const [first, ...rest] = item.lines;
        let prefix = '';
        let head = first;
        const task = first.match(/^\[([ xX])\]\s+([\s\S]*)$/);
        if (task) {
          prefix = `<input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}>`;
          head = task[2];
        }
        const tail = rest.join('\n');
        return `<li>${prefix}${inline(head)}${tail.trim() ? mdToHtml(tail) : ''}</li>`;
      }).join('');
      const tag = ordered ? 'ol' : 'ul';
      return `<${tag}${startAttr}>${body}</${tag}>`;
    };

    const lines = src.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i += 1; continue; }

      const fence = fenceMatch(line);
      if (fence) {
        const mark = fence[1][0];
        const closeRe = new RegExp('^\\s{0,3}' + mark + '{' + fence[1].length + ',}\\s*$');
        const buf = [];
        i += 1;
        while (i < lines.length && !closeRe.test(lines[i])) { buf.push(lines[i]); i += 1; }
        i += 1;
        out.push(`<pre><code${fence[2] ? ` data-lang="${esc(fence[2])}"` : ''}>${esc(buf.join('\n'))}</code></pre>`);
        continue;
      }

      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (heading) {
        const level = heading[1].length;
        out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        i += 1;
        continue;
      }

      if (/^\s{0,3}([-*_])\s*(\1\s*){2,}$/.test(line)) { out.push('<hr>'); i += 1; continue; }

      if (/^\s{0,3}>/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i += 1;
        }
        out.push('<blockquote>' + mdToHtml(buf.join('\n')) + '</blockquote>');
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const header = splitRow(line);
        const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) { rows.push(splitRow(lines[i])); i += 1; }
        const cell = (tag, text, idx) => `<${tag}${aligns[idx] ? ` align="${aligns[idx]}"` : ''}>${inline(text)}</${tag}>`;
        const head = '<thead><tr>' + header.map((c, idx) => cell('th', c, idx)).join('') + '</tr></thead>';
        const tbody = '<tbody>' + rows.map((r) => '<tr>' + header.map((_, idx) => cell('td', r[idx] || '', idx)).join('') + '</tr>').join('') + '</tbody>';
        out.push(`<table>${head}${tbody}</table>`);
        continue;
      }

      if (listMatch(line)) {
        const buf = [];
        while (i < lines.length && (listMatch(lines[i]) || (lines[i].trim() && /^\s{2,}/.test(lines[i])))) {
          buf.push(lines[i]);
          i += 1;
        }
        out.push(renderList(buf));
        continue;
      }

      if (/^\s{0,3}</.test(line)) {
        const buf = [];
        while (i < lines.length && lines[i].trim()) { buf.push(lines[i]); i += 1; }
        out.push(buf.join('\n'));
        continue;
      }

      const buf = [];
      while (i < lines.length && !startsBlock(lines[i])) { buf.push(lines[i]); i += 1; }
      out.push('<p>' + inline(buf.join('\n')) + '</p>');
    }
    return out.join('\n');
  }

  /* HTML 文件：保留排版与样式，剔除脚本和事件属性，相对资源换算成文件接口地址，
     最后放进 sandbox iframe（无脚本、无同源）里呈现 */
  function prepareHtmlDocument(text, baseDir) {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    doc.querySelectorAll('script, noscript, template, object, embed, iframe, frame, frameset, applet, base')
      .forEach((n) => n.remove());
    const rewriteCss = (css) => css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, v) => {
      const url = resolveRef(v, baseDir, true);
      return url ? `url(${q}${url}${q})` : m;
    });
    for (const node of doc.querySelectorAll('*')) {
      for (const attr of [...node.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) { node.removeAttribute(attr.name); continue; }
        if (name === 'style') { node.setAttribute('style', rewriteCss(attr.value)); continue; }
        if (['src', 'href', 'poster', 'data', 'srcset'].includes(name)) {
          const url = resolveRef(attr.value, baseDir, true);
          if (url) node.setAttribute(attr.name, url); else node.removeAttribute(attr.name);
        }
      }
      if (node.tagName === 'STYLE') node.textContent = rewriteCss(node.textContent);
    }
    return '<!DOCTYPE html>' + doc.documentElement.outerHTML;
  }

  /* ---------- 预览 ---------- */
  /* 预览宽度可拖拽调整并记住；展开模式下预览占满整屏 */
  const PV_WIDTH_KEY = 'rf-preview-width';
  const PV_MIN = 320;
  const pvMaxWidth = () => Math.max(PV_MIN, window.innerWidth - 420);

  /* 文档类文本用比例字体阅读；日志、CSV 这类靠空格对齐的保持等宽。
     切换结果按扩展名记住，可在预览工具栏随时改。 */
  const PV_FONT_KEY = 'rf-preview-mono';
  const DOC_EXT = new Set(['.md', '.markdown', '.txt', '.text', '.rst', '.adoc', '.org']);
  const extOf = (name) => {
    const i = name.lastIndexOf('.');
    return i > 0 ? name.slice(i).toLowerCase() : '';
  };
  const readMonoMap = () => {
    try {
      const raw = JSON.parse(localStorage.getItem(PV_FONT_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) { return {}; }
  };
  const isMonoPreview = (name) => {
    const ext = extOf(name);
    const saved = readMonoMap()[ext];
    return typeof saved === 'boolean' ? saved : !DOC_EXT.has(ext);
  };
  function applyPreviewFont() {
    const e = state.previewEntry;
    const pre = $('#pvBody pre');
    const button = $('#pvFont');
    if (!e || !pre) return;
    const mono = isMonoPreview(e.name);
    pre.classList.toggle('text', mono);
    pre.classList.toggle('doc', !mono);
    button.classList.toggle('active', mono);
    button.title = mono ? '切换为比例字体（更适合阅读）' : '切换为等宽字体（适合靠空格对齐的日志、表格）';
    button.setAttribute('aria-label', button.title);
  }
  function togglePreviewFont() {
    const e = state.previewEntry;
    if (!e) return;
    const ext = extOf(e.name);
    const map = readMonoMap();
    map[ext] = !isMonoPreview(e.name);
    try { localStorage.setItem(PV_FONT_KEY, JSON.stringify(map)); } catch (_) { /* 隐私模式下忽略 */ }
    applyPreviewFont();
  }

  function setPreviewWidth(px, persist) {
    const width = Math.min(Math.max(Math.round(px), PV_MIN), pvMaxWidth());
    document.documentElement.style.setProperty('--pv-width', width + 'px');
    if (persist) {
      try { localStorage.setItem(PV_WIDTH_KEY, String(width)); } catch (_) { /* 隐私模式下忽略 */ }
    }
    return width;
  }

  function currentPreviewWidth() {
    return parseInt(getComputedStyle(document.documentElement).getPropertyValue('--pv-width'), 10) || 0;
  }

  function setPreviewWide(wide) {
    document.body.classList.toggle('preview-wide', wide);
    const button = $('#pvExpand');
    button.classList.toggle('active', wide);
    button.title = wide ? '还原预览宽度' : '展开预览';
    button.setAttribute('aria-label', button.title);
  }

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

  /* 文本正文 LRU：同页面内重开文档直接渲染，不必再走一趟隧道 */
  const TEXT_CACHE_LIMIT = 12;
  function rememberText(key, value) {
    state.textCache.delete(key);
    state.textCache.set(key, value);
    while (state.textCache.size > TEXT_CACHE_LIMIT) {
      const oldestKey = state.textCache.keys().next().value;
      if (oldestKey === undefined) break;
      state.textCache.delete(oldestKey);
    }
  }

  function closePreview() {
    detachActiveVideo();
    setPreviewWide(false);
    state.previewEntry = null;
    state.previewText = null;
    state.previewTruncated = false;
    state.previewRendered = false;
    $('#pvFont').classList.add('hidden');
    $('#pvRender').classList.add('hidden');
    $('#pvCopy').classList.add('hidden');
    $('#preview').classList.add('hidden');
    $('#pvBody').innerHTML = '';
  }

  /* 按当前模式重建预览正文：渲染（md/html）或源码 */
  function renderPreviewBody() {
    const e = state.previewEntry;
    const text = state.previewText;
    if (!e || text == null) return;
    const body = $('#pvBody');
    const ext = extOf(e.name);
    const canRender = RENDER_EXT.has(ext);
    const rendered = canRender && state.previewRendered;
    const baseDir = e.path.slice(0, e.path.lastIndexOf('/')) || '/';
    body.innerHTML = '';

    if (rendered && (ext === '.html' || ext === '.htm')) {
      const frame = el('iframe', 'pv-frame');
      frame.setAttribute('sandbox', '');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.srcdoc = prepareHtmlDocument(text, baseDir);
      body.appendChild(frame);
    } else if (rendered) {
      const doc = el('div', 'pv-doc');
      doc.appendChild(sanitizeHtml(mdToHtml(text), baseDir));
      body.appendChild(doc);
    } else {
      const pre = el('pre', e.kind === 'code' ? 'code' : 'text', text);
      body.appendChild(pre);
    }

    // 渲染态下字体切换无意义，隐藏 Aa
    $('#pvFont').classList.toggle('hidden', e.kind !== 'text' || rendered);
    if (e.kind === 'text' && !rendered) applyPreviewFont();
    const button = $('#pvRender');
    button.classList.toggle('hidden', !canRender);
    button.classList.toggle('active', rendered);
    button.title = rendered ? '查看源码' : '渲染为富文本';
    button.setAttribute('aria-label', button.title);
  }

  async function copyPreviewText() {
    const e = state.previewEntry;
    if (!e || state.previewText == null) {
      toast('当前没有可复制的文档内容');
      return;
    }
    let text = state.previewText;
    let note = `已复制全文（${text.length} 个字符）`;
    if (state.previewTruncated) {
      try {
        // 不带版本号：正文可能刚被改过，交给 ETag 协商，命中时只回 304 不重传
        text = await (await fetch(fileUrl(e.path))).text();
        note = `已复制完整全文（${text.length} 个字符）`;
      } catch (_) {
        note = `已复制预览部分（预览过长被截断）`;
      }
    }
    copyText(text, note, '复制失败，请手动选中后复制');
  }

  async function openPreview(e) {
    state.selectedPath = e.path;
    state.previewEntry = e;
    state.previewText = null;
    state.previewTruncated = false;
    state.previewRendered = RENDER_EXT.has(extOf(e.name));
    const pv = $('#preview');
    pv.classList.remove('hidden');
    $('#pvFont').classList.add('hidden');
    $('#pvRender').classList.add('hidden');
    $('#pvCopy').classList.add('hidden');
    $('#pvTitle').textContent = e.name;
    $('#pvMeta').textContent = `${e.path} · ${fmtSize(e.size)} · ${fmtTime(e.mtime)}`;
    const dl = $('#pvDownload');
    dl.href = entryUrl(e, true);
    const body = $('#pvBody');
    detachActiveVideo();
    body.innerHTML = '';

    const kind = e.kind;
    if (kind === 'image') {
      const img = el('img');
      img.src = entryUrl(e);
      img.alt = e.name;
      body.appendChild(img);
    } else if (kind === 'video') {
      const key = `${e.path}\0${entryVersion(e)}`;
      let v = state.videoCache.get(key)?.element;
      if (!v) {
        v = el('video');
        v.src = entryUrl(e);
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
      a.src = entryUrl(e);
      body.appendChild(a);
    } else if (kind === 'pdf') {
      const f = el('iframe');
      f.src = entryUrl(e);
      body.appendChild(f);
    } else if (kind === 'text' || kind === 'code') {
      if (e.size > 512 * 1024) {
        body.appendChild(el('div', 'pv-empty', '文件较大（' + fmtSize(e.size) + '），仅支持下载查看'));
      } else {
        $('#pvCopy').classList.remove('hidden');
        const key = `${e.path}\0${entryVersion(e)}`;
        const cached = state.textCache.get(key);
        if (cached) {
          // 同一页面内重开：直接用内存里的正文，不发请求
          state.textCache.delete(key);
          state.textCache.set(key, cached);
          state.previewText = cached.text;
          state.previewTruncated = cached.truncated;
          renderPreviewBody();
        } else {
          const pre = el('pre', kind === 'code' ? 'code' : 'text', '加载中…');
          body.appendChild(pre);
          if (kind === 'text') applyPreviewFont();
          // 不带版本号：正文可能刚被改过，交给 ETag 协商，命中时只回 304 不重传
          fetch(fileUrl(e.path)).then((r) => r.text()).then((t) => {
            const truncated = t.length > 200000;
            const text = truncated ? t.slice(0, 200000) + '\n…（已截断）' : t;
            rememberText(key, { text, truncated });
            if (state.previewEntry !== e) return; // 期间已切到别的文件
            state.previewTruncated = truncated;
            state.previewText = text;
            renderPreviewBody();
          }).catch(() => { pre.textContent = '读取失败'; });
        }
      }
    } else {
      body.appendChild(el('div', 'pv-empty', '该类型暂不支持预览，可点击右上角"下载"'));
    }
  }

  /* ---------- 搜索 ---------- */
  async function doSearch(q) {
    if (!q.trim()) return navigate(state.path || state.home);
    state.selectedEntries.clear();
    const box = $('#listing');
    box.innerHTML = '';
    state.visibleEntries = [];
    box.appendChild(renderListHead());
    $('#status').textContent = '搜索中…';
    try {
      const r = await fetch(`${BASE}/api/search?q=${encodeURIComponent(q)}&p=${encodeURIComponent(state.home)}`, {
        headers: { 'X-FB-Token': TOKEN },
      });
      const j = await r.json();
      state.visibleEntries = j.results;
      updateSelectionControls();
      $('#status').textContent = `搜索 "${q}" 命中 ${j.results.length} 项（最多 300 条）`;
      j.results.forEach((e) => {
        box.appendChild(renderEntryRow(e));
      });
      if (!j.results.length) box.appendChild(renderEmpty('没有找到匹配的文件', '换个关键词试试，或按 Esc 返回目录'));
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
  $('#pvFont').onclick = togglePreviewFont;
  $('#pvCopy').onclick = copyPreviewText;
  $('#pvRender').onclick = () => {
    state.previewRendered = !state.previewRendered;
    renderPreviewBody();
  };
  $('#pvExpand').onclick = () => setPreviewWide(!document.body.classList.contains('preview-wide'));

  const pvHandle = $('#pvResize');
  let pvDragId = null;
  pvHandle.addEventListener('pointerdown', (ev) => {
    pvDragId = ev.pointerId;
    try { pvHandle.setPointerCapture(ev.pointerId); } catch (_) { /* 合成事件无捕获目标时忽略 */ }
    document.body.classList.add('resizing');
    ev.preventDefault();
  });
  pvHandle.addEventListener('pointermove', (ev) => {
    if (pvDragId !== ev.pointerId) return;
    setPreviewWidth(window.innerWidth - ev.clientX, false);
  });
  const endPreviewDrag = (ev) => {
    if (pvDragId !== ev.pointerId) return;
    pvDragId = null;
    document.body.classList.remove('resizing');
    const width = currentPreviewWidth();
    if (width) setPreviewWidth(width, true);
  };
  pvHandle.addEventListener('pointerup', endPreviewDrag);
  pvHandle.addEventListener('pointercancel', endPreviewDrag);
  pvHandle.addEventListener('dblclick', () => {
    document.documentElement.style.removeProperty('--pv-width');
    try { localStorage.removeItem(PV_WIDTH_KEY); } catch (_) { /* 忽略 */ }
  });
  window.addEventListener('resize', () => {
    const width = currentPreviewWidth();
    if (width) setPreviewWidth(width, false);
  });
  try {
    const savedWidth = parseInt(localStorage.getItem(PV_WIDTH_KEY) || '0', 10);
    if (savedWidth) setPreviewWidth(savedWidth, false);
  } catch (_) { /* 忽略 */ }

  $('#settingsBtn').onclick = openSettings;
  $('#settingsClose').onclick = closeSettings;
  $('#settingsCancel').onclick = closeSettings;
  $('#tokenSave').onclick = saveToken;
  $('#renameClose').onclick = closeRename;
  $('#renameCancel').onclick = closeRename;
  $('#renameSave').onclick = saveRename;
  $('#goParent').onclick = goParent;
  $('#gotoOpen').onclick = openGoto;
  $('#favToggle').onclick = toggleFav;
  $('#gotoClose').onclick = closeGoto;
  $('#gotoCancel').onclick = closeGoto;
  $('#gotoSave').onclick = saveGoto;
  $('#newFolder').onclick = openFolder;
  $('#folderClose').onclick = closeFolder;
  $('#folderCancel').onclick = closeFolder;
  $('#folderSave').onclick = saveFolder;
  $('#moveSelected').onclick = openMove;
  $('#moveClose').onclick = closeMove;
  $('#moveCancel').onclick = closeMove;
  $('#moveSave').onclick = saveMove;
  $('#copySelected').onclick = openCopy;
  $('#copyClose').onclick = closeCopy;
  $('#copyCancel').onclick = closeCopy;
  $('#copySave').onclick = saveCopy;
  $('#extractClose').onclick = closeExtract;
  $('#extractCancel').onclick = closeExtract;
  $('#extractSave').onclick = saveExtract;
  $('#deleteSelected').onclick = () => openDelete([...state.selectedEntries.values()]);
  $('#actionClose').onclick = closeRowActions;
  $('#actionCancel').onclick = closeRowActions;
  // 点菜单外的遮罩也关闭（底部菜单的常规手势）
  $('#actionModal').addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) closeRowActions();
  });
  $('#deleteClose').onclick = closeDelete;
  $('#deleteCancel').onclick = closeDelete;
  $('#deleteSave').onclick = saveDelete;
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
  $('#copyInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') saveCopy();
    if (ev.key === 'Escape') closeCopy();
  });
  $('#extractInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') saveExtract();
    if (ev.key === 'Escape') closeExtract();
  });
  // 只接管 Enter：Escape 交给全局监听，避免同一个按键既关弹窗又关预览
  $('#gotoInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') saveGoto();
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
      else if (!$('#actionModal').classList.contains('hidden')) closeRowActions();
      else if (!$('#renameModal').classList.contains('hidden')) closeRename();
      else if (!$('#folderModal').classList.contains('hidden')) closeFolder();
      else if (!$('#moveModal').classList.contains('hidden')) closeMove();
      else if (!$('#copyModal').classList.contains('hidden')) closeCopy();
      else if (!$('#extractModal').classList.contains('hidden')) closeExtract();
      else if (!$('#deleteModal').classList.contains('hidden')) closeDelete();
      else if (!$('#gotoModal').classList.contains('hidden')) closeGoto();
      else closePreview();
    }
  });

  api(state.home).then(async (d) => {
    state.roots = d.roots; state.home = d.home;
    renderQuick(); renderTree();
    // 收藏加载失败不影响浏览：侧栏先按空列表渲染，接口恢复后刷新即可
    try { state.favs = await requestFavs(); } catch (_) { state.favs = []; }
    renderFavs();
    navigate(initialPath || d.home);
  }).catch((err) => {
    document.body.innerHTML = `<div style="padding:40px;font-family:sans-serif">打开失败：${err.message}<br><br>请使用带 ?k=密钥 的链接访问。</div>`;
  });
})();
