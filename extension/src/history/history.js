import {
  clear,
  faviconLetter,
  formatDateTime,
  formatRelative,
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

initPageNav('history');

const PAGE_SIZE = 150;
const $ = (id) => document.getElementById(id);

let allEntries = [];
let filtered = [];
let rendered = 0;
let searchTimer = null;

$('btn-options').onclick = () => openExtensionPage('src/options/options.html');
$('btn-refresh').onclick = () => load();
$('search').addEventListener('input', () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    applyFilter();
    renderList(true);
  }, 150);
});
$('period-filter').onchange = () => {
  applyFilter();
  renderList(true);
};
$('device-filter').onchange = () => {
  applyFilter();
  renderList(true);
};
$('btn-more').onclick = () => {
  rendered += PAGE_SIZE;
  renderList(false);
};
$('btn-export-json').onclick = exportJson;
$('btn-export-csv').onclick = exportCsv;
$('import-file').onchange = handleImport;

const initialQuery = new URLSearchParams(location.search).get('q');
if (initialQuery) $('search').value = initialQuery;

let liveTimer = null;
function scheduleLiveReload() {
  if (liveTimer) return;
  liveTimer = setTimeout(() => {
    liveTimer = null;
    load({ live: true });
  }, 500);
}

watchStorageChanges(
  ['syncStatus', 'settings', 'vaultKey', 'auth', 'repoConfig'],
  scheduleLiveReload,
  { delay: 200 },
);
watchVisibility(scheduleLiveReload);

load();

async function load({ live = false } = {}) {
  const message = $('message');
  if (!live) {
    clear(message);
    clear($('entries'));
    $('summary').textContent = '読み込み中…';
    $('btn-more').classList.add('hidden');
  }
  try {
    const data = await send('data:unifiedHistory', { limit: 0 });
    allEntries = data.entries || [];
    const deviceSelect = $('device-filter');
    const previous = deviceSelect.value;
    clear(deviceSelect);
    deviceSelect.appendChild(h('option', { value: '', text: 'すべての端末' }));
    const devices = [...new Set(allEntries.flatMap((e) => e.deviceNames || []))].sort();
    for (const name of devices) {
      deviceSelect.appendChild(h('option', { value: name, text: name }));
    }
    if ([...deviceSelect.options].some((o) => o.value === previous)) deviceSelect.value = previous;
    applyFilter();
    renderList(true);
  } catch (err) {
    allEntries = [];
    clear($('entries'));
    $('summary').textContent = '';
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

function applyFilter() {
  const terms = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
  const days = Number($('period-filter').value) || 0;
  const since = days > 0 ? Date.now() - days * 86400000 : 0;
  const device = $('device-filter').value;
  filtered = allEntries.filter((entry) => {
    if (since && (entry.lastVisitTime || 0) < since) return false;
    if (device && !(entry.deviceNames || []).includes(device)) return false;
    if (terms.length === 0) return true;
    const haystack = `${entry.title || ''} ${entry.url || ''}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function renderList(reset) {
  const list = $('entries');
  if (reset) {
    clear(list);
    rendered = 0;
  }
  const total = allEntries.length;
  $('summary').textContent =
    total === 0
      ? '同期された履歴はまだありません。ブックマーク・履歴・タブを同期するとここに表示されます。'
      : `全 ${total} 件中 ${filtered.length} 件を表示対象にしています` +
        (filtered.length > 0 ? `（表示済み: ${Math.min(rendered + PAGE_SIZE, filtered.length)} 件）` : '');
  const slice = filtered.slice(rendered, rendered + PAGE_SIZE);
  for (const entry of slice) {
    list.appendChild(renderEntry(entry));
  }
  rendered = Math.min(rendered + slice.length, filtered.length);
  const more = $('btn-more');
  if (rendered < filtered.length) {
    more.classList.remove('hidden');
    more.textContent = `もっと表示（残り ${filtered.length - rendered} 件）`;
  } else {
    more.classList.add('hidden');
  }
}

function faviconEl(entry) {
  const letter = h('span', { class: 'fav-letter', text: faviconLetter(entry.url, entry.title) });
  try {
    const img = h('img', {
      class: 'fav',
      alt: '',
      width: '16',
      height: '16',
      src: chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(entry.url)}&size=32`),
    });
    img.onerror = () => img.replaceWith(letter);
    return img;
  } catch {
    return letter;
  }
}

