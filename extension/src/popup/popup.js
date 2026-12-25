import { icon } from '../shared/icons.js';
import {
  clear,
  faviconLetter,
  formatRelative,
  h,
  hostnameOf,
  openExtensionPage,
  openTab,
  send,
  showToast,
  statePill,
  watchStorageChanges,
  watchVisibility,
} from '../shared/ui.js';

const app = document.getElementById('app');
const headerStatus = document.getElementById('header-status');
const LIVE_KEYS = [
  'syncStatus',
  'auth',
  'repoConfig',
  'vaultMeta',
  'vaultKey',
  'vaultKeySaved',
  'settings',
  'devicesCache',
];
let pendingLive = false;
let liveTimer = null;
let liveContainers = null;

setInterval(() => {
  if (document.visibilityState !== 'visible' || !liveContainers) return;
  const active = document.activeElement;
  if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) && app.contains(active)) return;
  loadRemoteTabs(liveContainers.tabsBody);
  loadRecentHistory(liveContainers.historyBody);
  loadInbox(liveContainers.inboxBody);
}, 30000);

function requestLiveRefresh() {
  const active = document.activeElement;
  const typing =
    active &&
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) &&
    app.contains(active);
  if (typing) {
    pendingLive = true;
    return;
  }
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => {
    pendingLive = false;
    init();
  }, 250);
}

watchStorageChanges(LIVE_KEYS, requestLiveRefresh, { delay: 300 });
watchVisibility(() => {
  if (!pendingLive) init();
});
document.addEventListener('focusout', () => {
  if (pendingLive) setTimeout(requestLiveRefresh, 400);
});

init();

async function init() {
  try {
    const status = await send('status:get');
    render(status);
  } catch (err) {
    clear(app);
    clear(headerStatus);
    app.appendChild(h('div', { class: 'banner error', text: err.message || '状態を取得できませんでした。' }));
  }
}

function openSettingsButton(label = '設定を開く') {
  return h('button', {
    class: 'btn primary',
    text: label,
    onclick: () => openExtensionPage('src/options/options.html'),
  });
}

function setupCard(title, description, label, iconName = '') {
  const card = h('section', { class: 'card stack' });
  card.appendChild(
    h('h2', { class: 'row' }, iconName ? icon(iconName, { size: 17 }) : null, title),
  );
  card.appendChild(h('p', { class: 'section-desc', text: description }));
  card.appendChild(openSettingsButton(label));
  return card;
}

function render(status) {
  liveContainers = null;
  clear(app);
  clear(headerStatus);

  if (!status.auth) {
    headerStatus.appendChild(h('span', { class: 'pill', text: '未設定' }));
    app.appendChild(
      setupCard(
        'GitHub とサインイン',
        '設定ページで GitHub OAuth（Device Flow）によるサインインを行い、同期用のプライベートリポジトリと E2E 暗号化のパスフレーズを設定してください。',
        'key',
      ),
    );
    return;
  }
  if (!status.repo) {
    headerStatus.appendChild(h('span', { class: 'pill warn', text: 'リポジトリ未接続' }));
    app.appendChild(
      setupCard(
        '同期リポジトリを作成 / 接続',
        `${status.auth.login} のプライベートリポジトリに暗号化データを保存します。設定ページからリポジトリ名を指定して接続してください。`,
        'folder',
      ),
    );
    return;
  }
  if (!status.vault.exists) {
    headerStatus.appendChild(h('span', { class: 'pill warn', text: '保管庫未作成' }));
    app.appendChild(
      setupCard(
        'E2E 暗号化保管庫を作成',
        '設定ページでパスフレーズを決めて保管庫を作成してください。パスフレーズは端末外に送信されません。',
        'lock',
      ),
    );
    return;
  }
  if (!status.vault.unlocked) {
    headerStatus.appendChild(h('span', { class: 'pill warn', text: 'ロック中' }));
    app.appendChild(renderLocked());
    return;
  }

  headerStatus.appendChild(statePill(status.status.state));
  renderMain(status);
}

