import {
  pollDeviceFlow as githubPollDeviceFlow,
  startDeviceFlow as githubStartDeviceFlow,
} from '../background/github.js';
import { resolveClientId } from '../shared/build-config.js';
import { icon } from '../shared/icons.js';
import { generatePassphrase, generateRandomPassword } from '../shared/passphrase.js';
import {
  clear,
  formatDateTime,
  formatDuration,
  formatRelative,
  h,
  initPageNav,
  openExtensionPage,
  send,
  showToast,
  statePill,
  watchStorageChanges,
  watchVisibility,
} from '../shared/ui.js';

const $ = (id) => document.getElementById(id);

let status = null;
let lastStatusSignature = '';
let settingsDirty = false;
initPageNav('options');
const flow = { timer: null, info: null, interval: 5 };

watchStorageChanges(
  ['syncStatus', 'auth', 'repoConfig', 'vaultMeta', 'vaultKey', 'vaultKeySaved', 'settings', 'devicesCache'],
  () => load({ live: true }),
  { delay: 400 },
);
watchVisibility(() => load({ live: true }));

bindEvents();
load();

async function load({ live = false } = {}) {
  try {
    const next = await send('status:get');
    const signature = JSON.stringify(next);
    if (live && signature === lastStatusSignature) return;
    lastStatusSignature = signature;
    status = next;
    render(live);
  } catch (err) {
    if (live) return;
    $('top-status').replaceChildren(h('span', { class: 'pill error', text: '状態取得失敗' }));
    showStatusError(err.message || String(err));
  }
}

function render(live = false) {
  const s = status;
  if (!s) return;
  $('top-status').replaceChildren(
    s.auth ? statePill(s.status.state, s.status.lastError) : h('span', { class: 'pill', text: '未サインイン' }),
  );
  renderOnboarding(s);
  renderCapabilities(s);
  populateInputs(s, live);
  renderAuth(s);
  renderRepo(s);
  renderVault(s);
  renderSettings(s);
  renderStatusPanel(s);
  renderDeviceManagement(s);
}

function populateInputs(s, live = false) {
  if (live && settingsDirty) return;
  const set = (id, value) => {
    const el = $(id);
    if (el && document.activeElement !== el) el.value = value;
  };
  set('repo-name', s.settings.repoName || 'siu-vault');
  set('device-name', s.settings.deviceName || '');
  set('interval', s.settings.syncIntervalMinutes || 5);
  $('auto-sync').checked = Boolean(s.settings.autoSync);
  const autoLock = String(s.settings.autoLockMinutes || 0);
  const autoLockSelect = $('auto-lock');
  if (![...autoLockSelect.options].some((o) => o.value === autoLock)) {
    autoLockSelect.appendChild(h('option', { value: autoLock, text: `${autoLock} 分` }));
  }
  autoLockSelect.value = autoLock;
  for (const scope of ['bookmarks', 'history', 'tabs', 'extensions']) {
    $(`scope-${scope}`).checked = s.settings.scopes?.[scope] !== false;
  }
  set('excluded-domains', (s.settings.excludedDomains || []).join('\n'));
}

function renderOnboarding(s) {
  const box = $('onboarding');
  if (!box) return;
  clear(box);
  const steps = [
    { n: 1, label: 'GitHub サインイン', done: Boolean(s.auth), target: 'sec-auth' },
    { n: 2, label: 'リポジトリ接続', done: Boolean(s.repo), target: 'sec-repo' },
    { n: 3, label: '保管庫の準備', done: Boolean(s.vault.exists && s.vault.unlocked), partial: Boolean(s.vault.exists && !s.vault.unlocked), target: 'sec-vault' },
    { n: 4, label: '同期', done: Boolean(s.status.lastSyncAt && s.status.state !== 'error'), error: s.status.state === 'error', target: 'sec-status' },
  ];
  box.appendChild(h('div', { class: 'onboarding-title', text: 'セットアップの進捗（クリックで該当セクションへ移動）' }));
  const row = h('div', { class: 'onboarding-steps' });
  for (const st of steps) {
    const stateText = st.done ? '完了' : st.error ? 'エラー' : st.partial ? 'ロック中' : '未完了';
    const cls = st.done ? 'ok' : st.error ? 'error' : st.partial ? 'warn' : '';
    row.appendChild(
      h('button', {
        class: `onboarding-step${st.done ? ' done' : ''}`,
        type: 'button',
        onclick: () => {
          const el = $(st.target);
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        },
      },
        h('span', { class: 'step-num' }, st.done ? icon('check', { size: 14 }) : String(st.n)),
        h('span', { class: 'step-label', text: st.label }),
        h('span', { class: `pill ${cls}`, text: stateText }),
      ),
    );
  }
  box.appendChild(row);
}

