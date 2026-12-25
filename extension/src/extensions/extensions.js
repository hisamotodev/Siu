import {
  clear,
  faviconLetter,
  formatRelative,
  h,
  initPageNav,
  openExtensionPage,
  openTab,
  send,
  showToast,
  watchStorageChanges,
  watchVisibility,
} from '../shared/ui.js';

const $ = (id) => document.getElementById(id);
initPageNav('extensions');

let state = null;

$('btn-options').onclick = () => openExtensionPage('src/options/options.html');
$('btn-refresh').onclick = () => load();
$('btn-sync').onclick = handleSync;

let liveTimer = null;
let managementEventsAttached = false;
function scheduleLiveReload() {
  if (liveTimer) return;
  liveTimer = setTimeout(() => {
    liveTimer = null;
    load();
  }, 400);
}
function attachManagementEvents() {
  if (managementEventsAttached) return;
  const api = chrome.management;
  if (!api) return;
  managementEventsAttached = true;
  for (const eventName of ['onInstalled', 'onUninstalled', 'onEnabled', 'onDisabled', 'onUpdated']) {
    if (api[eventName]?.addListener) api[eventName].addListener(scheduleLiveReload);
  }
}
watchStorageChanges(
  ['syncStatus', 'extensionsState', 'devicesCache', 'vaultKey', 'auth', 'repoConfig', 'settings'],
  scheduleLiveReload,
  { delay: 250 },
);
watchVisibility(scheduleLiveReload);
if (chrome.permissions?.onAdded?.addListener) chrome.permissions.onAdded.addListener(scheduleLiveReload);
if (chrome.permissions?.onRemoved?.addListener) chrome.permissions.onRemoved.addListener(scheduleLiveReload);

load();

async function load() {
  attachManagementEvents();
  try {
    state = await send('data:extensions');
    render();
  } catch (err) {
    state = null;
    clear($('permission-note'));
    clear($('local-list'));
    clear($('remote-list'));
    const message = $('message');
    clear(message);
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

function render() {
  const s = state;
  const message = $('message');
  clear(message);
  if (s.error) {
    message.appendChild(
      h('div', { class: 'banner warn row wrap' },
        h('span', { text: `他の端末の拡張機能一覧を取得できませんでした: ${s.error}` }),
        h('span', { class: 'spacer' }),
        h('button', {
          class: 'btn small',
          text: '設定を開く',
          onclick: () => openExtensionPage('src/options/options.html'),
        }),
      ),
    );
  }
  renderPermissionNote(s);
  renderLocal(s);
  renderRemote(s);
}

function renderPermissionNote(s) {
  const box = $('permission-note');
  clear(box);
  if (!s.permissionGranted) {
    const btn = h('button', { class: 'btn primary small', text: '拡張機能の同期を有効にする' });
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        // chrome.permissions.request must be called directly from a user gesture.
        const granted = await chrome.permissions.request({ permissions: ['management'] });
        if (!granted) {
          showToast('権限が許可されませんでした');
          btn.disabled = false;
          return;
        }
        showToast('拡張機能の管理権限を許可しました');
        await send('extensions:refresh').catch(() => {});
        await load();
      } catch (err) {
        showToast(err.message || '権限の要求に失敗しました');
        btn.disabled = false;
      }
    };
    box.appendChild(
      h('div', { class: 'banner warn stack' },
        h('div', {
          text:
            'この端末の拡張機能一覧を同期するには、ブラウザの拡張機能情報を読み取る権限（management）が必要です。' +
            'ボタンを押して許可してください。他の端末の一覧は権限なしでも表示できます。',
        }),
        h('div', {}, btn),
      ),
    );
    return;
  }
  if (!s.managementAvailable) {
    box.appendChild(
      h('div', {
        class: 'banner warn',
        text: 'この端末ではブラウザが拡張機能一覧 API（chrome.management）を提供していないため、この端末の一覧は取得できません。他の端末の一覧のみ表示できます。',
      }),
    );
    return;
  }
  if (!s.local) {
    box.appendChild(
      h('div', {
        class: 'banner warn',
        text: '拡張機能一覧を取得できませんでした。ページを更新して再試行してください。',
      }),
    );
    return;
  }
  box.appendChild(
    h('div', {
      class: 'banner ok small',
      text: `この端末の拡張機能一覧を同期しています（${s.local.length} 件）。変更は自動的に他端末へ共有されます。`,
    }),
  );
}

