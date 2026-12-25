import {
  clear,
  faviconLetter,
  formatDateTime,
  formatRelative,
  h,
  hostnameOf,
  openExtensionPage,
  openTab,
  send,
  showToast,
} from '../shared/ui.js';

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
$('btn-more').onclick = () => {
  rendered += PAGE_SIZE;
  renderList(false);
};

load();

async function load() {
  const message = $('message');
  clear(message);
  clear($('entries'));
  $('summary').textContent = '読み込み中…';
  $('btn-more').classList.add('hidden');
  try {
    const data = await send('data:unifiedHistory', { limit: 0 });
    allEntries = data.entries || [];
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
  if (terms.length === 0) {
    filtered = allEntries;
  } else {
    filtered = allEntries.filter((entry) => {
      const haystack = `${entry.title || ''} ${entry.url || ''}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }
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
      : `${total} 件中 ${filtered.length} 件が検索に一致` +
        (filtered.length > 0 ? `（表示: ${Math.min(rendered + PAGE_SIZE, filtered.length)} 件）` : '');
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
  return h('button', {
    class: 'history-item',
    title: entry.url,
    onclick: () => openTab(entry.url),
  },
    h('span', { class: 'fav-letter', text: faviconLetter(entry.url, entry.title) }),
    h('span', { class: 'info' },
      h('span', { class: 'title', text: entry.title || entry.url }),
      h('span', {
        class: 'url',
        text: `${hostnameOf(entry.url)} · ${entry.visitCount || 1} 回訪問`,
      }),
    ),
    meta,
  );
}

void showToast;