function renderCapabilities(s) {
  const box = $('capability-note');
  clear(box);
  const notes = [];
  if (!s.capabilities.nativeBookmarks) {
    notes.push(
      'この端末ではブラウザ標準のブックマーク API（chrome.bookmarks）が利用できません。ブックマークは拡張機能内の仮想ツリーで同期・閲覧・編集できます（ネイティブのブックマークバーには反映されません）。',
    );
  }
  if (!s.capabilities.nativeHistory) {
    notes.push(
      'この端末では履歴 API（chrome.history）が利用できません。閲覧履歴はこの拡張機能がタブの移動から記録します（インストール以降）。他端末の履歴は「履歴ページ」で閲覧できます。',
    );
  }
  for (const note of notes) {
    box.appendChild(h('div', { class: 'banner warn', text: note }));
  }
}

function showError(id, message) {
  const el = $(id);
  el.textContent = message;
  el.classList.remove('hidden');
}
function hideError(id) {
  $(id).classList.add('hidden');
  $(id).textContent = '';
}

function renderAuth(s) {
  if (s.auth) {
    $('auth-signed-in').classList.remove('hidden');
    $('auth-signed-out').classList.add('hidden');
    const avatar = $('auth-avatar');
    if (s.auth.avatarUrl) {
      avatar.src = s.auth.avatarUrl;
      avatar.classList.remove('hidden');
    } else {
      avatar.classList.add('hidden');
    }
    $('auth-name').textContent = s.auth.name || s.auth.login;
    $('auth-login').textContent =
      `@${s.auth.login} · ` +
      (s.auth.tokenType === 'pat' ? 'アクセストークン（手動設定）' : 'GitHub OAuth (Device Flow / SSO)');
  } else {
    $('auth-signed-in').classList.add('hidden');
    if (!flow.info) $('auth-signed-out').classList.remove('hidden');
    $('btn-signin').disabled = false;
  }
  $('btn-signout').onclick = handleSignOut;
  $('btn-signin').onclick = handleSignIn;
  $('btn-pat').onclick = handlePat;
}

function renderRepo(s) {
  const box = $('repo-status');
  clear(box);
  const createBtn = $('btn-create-repo');
  const connectBtn = $('btn-connect-repo');
  const disconnectBtn = $('btn-disconnect-repo');
  createBtn.disabled = !s.auth;
  connectBtn.disabled = !s.auth;
  createBtn.onclick = () => handleRepoAction('create');
  connectBtn.onclick = () => handleRepoAction('connect');
  disconnectBtn.onclick = handleDisconnectRepo;
  disconnectBtn.classList.toggle('hidden', !s.repo);
  if (s.repo) {
    box.appendChild(
      h('div', { class: 'row wrap' },
        h('span', { class: 'pill ok', text: '接続済み（プライベート）' }),
        h('span', { class: 'mono', text: `${s.repo.owner}/${s.repo.name}` }),
        s.repo.branch ? h('span', { class: 'muted small', text: `branch: ${s.repo.branch}` }) : null,
        h('a', {
          href: /^https:\/\/github\.com\//.test(s.repo.htmlUrl || '')
            ? s.repo.htmlUrl
            : `https://github.com/${s.repo.owner}/${s.repo.name}`,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'GitHub で開く',
        }),
      ),
    );
  } else {
    box.appendChild(
      h('span', {
        class: 'muted small',
        text: s.auth
          ? 'まだ接続されていません。リポジトリ名を入力して「新規リポジトリを作成」または「既存リポジトリに接続」を選んでください。'
          : '先に GitHub へサインインしてください。',
      }),
    );
  }
}

