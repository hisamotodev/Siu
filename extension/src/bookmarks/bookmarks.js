import { buildBookmarksHtml, parseBookmarksHtml } from '../shared/bookmark-html.js';
import { icon } from '../shared/icons.js';
import {
  clear,
  faviconLetter,
  formatDateTime,
  h,
  hostnameOf,
  initPageNav,
  openExtensionPage,
  openTab,
  send,
  showToast,
  watchStorageChanges,
  watchVisibility,
} from '../shared/ui.js';

const $ = (id) => document.getElementById(id);
initPageNav('bookmarks');

let treeData = { source: '', canEdit: false, roots: [] };

$('btn-options').onclick = () => openExtensionPage('src/options/options.html');
$('btn-refresh').onclick = () => load();
$('btn-sync').onclick = handleSync;
$('btn-add-bm').onclick = handleAddBookmark;
$('btn-add-folder').onclick = handleAddFolder;
$('btn-export-html').onclick = handleExportHtml;
$('import-file').onchange = handleImportHtml;

let liveTimer = null;
function scheduleLiveReload() {
  if (liveTimer) return;
  liveTimer = setTimeout(() => {
    liveTimer = null;
    load({ live: true });
  }, 400);
}
watchStorageChanges(
  ['bookmarkSyncState', 'virtualBookmarks', 'syncStatus', 'vaultKey', 'settings', 'auth', 'repoConfig'],
  scheduleLiveReload,
  { delay: 250 },
);
watchVisibility(scheduleLiveReload);
if (chrome.bookmarks) {
  for (const eventName of ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered', 'onImportEnded']) {
    if (chrome.bookmarks[eventName]?.addListener) {
      chrome.bookmarks[eventName].addListener(scheduleLiveReload);
    }
  }
}

load();

async function load({ live = false } = {}) {
  const message = $('message');
  if (!live) clear(message);
  try {
    treeData = await send('data:bookmarks');
    renderNote();
    renderToolbar();
    renderImportFolders();
    renderTree();
    renderDeleted(treeData.deleted || []);
    loadBackups();
  } catch (err) {
    clear($('tree'));
    message.appendChild(renderErrorCard(err));
  }
}

function renderErrorCard(err) {
  const card = h('div', { class: 'banner warn stack' });
  card.appendChild(h('div', { text: err.message || String(err) }));
  card.appendChild(
    h('div', {},
      h('button', {
        class: 'btn small',
        text: '設定を開く',
        onclick: () => openExtensionPage('src/options/options.html'),
      }),
    ),
  );
  return card;
}

function renderNote() {
  const note = $('source-note');
  clear(note);
  if (treeData.canEdit) {
    note.appendChild(
      h('div', {
        class: 'banner warn',
        text:
          'この端末ではブラウザ標準のブックマーク API が利用できません。ここでは拡張機能内の仮想ブックマークとして同期・閲覧・編集できます（ブラウザ標準のブックマークバーには表示されません）。',
      }),
    );
  } else {
    const box = h('div', { class: 'banner ok row wrap' },
      h('span', { text: 'この端末のネイティブ ブックマークと同期しています。編集はブラウザのブックマーク管理から行えます。' }),
      h('span', { class: 'spacer' }),
      h('button', {
        class: 'btn small',
        text: 'ブラウザのブックマーク管理を開く',
        onclick: async () => {
          try {
            await chrome.tabs.create({ url: 'chrome://bookmarks/' });
          } catch {
            showToast('ブラウザのブックマーク管理を開けませんでした');
          }
        },
      }),
    );
    note.appendChild(box);
  }
}

function collectFolders() {
  const folders = [];
  const walk = (node, depth) => {
    if (!node.url) {
      folders.push({ guid: node.guid, title: node.title, depth });
      for (const child of node.children || []) walk(child, depth + 1);
    }
  };
  for (const root of treeData.roots || []) {
    folders.push({ guid: root.guid, title: root.title, depth: 0 });
    for (const child of root.children || []) walk(child, 1);
  }
  return folders;
}

function populateFolderSelect(select) {
  const previous = select.value;
  clear(select);
  for (const folder of collectFolders()) {
    const prefix = '\u3000'.repeat(folder.depth);
    select.appendChild(h('option', { value: folder.guid, text: `${prefix}${folder.title}` }));
  }
  if (previous && [...select.options].some((o) => o.value === previous)) select.value = previous;
}

function renderImportFolders() {
  const select = $('import-parent');
  const hadValue = select.value;
  populateFolderSelect(select);
  if (!hadValue && [...select.options].some((o) => o.value === 'root:other')) {
    select.value = 'root:other';
  }
}