function renderLocked() {
  const card = h('section', { class: 'card stack' });
  card.appendChild(h('h2', { class: 'row' }, icon('lock', { size: 17 }), '保管庫をロック解除'));
  card.appendChild(
    h('p', {
      class: 'section-desc',
      text: '同期データは E2E 暗号化されています。パスフレーズ（またはリカバリーコード）を入力してロックを解除してください。',
    }),
  );
  const input = h('input', { type: 'password', placeholder: 'パスフレーズ または リカバリーコード', autocomplete: 'current-password' });
  const remember = h('input', { type: 'checkbox' });
  const errorBox = h('div', { class: 'error-text hidden' });
  const button = h('button', { class: 'btn primary', text: 'ロック解除' });
  const submit = async () => {
    const passphrase = input.value;
    if (!passphrase) {
      errorBox.textContent = 'パスフレーズを入力してください。';
      errorBox.classList.remove('hidden');
      return;
    }
    button.disabled = true;
    button.textContent = '解除中…';
    errorBox.classList.add('hidden');
    try {
      await send('vault:unlock', { passphrase, remember: remember.checked });
      showToast('ロックを解除しました');
      await init();
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.classList.remove('hidden');
      button.disabled = false;
      button.textContent = 'ロック解除';
    }
  };
  button.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
  card.appendChild(
    h('div', { class: 'lock-box' },
      input,
      h('label', { class: 'check' }, remember, 'この端末でキーを記憶する（ブラウザ再起動後も自動解除）'),
      errorBox,
      button,
    ),
  );
  return card;
}

function renderMain(status) {
  // --- Sync status card ---
  const syncCard = h('section', { class: 'card stack' });
  const syncLine = h('div', { class: 'status-line' },
    statePill(status.status.state, status.status.lastError),
    h('span', {
      class: 'muted small',
      text: status.status.lastSyncAt
        ? `最終同期: ${formatRelative(status.status.lastSyncAt)}`
        : 'まだ同期していません',
    }),
    h('span', { class: 'spacer' }),
    h('button', {
      class: 'btn small primary',
      text: '今すぐ同期',
      onclick: async (event) => {
        const btn = event.currentTarget;
        btn.disabled = true;
        btn.textContent = '同期中…';
        try {
          const res = await send('sync:now', {});
          if (!res.ok) showToast(res.error || '同期に失敗しました');
          else showToast('同期が完了しました');
        } catch (err) {
          showToast(err.message);
        }
        await init();
      },
    }),
  );
  syncCard.appendChild(syncLine);
  if (status.status.state === 'error' && status.status.lastError) {
    const banner = h('div', { class: 'banner error stack' },
      h('div', { text: status.status.lastError }),
    );
    if (status.status.lastErrorCode === 'PASSPHRASE_MISMATCH') {
      banner.appendChild(
        h('div', {},
          h('button', {
            class: 'btn small',
            text: 'ロック解除し直す',
            onclick: async (event) => {
              event.currentTarget.disabled = true;
              try {
                await send('vault:lock');
                showToast('ロックしました。新しいパスフレーズで解除してください');
                await init();
              } catch (err) {
                showToast(err.message);
                event.currentTarget.disabled = false;
              }
            },
          }),
        ),
      );
    }
    syncCard.appendChild(banner);
  }
  const details = status.status.details || {};
  const metaBits = [];
  if (details.bookmarks) {
    metaBits.push(
      `ブックマーク ${details.bookmarks.bookmarks ?? 0} 件 / フォルダ ${details.bookmarks.folders ?? 0} 件${details.bookmarks.source === 'virtual' ? '（拡張機能内ツリー）' : ''}`,
    );
  }
  if (details.tabs) metaBits.push(`タブ ${details.tabs.tabCount ?? 0} 件`);
  if (details.history) metaBits.push(`履歴インポート ${details.history.imported ?? 0} 件`);
  if (details.extensions?.supported) {
    metaBits.push(`拡張機能 ${details.extensions.extensionCount ?? 0} 件`);
  }
  if (details.bookmarks?.backup?.created) {
    metaBits.push(`日次バックアップ ${details.bookmarks.backup.date}`);
  }
  if (metaBits.length) {
    syncCard.appendChild(h('div', { class: 'muted small', text: metaBits.join(' · ') }));
  }
  syncCard.appendChild(
    h('div', { class: 'muted small' },
      `${status.settings.deviceName || 'この端末'} · ${status.repo.owner}/${status.repo.name}`,
    ),
  );
  app.appendChild(syncCard);

  // --- Navigation ---
  const nav = h('div', { class: 'popup-nav' },
    h('button', { class: 'btn', onclick: () => openExtensionPage('src/history/history.html') }, icon('history', { size: 15 }), '履歴'),
    h('button', { class: 'btn', onclick: () => openExtensionPage('src/bookmarks/bookmarks.html') }, icon('bookmark', { size: 15 }), 'ブックマーク'),
    h('button', { class: 'btn', onclick: () => openExtensionPage('src/extensions/extensions.html') }, icon('extensions', { size: 15 }), '拡張機能'),
    h('button', { class: 'btn', onclick: () => openExtensionPage('src/options/options.html') }, icon('settings', { size: 15 }), '設定'),
  );
  app.appendChild(nav);

  // --- Bookmark search ---
  const searchCard = h('section', { class: 'card' });
  const searchInput = h('input', {
    type: 'search',
    placeholder: 'ブックマークを検索（タイトル・URL）',
  });
  const searchResults = h('div', { class: 'list' });
  searchCard.appendChild(h('div', { class: 'popup-section-title' }, icon('search', { size: 14 }), h('span', { text: 'ブックマーク検索' })));
  searchCard.appendChild(searchInput);
  searchCard.appendChild(searchResults);
  app.appendChild(searchCard);
  loadBookmarkIndex().then((index) => {
    searchInput.addEventListener('input', () => renderSearchResults(index, searchInput.value, searchResults));
  });

  // --- Send tab / inbox ---
  const inboxCard = h('section', { class: 'card' });
  inboxCard.appendChild(h('div', { class: 'popup-section-title' }, icon('send', { size: 14 }), h('span', { text: '端末へ送る / 受信箱' })));
  const inboxBody = h('div');
  inboxCard.appendChild(inboxBody);
  app.appendChild(inboxCard);
  loadInbox(inboxBody);
  liveContainers = { inboxBody };

  // --- Remote tabs ---
  const tabsCard = h('section', { class: 'card' });
  const tabsHeader = h('div', { class: 'popup-section-title' },
    icon('monitor', { size: 14 }),
    h('span', { text: '他の端末のタブ' }),
    h('span', { class: 'spacer' }),
    h('button', {
      class: 'btn small ghost icon',
      title: '再読み込み',
      onclick: () => loadRemoteTabs(tabsBody),
    }, icon('refresh', { size: 14 })),
  );
  const tabsBody = h('div');
  tabsCard.appendChild(tabsHeader);
  tabsCard.appendChild(tabsBody);
  app.appendChild(tabsCard);
  loadRemoteTabs(tabsBody);
  if (liveContainers) liveContainers.tabsBody = tabsBody;

  // --- Recent history ---
  const historyCard = h('section', { class: 'card' });
  const historyHeader = h('div', { class: 'popup-section-title' },
    icon('clock', { size: 14 }),
    h('span', { text: '最近の同期履歴' }),
    h('span', { class: 'spacer' }),
    h('button', {
      class: 'btn small ghost',
      text: 'すべて見る',
      onclick: () => openExtensionPage('src/history/history.html'),
    }),
  );
  const historyBody = h('div');
  historyCard.appendChild(historyHeader);
  historyCard.appendChild(historyBody);
  app.appendChild(historyCard);
  loadRecentHistory(historyBody);
  if (liveContainers) liveContainers.historyBody = historyBody;
}