function renderVault(s) {
  const banner = $('vault-status');
  const createPanel = $('vault-create');
  const unlockPanel = $('vault-unlock');
  const unlockedPanel = $('vault-unlocked');
  createPanel.classList.add('hidden');
  unlockPanel.classList.add('hidden');
  unlockedPanel.classList.add('hidden');

  $('btn-lock').onclick = handleLock;
  $('remember-toggle').onchange = handleRememberToggle;

  const setBanner = (kind, iconName, text) => {
    banner.className = `banner ${kind}`;
    clear(banner);
    const row = h('span', { class: 'row' }, iconName ? icon(iconName, { size: 15 }) : null, text);
    banner.appendChild(row);
  };
  if (!s.auth || !s.repo) {
    setBanner('', 'alert', '先に手順 1（GitHub サインイン）と手順 2（リポジトリ接続）を完了してください。');
    return;
  }
  if (!s.vault.exists) {
    setBanner('warn', 'key', '保管庫はまだありません。新しいパスフレーズで作成してください（他の端末と共有するパスフレーズを決めてください）。');
    createPanel.classList.remove('hidden');
    return;
  }
  if (!s.vault.unlocked) {
    setBanner('warn', 'lock', 'ロック中 — 既存の暗号化保管庫があります。同じパスフレーズでロックを解除してください。');
    unlockPanel.classList.remove('hidden');
    return;
  }
  setBanner('ok', 'unlock', 'ロック解除済み — 同期データを復号できます。');
  unlockedPanel.classList.remove('hidden');
  $('remember-toggle').checked = Boolean(s.settings.rememberKey);
  $('vault-info').textContent =
    `方式: AES-256-GCM / PBKDF2-SHA256 ${Number(s.vault.iterations || 0).toLocaleString()} 回` +
    (s.vault.createdAt ? ` · 作成日: ${formatDateTime(s.vault.createdAt)}` : '');
}

function renderSettings(s) {
  $('btn-save-settings').onclick = handleSaveSettings;
  $('btn-history-resync').onclick = handleHistoryResync;
  $('btn-history-resync').disabled = !(s.repo && s.vault.unlocked) || s.status.state === 'syncing';
}