function renderToolbar() {
  const toolbar = $('virtual-toolbar');
  if (!treeData.canEdit) {
    toolbar.classList.add('hidden');
    return;
  }
  toolbar.classList.remove('hidden');
  populateFolderSelect($('parent-select'));
}

function downloadFile(name, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function handleExportHtml() {
  const html = buildBookmarksHtml(treeData.roots || []);
  downloadFile('siu-bookmarks.html', html, 'text/html');
  showToast('ブックマークを HTML エクスポートしました');
}

async function handleImportHtml(event) {
  const input = event.currentTarget;
  const file = input.files?.[0];
  if (!file) return;
  const message = $('message');
  clear(message);
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('ファイルが大きすぎます（上限 20 MB）。');
    const text = await file.text();
    const items = parseBookmarksHtml(text);
    if (!items.length) throw new Error('インポートできるブックマークが見つかりませんでした。');
    const res = await send('bookmarks:import', {
      parentGuid: $('import-parent').value,
      items,
    });
    showToast(`${res.imported} 件のブックマークを取り込みました`);
    if (res.sync && res.sync.ok === false) showToast(res.sync.error || '同期に失敗しました');
    await load();
  } catch (err) {
    message.appendChild(h('div', { class: 'banner error', text: err.message }));
  } finally {
    input.value = '';
  }
}

function renderDeleted(deleted) {
  const card = $('deleted-card');
  const list = $('deleted-list');
  clear(list);
  if (!deleted || deleted.length === 0) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  for (const item of deleted) {
    const btn = h('button', { class: 'btn small', text: '復元' });
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await send('bookmarks:restoreDeleted', { guid: item.guid });
        showToast('ブックマークを復元しました');
        await load();
      } catch (err) {
        showToast(err.message || '復元に失敗しました');
        btn.disabled = false;
      }
    };
    list.appendChild(
      h('div', { class: 'list-item' },
        h('span', { class: 'fav-letter', text: faviconLetter(item.url || '', item.title) }),
        h('div', { class: 'bm-text' },
          h('div', { class: 'bm-name', text: item.title || item.url || '(無題)' }),
          h('div', { class: 'bm-host', text: `${item.url || 'フォルダ'} · ${formatDateTime(item.deletedAt)} に削除` }),
        ),
        btn,
      ),
    );
  }
}

async function loadBackups() {
  const list = $('backup-list');
  clear(list);
  list.appendChild(h('div', { class: 'empty', text: '読み込み中…' }));
  try {
    const { backups } = await send('data:bookmarkBackups');
    clear(list);
    if (!backups || backups.length === 0) {
      list.appendChild(h('div', { class: 'empty', text: 'バックアップはまだありません（同期すると当日分が作成されます）。' }));
      return;
    }
    for (const backup of backups) {
      const btn = h('button', { class: 'btn small', text: 'この日付へ復元' });
      btn.onclick = async () => {
        if (!window.confirm(`${backup.date} のバックアップへブックマークを復元します。現在のブックマークはこの時点の内容に戻ります（他端末にも同期されます）。よろしいですか？`)) return;
        btn.disabled = true;
        try {
          await send('bookmarks:restoreBackup', { path: backup.path });
          showToast(`${backup.date} の状態へ復元しました`);
          await load();
        } catch (err) {
          showToast(err.message || '復元に失敗しました');
          btn.disabled = false;
        }
      };
      list.appendChild(
        h('div', { class: 'list-item' },
          h('div', { class: 'bm-text' },
            h('div', { class: 'bm-name', text: backup.date }),
            h('div', { class: 'bm-host', text: `ブックマーク ${backup.bookmarks} 件 / フォルダ ${backup.folders} 件` }),
          ),
          btn,
        ),
      );
    }
  } catch (err) {
    clear(list);
    list.appendChild(h('div', { class: 'error-text', text: err.message }));
  }
}

function countItems(node) {
  let count = 0;
  for (const child of node.children || []) {
    count += 1;
    if (!child.url) count += countItems(child) - 0;
  }
  return count;
}

function renderTree() {
  const container = $('tree');
  clear(container);
  if (!treeData.roots || treeData.roots.length === 0) {
    container.appendChild(h('div', { class: 'empty', text: 'ブックマークはまだありません。' }));
    return;
  }
  for (const root of treeData.roots) {
    container.appendChild(renderFolder(root, true));
  }
}