async function loadRemoteTabs(container) {
  clear(container);
  container.appendChild(h('div', { class: 'empty', text: '読み込み中…' }));
  try {
    const { devices } = await send('data:remoteTabs');
    clear(container);
    const remote = devices.filter((d) => !d.own && d.tabs.length > 0);
    if (remote.length === 0) {
      container.appendChild(
        h('div', { class: 'empty', text: '他の端末で開いているタブはありません。' }),
      );
      return;
    }
    for (const device of remote) {
      const box = h('div', { class: 'tabs-device' });
      box.appendChild(
        h('div', { class: 'device-title' },
          h('span', { text: device.deviceName || device.deviceId.slice(0, 8) }),
          h('span', { class: 'muted small', text: `· ${formatRelative(device.updatedAt)}` }),
          h('span', { class: 'spacer' }),
          h('button', {
            class: 'btn small ghost',
            text: 'すべて開く',
            onclick: () => device.tabs.forEach((tab) => openTab(tab.url)),
          }),
        ),
      );
      for (const tab of device.tabs) {
        box.appendChild(
          h('div', { class: 'tab-row' },
            h('span', { class: 'fav-letter', text: faviconLetter(tab.url, tab.title) }),
            h('button', { class: 'title', title: tab.url, onclick: () => openTab(tab.url) },
              h('span', { class: 'name', text: tab.title || tab.url }),
              h('span', { class: 'host', text: hostnameOf(tab.url) }),
            ),
            tab.pinned ? h('span', { class: 'pill', text: '固定' }) : null,
          ),
        );
      }
      if (device.recentlyClosed?.length) {
        const details = h('details', { class: 'closed-list' }, h('summary', {
          text: `最近閉じたタブ（${device.recentlyClosed.length}）`,
        }));
        for (const item of device.recentlyClosed) {
          details.appendChild(
            h('div', { class: 'tab-row' },
              h('span', { class: 'fav-letter', text: faviconLetter(item.url, item.title) }),
              h('button', { class: 'title', title: item.url, onclick: () => openTab(item.url) },
                h('span', { class: 'name', text: item.title || item.url }),
                h('span', { class: 'host', text: hostnameOf(item.url) }),
              ),
            ),
          );
        }
        box.appendChild(details);
      }
      container.appendChild(box);
    }
  } catch (err) {
    clear(container);
    container.appendChild(h('div', { class: 'error-text', text: err.message }));
  }
}