function renderStatusPanel(s) {
  const panel = $('status-panel');
  clear(panel);
  const details = s.status.details || {};
  const bm = details.bookmarks;
  const tabs = details.tabs;
  const historyDetails = details.history;
  const rows = [
    ['状態', statePill(s.status.state, s.status.lastError)],
    [
      '最終同期',
      s.status.lastSyncAt
        ? `${formatDateTime(s.status.lastSyncAt)}（${formatRelative(s.status.lastSyncAt)}）`
        : 'まだ同期していません',
    ],
    ['所要時間', s.status.lastDurationMs ? formatDuration(s.status.lastDurationMs) : '—'],
    [
      'ブックマーク',
      bm
        ? `${bm.bookmarks ?? 0} 件 / フォルダ ${bm.folders ?? 0} 件（${bm.source === 'virtual' ? '拡張機能内ツリー' : 'ネイティブ API'}）`
        : '—',
    ],
    ['タブ', tabs ? `${tabs.tabCount ?? 0} 件（${tabs.pushed ? '更新を送信' : '変更なし'}）` : '—'],
    [
      '履歴',
      `この端末の記録: ${s.local.historyEntries} 件（${s.local.historyMode === 'native' ? 'ネイティブ履歴 API' : 'タブ追跡'}）` +
        (historyDetails ? ` / 前回処理: ${historyDetails.dirtyShards ?? 0} シャード` : ''),
    ],
    ['この端末', `${s.settings.deviceName}（${s.settings.deviceId.slice(0, 8)}…）`],
    ['同期先', s.repo ? `${s.repo.owner}/${s.repo.name}` : '未接続'],
    ['パスフレーズ記憶', s.settings.rememberKey ? 'この端末で記憶する' : '記憶しない（ブラウザ終了でロック）'],
  ];
  const dl = h('dl', { class: 'kv' });
  for (const [key, value] of rows) {
    dl.appendChild(h('dt', { text: key }));
    const dd = h('dd');
    if (value instanceof Node) dd.appendChild(value);
    else dd.textContent = String(value);
    dl.appendChild(dd);
  }
  panel.appendChild(dl);

  if (s.status.state === 'error' && s.status.lastError) {
    const box = $('status-error');
    clear(box);
    box.classList.remove('hidden');
    box.appendChild(
      h('div', { class: 'stack' },
        h('div', { text: s.status.lastError }),
        s.status.lastErrorCode === 'PASSPHRASE_MISMATCH'
          ? h('div', {},
              h('button', {
                class: 'btn small',
                text: 'ロック解除し直す',
                onclick: async (event) => {
                  event.currentTarget.disabled = true;
                  try {
                    await send('vault:lock');
                    settingsDirty = false;
                    lastStatusSignature = '';
                    await load();
                    $('sec-vault').scrollIntoView({ behavior: 'smooth' });
                    showToast('ロックしました。新しいパスフレーズでロック解除してください');
                  } catch (err) {
                    showToast(err.message);
                    event.currentTarget.disabled = false;
                  }
                },
              }))
          : null,
      ),
    );
  } else {
    hideError('status-error');
  }

  const syncBtn = $('btn-sync-now');
  syncBtn.disabled = !(s.repo && s.vault.unlocked) || s.status.state === 'syncing';
  syncBtn.onclick = handleSyncNow;
  $('btn-open-history').onclick = () => openExtensionPage('src/history/history.html');
  $('btn-open-bookmarks').onclick = () => openExtensionPage('src/bookmarks/bookmarks.html');
  $('btn-open-extensions').onclick = () => openExtensionPage('src/extensions/extensions.html');
}

function showStatusError(message) {
  showError('status-error', message);
}

// ---------------------------------------------------------------------------
// Auth handlers
// ---------------------------------------------------------------------------

async function handleSignIn() {
  hideError('auth-error');
  const btn = $('btn-signin');
  btn.disabled = true;
  try {
    let started;
    let context = { direct: false, clientId: '', deviceCode: '' };
    try {
      started = await send('auth:device-start');
    } catch (err) {
      if (err.code !== 'NETWORK') throw err;
      // Fallback for environments where the service worker cannot reach
      // github.com (e.g. some Android/Chromium builds): run Device Flow
      // directly from this extension page.
      const clientId = resolveClientId();
      if (!clientId) throw err;
      started = await githubStartDeviceFlow({ clientId });
      context = { direct: true, clientId, deviceCode: started.deviceCode };
    }
    startDeviceFlow(started, context);
  } catch (err) {
    btn.disabled = false;
    showError('auth-error', err.message);
  }
}

function startDeviceFlow(info, context = {}) {
  stopFlow();
  flow.info = info;
  flow.direct = Boolean(context.direct);
  flow.clientId = context.clientId || '';
  flow.deviceCode = context.deviceCode || '';
  flow.interval = Number(info.interval) || 5;
  $('auth-signed-out').classList.add('hidden');
  $('device-flow').classList.remove('hidden');
  $('user-code').textContent = info.userCode || '----';
  $('flow-status').textContent = 'GitHub での承認を待っています…';
  const candidate = info.verificationUriComplete || info.verificationUri || '';
  const url = /^https:\/\/github\.com\/login\//.test(candidate)
    ? candidate
    : 'https://github.com/login/device';
  const openVerification = async () => {
    try {
      await chrome.tabs.create({ url });
    } catch {
      window.open(url, '_blank', 'noopener');
    }
  };
  $('btn-open-verify').onclick = openVerification;
  openVerification();
  schedulePoll();
}