function renderLocal(s) {
  const list = $('local-list');
  clear(list);
  if (!s.permissionGranted) {
    list.appendChild(
      h('div', {
        class: 'empty',
        text: '権限を許可すると、この端末の拡張機能一覧が表示・同期されます。',
      }),
    );
    return;
  }
  if (!s.managementAvailable) {
    list.appendChild(
      h('div', { class: 'empty', text: 'この端末では拡張機能一覧を取得できません。' }),
    );
    return;
  }
  if (!s.local) {
    list.appendChild(h('div', { class: 'empty', text: '拡張機能一覧を取得できませんでした。' }));
    return;
  }
  if (s.local.length === 0) {
    list.appendChild(h('div', { class: 'empty', text: 'この端末に同期対象の拡張機能はありません。' }));
    return;
  }
  for (const ext of s.local) {
    const actions = h('div', { class: 'actions' });
    actions.appendChild(
      h('span', {
        class: `pill ${ext.enabled ? 'ok' : ''}`,
        text: ext.enabled ? '有効' : '無効',
      }),
    );
    if (ext.mayDisable) {
      const toggleBtn = h('button', {
        class: 'btn small',
        text: ext.enabled ? '無効にする' : '有効にする',
      });
      toggleBtn.onclick = () => toggleLocalExtension(ext, toggleBtn);
      actions.appendChild(toggleBtn);
    } else {
      actions.appendChild(h('span', { class: 'pill', text: '変更不可' }));
    }
    list.appendChild(
      h('div', { class: 'ext-item' },
        h('span', { class: 'fav-letter', text: faviconLetter('', ext.name) }),
        h('div', { class: 'info' },
          h('div', { class: 'name-line' },
            h('span', { class: 'name', text: ext.name }),
            ext.version ? h('span', { class: 'version', text: `v${ext.version}` }) : null,
          ),
          ext.description ? h('div', { class: 'desc', text: ext.description }) : null,
        ),
        actions,
      ),
    );
  }
}

function renderRemote(s) {
  const container = $('remote-list');
  clear(container);
  const remoteDevices = (s.devices || []).filter((d) => !d.own);
  if (remoteDevices.length === 0) {
    container.appendChild(
      h('div', {
        class: 'empty',
        text: '他の端末の拡張機能情報はまだありません。他端末で同期するとここに表示されます。',
      }),
    );
    return;
  }

  const localById = new Map((s.local || []).map((ext) => [ext.id, ext]));
  const haveLocal = Array.isArray(s.local);

  for (const device of remoteDevices) {
    const box = h('div', { class: 'ext-device' });
    box.appendChild(
      h('div', { class: 'ext-device-title' },
        h('span', { text: device.deviceName || device.deviceId.slice(0, 8) }),
        h('span', { class: 'muted small', text: `· ${formatRelative(device.updatedAt)}` }),
        h('span', { class: 'pill', text: `${device.extensions.length} 件` }),
      ),
    );
    if (device.extensions.length === 0) {
      box.appendChild(h('div', { class: 'empty', text: 'この端末に同期対象の拡張機能はありません。' }));
      container.appendChild(box);
      continue;
    }
    for (const ext of device.extensions) {
      const actions = h('div', { class: 'actions' });
      actions.appendChild(
        h('span', {
          class: `pill ${ext.enabled ? 'ok' : ''}`,
          text: ext.enabled ? '有効' : '無効',
        }),
      );
      if (haveLocal) {
        const mine = localById.get(ext.id);
        if (mine) {
          if (Boolean(mine.enabled) === Boolean(ext.enabled)) {
            actions.appendChild(h('span', { class: 'pill ok', text: '導入済み' }));
          } else {
            actions.appendChild(
              h('span', {
                class: 'pill warn',
                text: `この端末では${mine.enabled ? '有効' : '無効'}`,
              }),
            );
          }
        } else if (ext.storeUrl) {
          actions.appendChild(
            h('button', {
              class: 'btn small primary',
              text: 'ストアで開く',
              title: ext.storeUrl,
              onclick: () => openTab(ext.storeUrl),
            }),
          );
        } else {
          actions.appendChild(h('span', { class: 'pill', text: '未導入' }));
        }
      } else if (ext.storeUrl) {
        actions.appendChild(
          h('button', {
            class: 'btn small',
            text: 'ストアで開く',
            title: ext.storeUrl,
            onclick: () => openTab(ext.storeUrl),
          }),
        );
      }
      box.appendChild(
        h('div', { class: 'ext-item' },
          h('span', { class: 'fav-letter', text: faviconLetter('', ext.name) }),
          h('div', { class: 'info' },
            h('div', { class: 'name-line' },
              h('span', { class: 'name', text: ext.name }),
              ext.version ? h('span', { class: 'version', text: `v${ext.version}` }) : null,
            ),
            ext.description ? h('div', { class: 'desc', text: ext.description }) : null,
          ),
          actions,
        ),
      );
    }
    container.appendChild(box);
  }
}

async function toggleLocalExtension(ext, btn) {
  btn.disabled = true;
  try {
    // Call chrome.management directly in the page (user-gesture context), then
    // ask the service worker to push the updated inventory.
    if (!chrome.management || typeof chrome.management.setEnabled !== 'function') {
      throw new Error('この端末では拡張機能を切り替えられません。');
    }
    await chrome.management.setEnabled(ext.id, !ext.enabled);
    showToast(`${ext.name} を${ext.enabled ? '無効' : '有効'}にしました`);
    await send('extensions:refresh').catch(() => {});
    await load();
  } catch (err) {
    showToast(err.message || '切り替えに失敗しました');
    btn.disabled = false;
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