function renderEntry(entry) {
  const meta = h('div', { class: 'meta' });
  meta.appendChild(
    h('span', {
      class: 'when',
      title: formatDateTime(entry.lastVisitTime),
      text: formatRelative(entry.lastVisitTime),
    }),
  );
  const devices = h('div', { class: 'devices' });
  for (const name of entry.deviceNames || []) {
    devices.appendChild(h('span', { class: 'pill', text: name }));
  }
  meta.appendChild(devices);
  const main = h('button', {
    class: 'history-item',
    title: entry.url,
    onclick: () => openTab(entry.url),
  },
    faviconEl(entry),
    h('span', { class: 'info' },
      h('span', { class: 'title', text: entry.title || entry.url }),
      h('span', {
        class: 'url',
        text: `${hostnameOf(entry.url)} · ${entry.visitCount || 1} 回訪問`,
      }),
    ),
    meta,
  );
  const copyBtn = h('button', {
    class: 'btn small ghost',
    title: 'URL をコピー',
    text: 'コピー',
    onclick: async (event) => {
      event.stopPropagation();
      try {
        await navigator.clipboard.writeText(entry.url);
        showToast('URL をコピーしました');
      } catch {
        showToast('コピーできませんでした');
      }
    },
  });
  return h('div', { class: 'history-entry' }, main, copyBtn);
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

function exportJson() {
  if (filtered.length === 0) {
    showToast('エクスポート対象の履歴がありません');
    return;
  }
  const data = filtered.map((e) => ({
    url: e.url,
    title: e.title,
    lastVisitTime: e.lastVisitTime,
    visitCount: e.visitCount,
    typedCount: e.typedCount,
    devices: e.deviceNames || [],
  }));
  downloadFile('siu-history.json', JSON.stringify({ exportedAt: new Date().toISOString(), entries: data }, null, 2), 'application/json');
  showToast(`${data.length} 件を JSON エクスポートしました`);
}

function csvCell(value) {
  let text = String(value ?? '');
  // Prevent spreadsheet formula injection (=, +, -, @, tab, CR).
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function exportCsv() {
  if (filtered.length === 0) {
    showToast('エクスポート対象の履歴がありません');
    return;
  }
  const lines = ['url,title,lastVisitTime,visitCount,typedCount,devices'];
  for (const e of filtered) {
    lines.push(
      [e.url, e.title, e.lastVisitTime, e.visitCount, e.typedCount, (e.deviceNames || []).join('|')]
        .map(csvCell)
        .join(','),
    );
  }
  downloadFile('siu-history.csv', lines.join('\n') + '\n', 'text/csv');
  showToast(`${filtered.length} 件を CSV エクスポートしました`);
}

async function handleImport(event) {
  const input = event.currentTarget;
  const file = input.files?.[0];
  if (!file) return;
  try {
    if (file.size > 50 * 1024 * 1024) throw new Error('ファイルが大きすぎます（上限 50 MB）。');
    const text = await file.text();
    const parsed = JSON.parse(text);
    const entries = Array.isArray(parsed) ? parsed : parsed?.entries;
    if (!Array.isArray(entries)) throw new Error('JSON の形式が不正です（entries 配列が必要です）。');
    const res = await send('history:import', { entries });
    showToast(`${res.imported ?? 0} 件の履歴を取り込みました`);
    await load();
  } catch (err) {
    showToast(err.message || 'インポートに失敗しました');
  } finally {
    input.value = '';
  }
}