function schedulePoll() {
  if (!flow.info) return;
  flow.timer = setTimeout(pollDevice, Math.max(1, flow.interval) * 1000);
}

async function pollDevice() {
  if (!flow.info) return;
  try {
    let result;
    if (flow.direct) {
      const raw = await githubPollDeviceFlow({
        clientId: flow.clientId,
        deviceCode: flow.deviceCode,
      });
      if (raw.status === 'success') {
        const res = await send('auth:set-token', {
          token: raw.token,
          tokenType: 'oauth',
          scope: raw.scope || '',
        });
        result = { status: 'success', user: res.user };
      } else {
        result = raw;
      }
    } else {
      result = await send('auth:device-poll');
    }
    if (!flow.info) return;
    if (result.status === 'pending') {
      $('flow-status').textContent = 'GitHub での承認を待っています…';
      schedulePoll();
      return;
    }
    if (result.status === 'slow_down') {
      flow.interval = Number(result.interval) || flow.interval + 5;
      $('flow-status').textContent = 'GitHub の指示により確認間隔を延長しています…';
      schedulePoll();
      return;
    }
    if (result.status === 'expired') {
      failFlow('認証コードの有効期限が切れました。もう一度「GitHub でサインイン」を押してください。');
      return;
    }
    if (result.status === 'denied') {
      failFlow('GitHub での認証がキャンセルされました。');
      return;
    }
    if (result.status === 'success') {
      stopFlow();
      $('device-flow').classList.add('hidden');
      $('auth-signed-out').classList.remove('hidden');
      showToast(`@${result.user.login} でサインインしました`);
      await load();
      return;
    }
    schedulePoll();
  } catch (err) {
    failFlow(err.message || '認証状態の確認に失敗しました。');
  }
}

function failFlow(message) {
  stopFlow();
  $('device-flow').classList.add('hidden');
  $('auth-signed-out').classList.remove('hidden');
  $('btn-signin').disabled = false;
  showError('auth-error', message);
}

function stopFlow() {
  if (flow.timer) clearTimeout(flow.timer);
  flow.timer = null;
  flow.info = null;
  flow.direct = false;
  flow.clientId = '';
  flow.deviceCode = '';
}

async function handlePat() {
  const token = $('pat-input').value.trim();
  if (!token) {
    showError('auth-error', 'アクセストークンを入力してください。');
    return;
  }
  hideError('auth-error');
  const btn = $('btn-pat');
  btn.disabled = true;
  try {
    const res = await send('auth:set-token', { token });
    $('pat-input').value = '';
    showToast(`@${res.user.login} で接続しました`);
    await load();
  } catch (err) {
    showError('auth-error', err.message);
  } finally {
    btn.disabled = false;
  }
}

async function handleSignOut() {
  if (!window.confirm('サインアウトすると認証情報と保管庫のロック状態がクリアされます。よろしいですか？')) return;
  stopFlow();
  try {
    await send('auth:sign-out');
    hideError('auth-error');
    showToast('サインアウトしました');
    await load();
  } catch (err) {
    showError('auth-error', err.message);
  }
}

// ---------------------------------------------------------------------------
// Repo / vault handlers
// ---------------------------------------------------------------------------

async function handleRepoAction(mode) {
  const repoName = $('repo-name').value.trim();
  hideError('repo-error');
  const btn = mode === 'create' ? $('btn-create-repo') : $('btn-connect-repo');
  const previous = btn.textContent;
  btn.disabled = true;
  btn.textContent = mode === 'create' ? '作成中…' : '接続中…';
  try {
    const res = await send('repo:connect', { repoName, mode });
    await send('options:save', { repoName: res.repo.name });
    settingsDirty = false;
    lastStatusSignature = '';
    showToast(
      res.repo.created
        ? `プライベートリポジトリ ${res.repo.owner}/${res.repo.name} を作成しました`
        : `${res.repo.owner}/${res.repo.name} に接続しました`,
    );
    await load();
  } catch (err) {
    showError('repo-error', err.message);
    btn.disabled = false;
    btn.textContent = previous;
  }
}

