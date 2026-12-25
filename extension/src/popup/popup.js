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
} from '../shared/ui.js';

const app = document.getElementById('app');
const headerStatus = document.getElementById('header-status');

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

function setupCard(title, description, label) {
  const card = h('section', { class: 'card stack' });
  card.appendChild(h('h2', { text: title }));
  card.appendChild(h('p', { class: 'section-desc', text: description }));
  card.appendChild(openSettingsButton(label));
  return card;
}

function render(status) {
  clear(app);
  clear(headerStatus);

  if (!status.auth) {
    headerStatus.appendChild(h('span', { class: 'pill', text: '未設定' }));
    app.appendChild(
      setupCard(
        'GitHub とサインイン',
        '設定ページで GitHub OAuth（Device Flow）によるサインインを行い、同期用のプライベートリポジトリと E2E 暗号化のパスフレーズを設定してください。',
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
  card.appendChild(h('h2', { text: '🔒 保管庫をロック解除' }));
  card.appendChild(
    h('p', {
      class: 'section-desc',
      text: '同期データは E2E 暗号化されています。パスフレーズを入力してこのセッションを解除してください。',
    }),
  );
  const input = h('input', { type: 'password', placeholder: 'パスフレーズ', autocomplete: 'current-password' });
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
    syncCard.appendChild(h('div', { class: 'banner error', text: status.status.lastError }));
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
    h('button', { class: 'btn', text: '履歴', onclick: () => openExtensionPage('src/history/history.html') }),
    h('button', { class: 'btn', text: 'ブックマーク', onclick: () => openExtensionPage('src/bookmarks/bookmarks.html') }),
    h('button', { class: 'btn', text: '拡張機能', onclick: () => openExtensionPage('src/extensions/extensions.html') }),
    h('button', { class: 'btn', text: '設定', onclick: () => openExtensionPage('src/options/options.html') }),
  );
  app.appendChild(nav);

  // --- Remote tabs ---
  const tabsCard = h('section', { class: 'card' });
  const tabsHeader = h('div', { class: 'popup-section-title' },
    h('span', { text: '他の端末のタブ' }),
    h('span', { class: 'spacer' }),
    h('button', {
      class: 'btn small ghost icon',
      text: '↻',
      title: '再読み込み',
      onclick: () => loadRemoteTabs(tabsBody),
    }),
  );
  const tabsBody = h('div');
  tabsCard.appendChild(tabsHeader);
  tabsCard.appendChild(tabsBody);
  app.appendChild(tabsCard);
  loadRemoteTabs(tabsBody);

  // --- Recent history ---
  const historyCard = h('section', { class: 'card' });
  const historyHeader = h('div', { class: 'popup-section-title' },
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
      container.appendChild(box);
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