function renderFolder(node, isRoot) {
  const details = h('details', { class: 'bm-folder', open: isRoot });
  const summary = h('summary');
  summary.appendChild(h('span', { class: 'chevron' }, icon('chevronRight', { size: 12 })));
  summary.appendChild(h('span', { text: node.title || 'フォルダ' }));
  const visibleChildren = (node.children || []).length;
  summary.appendChild(h('span', { class: 'folder-count', text: `${visibleChildren} 件` }));
  if (treeData.canEdit && !isRoot) {
    summary.appendChild(renderDeleteButton(node, 'フォルダを削除'));
  }
  details.appendChild(summary);

  const childrenBox = h('div', { class: 'bm-children' });
  for (const child of node.children || []) {
    if (child.url) {
      childrenBox.appendChild(renderBookmarkRow(child));
    } else {
      childrenBox.appendChild(renderFolder(child, false));
    }
  }
  if ((node.children || []).length === 0) {
    childrenBox.appendChild(h('div', { class: 'empty', text: '空のフォルダ' }));
  }
  details.appendChild(childrenBox);
  return details;
}

function renderBookmarkRow(node) {
  const editable = treeData.canEdit;
  const row = h('div', { class: 'bm-row' });
  row.appendChild(
    h('button', { class: 'bm-link', title: node.url, onclick: () => openTab(node.url) },
      h('span', { class: 'fav-letter', text: faviconLetter(node.url, node.title) }),
      h('span', { class: 'bm-text' },
        h('span', { class: 'bm-name', text: node.title || node.url }),
        h('span', { class: 'bm-host', text: hostnameOf(node.url) }),
      ),
    ),
  );
  if (editable) row.appendChild(renderDeleteButton(node, 'ブックマークを削除'));
  return row;
}

function renderDeleteButton(node, label) {
  return h('button', {
    class: 'bm-delete',
    title: label,
    onclick: async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!window.confirm(`「${node.title || node.url}」を削除して同期しますか？`)) return;
      await handleRemove(node);
    },
  }, icon('x', { size: 14 }));
}

async function handleAddBookmark() {
  const message = $('message');
  clear(message);
  const parentGuid = $('parent-select').value;
  const title = $('bm-title').value.trim();
  const url = $('bm-url').value.trim();
  if (!parentGuid) {
    message.appendChild(h('div', { class: 'banner error', text: '追加先フォルダがありません。' }));
    return;
  }
  if (!/^https?:\/\//i.test(url)) {
    message.appendChild(h('div', { class: 'banner error', text: 'URL は http:// または https:// で始まる必要があります。' }));
    return;
  }
  const btn = $('btn-add-bm');
  btn.disabled = true;
  try {
    const res = await send('bookmarks:add', { parentGuid, title: title || url, url });
    $('bm-title').value = '';
    $('bm-url').value = '';
    showToast('ブックマークを追加しました');
    if (res.sync && res.sync.ok === false) showToast(res.sync.error || '同期に失敗しました');
    await load();
  } catch (err) {
    message.appendChild(h('div', { class: 'banner error', text: err.message }));
  } finally {
    btn.disabled = false;
  }
}

async function handleAddFolder() {
  const message = $('message');
  clear(message);
  const parentGuid = $('parent-select').value;
  const title = $('bm-title').value.trim();
  if (!title) {
    message.appendChild(h('div', { class: 'banner error', text: 'フォルダ名を「タイトル」欄に入力してください。' }));
    return;
  }
  const btn = $('btn-add-folder');
  btn.disabled = true;
  try {
    const res = await send('bookmarks:addFolder', { parentGuid, title });
    $('bm-title').value = '';
    showToast('フォルダを追加しました');
    if (res.sync && res.sync.ok === false) showToast(res.sync.error || '同期に失敗しました');
    await load();
  } catch (err) {
    message.appendChild(h('div', { class: 'banner error', text: err.message }));
  } finally {
    btn.disabled = false;
  }
}

async function handleRemove(node) {
  const message = $('message');
  clear(message);
  try {
    const res = await send('bookmarks:remove', { guid: node.guid });
    showToast('削除して同期しました');
    if (res.sync && res.sync.ok === false) showToast(res.sync.error || '同期に失敗しました');
    await load();
  } catch (err) {
    message.appendChild(h('div', { class: 'banner error', text: err.message }));
  }
}

async function handleSync() {
  const btn = $('btn-sync');
  btn.disabled = true;
  btn.textContent = '同期中…';
  try {
    const res = await send('sync:now', {});
    if (!res.ok) showToast(res.error || '同期に失敗しました');
    else showToast('同期が完了しました');
    await load();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '同期';
  }
}