async function handleDisconnectRepo() {
  if (
    !window.confirm(
      '同期リポジトリとの接続を解除します。ローカルのブックマーク・履歴は残りますが、保管庫のロックは解除され、再接続時はパスフレーズ（またはリカバリーコード）の入力が必要です。よろしいですか？',
    )
  ) {
    return;
  }
  hideError('repo-error');
  const btn = $('btn-disconnect-repo');
  btn.disabled = true;
  try {
    await send('repo:disconnect');
    showToast('同期リポジトリの接続を解除しました');
    await load();
  } catch (err) {
    showError('repo-error', err.message);
  } finally {
    btn.disabled = false;
  }
}

async function handleVaultCreate() {
  hideError('vault-error');
  const passphrase = $('vault-pass').value;
  const confirmPass = $('vault-pass2').value;
  if (passphrase.length < 10) {
    showError('vault-error', 'パスフレーズは 10 文字以上にしてください。');
    return;
  }
  if (passphrase !== confirmPass) {
    showError('vault-error', '確認用パスフレーズが一致しません。');
    return;
  }
  const btn = $('btn-vault-create');
  const previous = btn.textContent;
  btn.disabled = true;
  btn.textContent = '作成中…';
  try {
    const res = await send('vault:create', {
      passphrase,
      remember: $('remember-create').checked,
    });
    $('vault-pass').value = '';
    $('vault-pass2').value = '';
    resetGeneratedPreview();
    if (res.recoveryCode) showRecoveryCode(res.recoveryCode);
    showToast('暗号化保管庫を作成しました');
    await load();
  } catch (err) {
    showError('vault-error', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = previous;
  }
}

async function handleVaultUnlock() {
  hideError('vault-error');
  const passphrase = $('unlock-pass').value;
  if (!passphrase) {
    showError('vault-error', 'パスフレーズを入力してください。');
    return;
  }
  const btn = $('btn-vault-unlock');
  const previous = btn.textContent;
  btn.disabled = true;
  btn.textContent = '解除中…';
  try {
    await send('vault:unlock', {
      passphrase,
      remember: $('remember-unlock').checked,
    });
    $('unlock-pass').value = '';
    showToast('ロックを解除しました');
    await load();
  } catch (err) {
    showError('vault-error', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = previous;
  }
}

async function handleLock() {
  try {
    await send('vault:lock');
    showToast('ロックしました');
    await load();
  } catch (err) {
    showError('vault-error', err.message);
  }
}

async function handleRememberToggle(event) {
  const checked = event.currentTarget.checked;
  event.currentTarget.disabled = true;
  try {
    await send('options:save', { rememberKey: checked });
    showToast(checked ? 'この端末でキーを記憶します' : 'キーの記憶を解除しました');
    await load();
  } catch (err) {
    showError('vault-error', err.message);
  }
}

// ---------------------------------------------------------------------------
// Settings / sync handlers
// ---------------------------------------------------------------------------

async function handleSaveSettings() {
  $('settings-msg').textContent = '';
  hideError('status-error');
  try {
    await send('options:save', {
      repoName: $('repo-name').value.trim(),
      deviceName: $('device-name').value.trim(),
      syncIntervalMinutes: Number($('interval').value),
      autoSync: $('auto-sync').checked,
      autoLockMinutes: Number($('auto-lock').value),
      excludedDomains: $('excluded-domains').value,
      scopes: {
        bookmarks: $('scope-bookmarks').checked,
        history: $('scope-history').checked,
        tabs: $('scope-tabs').checked,
        extensions: $('scope-extensions').checked,
      },
    });
    settingsDirty = false;
    lastStatusSignature = '';
    $('settings-msg').textContent = '保存しました';
    showToast('設定を保存しました');
    await load();
    $('settings-msg').textContent = '保存しました';
    setTimeout(() => {
      if ($('settings-msg')) $('settings-msg').textContent = '';
    }, 3000);
  } catch (err) {
    showStatusError(err.message);
  }
}

async function handleSyncNow() {
  const btn = $('btn-sync-now');
  const previous = btn.textContent;
  btn.disabled = true;
  btn.textContent = '同期中…';
  hideError('status-error');
  try {
    const res = await send('sync:now', {});
    if (!res.ok) showToast(res.error || '同期に失敗しました');
    else showToast('同期が完了しました');
    await load();
    if (!res.ok) showStatusError(res.error || '同期に失敗しました');
  } catch (err) {
    await load();
    showStatusError(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = previous;
  }
}

async function handleCreateRecovery() {
  hideError('vault-error');
  const btn = $('btn-create-recovery');
  btn.disabled = true;
  try {
    const res = await send('vault:create-recovery');
    showRecoveryCode(res.recoveryCode);
    showToast('リカバリーコードを生成しました（以前のコードは無効になりました）');
  } catch (err) {
    showError('vault-error', err.message);
  } finally {
    btn.disabled = false;
  }
}

async function handleChangePassphrase() {
  hideError('vault-error');
  const current = $('change-current').value;
  const next = $('change-new').value;
  const confirmNext = $('change-new2').value;
  if (next.length < 10) {
    showError('vault-error', '新しいパスフレーズは 10 文字以上にしてください。');
    return;
  }
  if (next !== confirmNext) {
    showError('vault-error', '新しいパスフレーズ（確認）が一致しません。');
    return;
  }
  const btn = $('btn-change-passphrase');
  btn.disabled = true;
  btn.textContent = '変更中…';
  try {
    const res = await send('vault:change-passphrase', {
      currentPassphrase: current,
      newPassphrase: next,
    });
    $('change-current').value = '';
    $('change-new').value = '';
    $('change-new2').value = '';
    if (res.recoveryCode) showRecoveryCode(res.recoveryCode);
    showToast('パスフレーズを変更しました。他端末では再ロック解除が必要です');
    await load();
  } catch (err) {
    showError('vault-error', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'パスフレーズを変更';
  }
}

async function handleResetCloud() {
  if (!window.confirm('クラウド上の同期データ（ブックマーク・履歴・タブ・拡張機能・バックアップ・受信箱）をすべて削除します。よろしいですか？保管庫は残ります。')) return;
  const btn = $('btn-reset-cloud');
  btn.disabled = true;
  hideError('manage-error');
  try {
    const res = await send('cloud:reset');
    showToast(`${res.deleted} 個のファイルを削除しました。次回同期でこの端末のデータが再アップロードされます`);
    await load();
  } catch (err) {
    showError('manage-error', err.message);
  } finally {
    btn.disabled = false;
  }
}

async function handleHistoryResync() {
  const btn = $('btn-history-resync');
  const previous = btn.textContent;
  btn.disabled = true;
  btn.textContent = '再インポート中…';
  hideError('status-error');
  try {
    const res = await send('history:full-resync');
    if (res.ok) showToast('履歴を再インポートして同期しました');
    await load();
    if (!res.ok) showStatusError(res.error || '履歴の再同期に失敗しました');
  } catch (err) {
    await load();
    showStatusError(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = previous;
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function showRecoveryCode(code) {
  if (!code) return;
  $('recovery-code').textContent = code;
  $('recovery-panel').classList.remove('hidden');
  $('recovery-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderDeviceManagement(s) {
  const list = $('device-manage-list');
  if (!list) return;
  clear(list);
  const devices = Object.values(s.devices || {});
  if (devices.length === 0) {
    list.appendChild(h('div', { class: 'empty', text: '同期済みの端末はまだありません。' }));
    return;
  }
  for (const device of devices) {
    const isSelf = device.id === s.settings.deviceId;
    const row = h('div', { class: 'list-item' },
      h('div', { class: 'info' },
        h('div', { class: 'title', text: device.name || device.id.slice(0, 8) }),
        h('div', { class: 'sub', text: `${device.id.slice(0, 8)}… ${device.platform || ''}` }),
      ),
    );
    if (isSelf) {
      row.appendChild(h('span', { class: 'pill ok', text: 'この端末' }));
    } else {
      const btn = h('button', { class: 'btn small danger', text: 'この端末のデータを削除' });
      btn.onclick = async () => {
        if (!window.confirm(`「${device.name || device.id}」の同期データ（タブ・拡張機能・履歴・受信箱）をリポジトリから削除します。よろしいですか？`)) return;
        btn.disabled = true;
        try {
          const res = await send('devices:remove', { deviceId: device.id });
          showToast(`削除しました（${res.deletedFiles} ファイル）`);
          await load();
        } catch (err) {
          showError('manage-error', err.message);
          btn.disabled = false;
        }
      };
      row.appendChild(btn);
    }
    list.appendChild(row);
  }
}

function resetGeneratedPreview() {
  const preview = $('generator-preview');
  const code = $('generated-passphrase');
  if (preview && code) {
    preview.classList.add('hidden');
    code.textContent = '';
  }
}

function handleGeneratePassphrase() {
  const style = $('generator-style').value;
  const value = style === 'random' ? generateRandomPassword() : generatePassphrase();
  $('vault-pass').value = value;
  $('vault-pass2').value = value;
  $('generated-passphrase').textContent = value;
  $('generator-preview').classList.remove('hidden');
  $('show-passphrase').checked = false;
  $('vault-pass').type = 'password';
  $('vault-pass2').type = 'password';
  showToast('パスフレーズを生成しました');
}

function bindEvents() {
  for (const id of [
    'repo-name',
    'device-name',
    'interval',
    'auto-sync',
    'auto-lock',
    'scope-bookmarks',
    'scope-history',
    'scope-tabs',
    'scope-extensions',
    'excluded-domains',
  ]) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', () => {
      settingsDirty = true;
    });
    el.addEventListener('change', () => {
      settingsDirty = true;
    });
  }
  $('vault-create-form').addEventListener('submit', (event) => {
    event.preventDefault();
    handleVaultCreate();
  });
  $('vault-unlock-form').addEventListener('submit', (event) => {
    event.preventDefault();
    handleVaultUnlock();
  });
  $('change-passphrase-form').addEventListener('submit', (event) => {
    event.preventDefault();
    handleChangePassphrase();
  });
  $('btn-create-recovery').onclick = handleCreateRecovery;
  $('btn-copy-recovery').onclick = async () => {
    const code = $('recovery-code').textContent.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      showToast('リカバリーコードをコピーしました');
    } catch {
      showToast('コピーできませんでした');
    }
  };
  $('btn-close-recovery').onclick = () => {
    $('recovery-panel').classList.add('hidden');
    $('recovery-code').textContent = '';
  };
  $('btn-reset-cloud').onclick = handleResetCloud;
  $('btn-generate').onclick = handleGeneratePassphrase;
  $('btn-copy-generated').onclick = async () => {
    const value = $('generated-passphrase').textContent;
    if (!value) {
      showToast('先にパスフレーズを生成してください');
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      showToast('パスフレーズをコピーしました');
    } catch {
      showToast('コピーできませんでした。表示されている値を選択してコピーしてください。');
    }
  };
  $('show-passphrase').onchange = (event) => {
    const type = event.currentTarget.checked ? 'text' : 'password';
    $('vault-pass').type = type;
    $('vault-pass2').type = type;
  };
  for (const id of ['vault-pass', 'vault-pass2']) {
    $(id).addEventListener('input', () => {
      if ($('generated-passphrase').textContent !== $(id).value) resetGeneratedPreview();
    });
  }
  $('btn-cancel-flow').onclick = () => {
    stopFlow();
    $('device-flow').classList.add('hidden');
    $('auth-signed-out').classList.remove('hidden');
    $('btn-signin').disabled = false;
    send('auth:device-cancel').catch(() => {});
  };
  $('btn-copy-code').onclick = async () => {
    const code = $('user-code').textContent.trim();
    try {
      await navigator.clipboard.writeText(code);
      showToast('コードをコピーしました');
    } catch {
      showToast('コピーできませんでした。コードを選択してコピーしてください。');
    }
  };
}