async function loadBookmarkIndex() {
  try {
    const data = await send('data:bookmarks');
    const out = [];
    const walk = (nodes) => {
      for (const node of nodes || []) {
        if (node.url) out.push({ title: node.title || node.url, url: node.url });
        if (node.children) walk(node.children);
      }
    };
    walk(data.roots);
    return out;
  } catch {
    return [];
  }
}

function renderSearchResults(index, query, container) {
  clear(container);
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return;
  const results = [];
  for (const item of index) {
    const hay = `${item.title} ${item.url}`.toLowerCase();
    if (terms.every((t) => hay.includes(t))) {
      results.push(item);
      if (results.length >= 10) break;
    }
  }
  if (results.length === 0) {
    container.appendChild(h('div', { class: 'empty', text: '一致するブックマークはありません。' }));
    return;
  }
  for (const item of results) {
    container.appendChild(
      h('button', { class: 'history-row', title: item.url, onclick: () => openTab(item.url) },
        h('span', { class: 'fav-letter', text: faviconLetter(item.url, item.title) }),
        h('span', { class: 'info' },
          h('span', { class: 'name', text: item.title }),
          h('span', { class: 'meta', text: hostnameOf(item.url) }),
        ),
      ),
    );
  }
}

async function loadInbox(container) {
  clear(container);
  container.appendChild(h('div', { class: 'empty', text: '読み込み中…' }));
  try {
    const data = await send('data:inbox');
    clear(container);
    if (!data.devices || data.devices.length === 0) {
      container.appendChild(h('div', { class: 'empty', text: '送信先にできる他の端末がまだありません。' }));
    } else {
      const select = h('select', {});
      for (const device of data.devices) {
        select.appendChild(h('option', { value: device.id, text: device.name }));
      }
      const sendBtn = h('button', { class: 'btn small primary', text: '現在のタブを送信' });
      sendBtn.onclick = async () => {
        sendBtn.disabled = true;
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab || !/^https?:\/\//i.test(tab.url || '')) {
            showToast('このタブは送信できません');
            sendBtn.disabled = false;
            return;
          }
          await send('inbox:send', {
            targetDeviceId: select.value,
            url: tab.url,
            title: tab.title || tab.url,
          });
          showToast('送信しました');
          await loadInbox(container);
        } catch (err) {
          showToast(err.message || '送信に失敗しました');
          sendBtn.disabled = false;
        }
      };
      container.appendChild(h('div', { class: 'row wrap inbox-row' }, select, sendBtn));
    }
    if (data.items.length === 0) {
      container.appendChild(h('div', { class: 'empty', text: '受信箱に届いたタブはありません。' }));
    } else {
      container.appendChild(h('div', { class: 'popup-section-title', text: `受信箱（${data.items.length}）` }));
      for (const item of data.items) {
        container.appendChild(
          h('div', { class: 'tab-row' },
            h('span', { class: 'fav-letter', text: faviconLetter(item.url, item.title) }),
            h('button', { class: 'title', title: item.url, onclick: () => openTab(item.url) },
              h('span', { class: 'name', text: item.title || item.url }),
              h('span', {
                class: 'host',
                text: `${item.sentByName || '他端末'} · ${formatRelative(item.sentAt)} · ${hostnameOf(item.url)}`,
              }),
            ),
            h('button', {
              class: 'btn small ghost icon',
              title: '削除',
              onclick: async () => {
                try {
                  await send('inbox:remove', { itemId: item.id });
                  await loadInbox(container);
                } catch (err) {
                  showToast(err.message);
                }
              },
            }, icon('x', { size: 14 })),
          ),
        );
      }
    }
  } catch (err) {
    clear(container);
    container.appendChild(h('div', { class: 'error-text', text: err.message }));
  }
}

async function loadRecentHistory(container) {
  clear(container);
  container.appendChild(h('div', { class: 'empty', text: '読み込み中…' }));
  try {
    const { entries } = await send('data:unifiedHistory', { limit: 6 });
    clear(container);
    if (entries.length === 0) {
      container.appendChild(h('div', { class: 'empty', text: '同期された履歴はまだありません。' }));
      return;
    }
    for (const entry of entries) {
      container.appendChild(
        h('button', { class: 'history-row', title: entry.url, onclick: () => openTab(entry.url) },
          h('span', { class: 'fav-letter', text: faviconLetter(entry.url, entry.title) }),
          h('span', { class: 'info' },
            h('span', { class: 'name', text: entry.title || entry.url }),
            h('span', {
              class: 'meta',
              text: `${hostnameOf(entry.url)} · ${formatRelative(entry.lastVisitTime)}`,
            }),
          ),
        ),
      );
    }
  } catch (err) {
    clear(container);
    container.appendChild(h('div', { class: 'error-text', text: err.message }));
  }
}
