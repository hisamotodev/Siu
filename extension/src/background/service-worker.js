// MV3 service worker: message API for the UI, event listeners that trigger
// incremental syncs, periodic alarm, and badge updates.

import { verifyVaultKey } from '../shared/crypto.js';
import { GitHubClient, pollDeviceFlow, startDeviceFlow } from './github.js';
import * as store from './store.js';
import * as engine from './sync-engine.js';
import { createVaultInRepo, fetchVaultMeta, joinVault } from './vault.js';

const ALARM_NAME = 'htsync-periodic';
const REPO_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

class HandlerError extends Error {
  constructor(message, code = 'BAD_REQUEST') {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Alarms / badge
// ---------------------------------------------------------------------------

async function updateAlarm() {
  const settings = await store.getSettings();
  if (settings.autoSync) {
    await chrome.alarms.create(ALARM_NAME, {
      periodInMinutes: store.clampInterval(settings.syncIntervalMinutes),
      delayInMinutes: 1,
    });
  } else {
    await chrome.alarms.clear(ALARM_NAME);
  }
}

async function refreshBadge() {
  try {
    const status = await store.getSyncStatus();
    let text = '';
    if (status.state === 'syncing') text = '…';
    else if (status.state === 'error') text = '!';
    await chrome.action.setBadgeText({ text });
    if (status.state === 'error') {
      await chrome.action.setBadgeBackgroundColor({ color: '#c0392b' });
    } else if (status.state === 'syncing') {
      await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
    }
  } catch {
    // ignore badge errors
  }
}

async function triggerSync(opts = {}) {
  try {
    const result = await engine.runSync(opts);
    await refreshBadge();
    return { ok: true, status: result.status, result: result.result };
  } catch (err) {
    await refreshBadge();
    return {
      ok: false,
      error: err?.message || String(err),
      code: err?.code || '',
      status: await store.getSyncStatus(),
    };
  }
}

async function canAutoSync() {
  try {
    const settings = await store.getSettings();
    if (!settings.autoSync) return false;
    const auth = await store.getAuth();
    if (!auth?.token) return false;
    const repo = await store.getRepoConfig();
    if (!repo?.owner || !repo?.name) return false;
    if (!(await store.isVaultUnlocked())) return false;
    return true;
  } catch {
    return false;
  }
}

async function autoSync(scopes, reason) {
  if (!(await canAutoSync())) return;
  await triggerSync({ scopes, reason });
}

// ---------------------------------------------------------------------------
// Debounced triggers
// ---------------------------------------------------------------------------

const timers = new Map();

function scheduleSync(key, scopes, delayMs, reason) {
  const existing = timers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    timers.delete(key);
    autoSync(scopes, reason).catch(() => {});
  }, delayMs);
  timers.set(key, timer);
}

// ---------------------------------------------------------------------------
// Status and message handlers
// ---------------------------------------------------------------------------

async function getStatusSummary() {
  const settings = await store.getSettings();
  const auth = await store.getAuth();
  const repo = await store.getRepoConfig();
  const vaultMeta = await store.getVaultMetaCache();
  const unlocked = await store.isVaultUnlocked();
  const status = await store.getSyncStatus();
  const historyState = await store.getHistorySyncState();
  const devices = await store.getDevicesCache();
  const capabilities = engine.getCapabilities();
  return {
    settings: {
      clientId: settings.clientId,
      repoName: settings.repoName,
      autoSync: settings.autoSync,
      syncIntervalMinutes: settings.syncIntervalMinutes,
      rememberKey: settings.rememberKey,
      deviceId: settings.deviceId,
      deviceName: settings.deviceName,
    },
    auth: auth
      ? {
          login: auth.login,
          name: auth.name || '',
          avatarUrl: auth.avatarUrl || '',
          tokenType: auth.tokenType || 'oauth',
          connectedAt: auth.connectedAt || 0,
        }
      : null,
    repo: repo
      ? {
          owner: repo.owner,
          name: repo.name,
          branch: repo.branch || '',
          htmlUrl: repo.htmlUrl || `https://github.com/${repo.owner}/${repo.name}`,
        }
      : null,
    vault: {
      exists: Boolean(vaultMeta),
      unlocked,
      iterations: vaultMeta?.iterations || 0,
      createdAt: vaultMeta?.createdAt || 0,
      format: vaultMeta?.format || '',
    },
    status: {
      state: status.state,
      lastSyncAt: status.lastSyncAt,
      lastError: status.lastError,
      lastErrorAt: status.lastErrorAt,
      lastDurationMs: status.lastDurationMs,
      details: status.details || {},
    },
    capabilities,
    local: {
      historyEntries: Object.keys(historyState.entries || {}).length,
      historyMode: historyState.mode || (capabilities.nativeHistory ? 'native' : 'tracker'),
    },
    devices,
  };
}

async function resetCachesForNewVault() {
  await store.removeKey(chrome.storage.local, 'fileCache');
  await store.removeKey(chrome.storage.local, 'devicesCache');
  await store.resetBookmarkSnapshot();
  await engine.markAllHistoryDirty();
  await store.setSyncStatus({
    state: 'idle',
    lastSyncAt: 0,
    lastError: '',
    lastErrorAt: 0,
    lastDurationMs: 0,
    details: {},
  });
}

function requireClientId(value) {
  const id = String(value || '').trim();
  if (!id) {
    throw new HandlerError(
      'GitHub OAuth App の Client ID を入力してください（README の「GitHub SSO の設定」を参照）。',
      'MISSING_CLIENT_ID',
    );
  }
  return id;
}

async function completeSignIn({ token, tokenType, scope }) {
  const client = new GitHubClient({ token });
  const user = await client.getUser();
  const previous = await store.getAuth();
  if (previous?.login && previous.login !== user.login) await store.clearAuth();
  const auth = {
    token,
    tokenType,
    scope: scope || '',
    login: user.login,
    name: user.name,
    avatarUrl: user.avatarUrl,
    connectedAt: Date.now(),
  };
  await store.setAuth(auth);
  await store.clearPendingDeviceFlow();
  return { login: user.login, name: user.name, avatarUrl: user.avatarUrl, tokenType };
}

async function handleRepoConnect({ repoName }) {
  const auth = await store.getAuth();
  if (!auth?.token) throw new HandlerError('GitHub にサインインしてください。', 'NO_AUTH');
  const name = String(repoName || '').trim();
  if (!REPO_NAME_PATTERN.test(name)) {
    throw new HandlerError(
      'リポジトリ名は英数字と . _ - のみ、1〜100 文字で入力してください。',
      'BAD_REPO_NAME',
    );
  }
  const previousConfig = await store.getRepoConfig();
  const client = new GitHubClient({ token: auth.token });
  let repo = await client.getRepo(auth.login, name);
  let created = false;
  if (repo) {
    if (!repo.private) {
      throw new HandlerError(
        '公開リポジトリは同期先に使えません。プライベートリポジトリの名前を指定してください。',
        'REPO_NOT_PRIVATE',
      );
    }
  } else {
    repo = await client.createPrivateRepo(name);
    created = true;
  }
  const config = {
    owner: repo.owner || auth.login,
    name: repo.name || name,
    branch: repo.defaultBranch || 'main',
    htmlUrl: repo.htmlUrl || `https://github.com/${repo.owner || auth.login}/${repo.name || name}`,
    connectedAt: Date.now(),
  };
  const changedRepo =
    !previousConfig ||
    previousConfig.owner !== config.owner ||
    previousConfig.name !== config.name ||
    (previousConfig.branch || '') !== (config.branch || '');
  await store.setRepoConfig(config);

  const meta = await fetchVaultMeta(client, config);
  if (meta) await store.setVaultMeta(meta);
  else await store.removeKey(chrome.storage.local, 'vaultMeta');

  let unlocked = false;
  if (meta) {
    const existingKey = await store.getVaultKeyBytes();
    if (existingKey && (await verifyVaultKey(meta, existingKey))) unlocked = true;
    else if (existingKey) await store.clearVaultKey();
  } else {
    await store.clearVaultKey();
  }

  if (changedRepo) await resetCachesForNewVault();

  return {
    repo: {
      owner: config.owner,
      name: config.name,
      branch: config.branch,
      htmlUrl: config.htmlUrl,
      created,
      private: true,
    },
    vault: {
      exists: Boolean(meta),
      unlocked,
      meta: meta
        ? {
            format: meta.format,
            kdf: meta.kdf,
            iterations: meta.iterations,
            createdAt: meta.createdAt || 0,
          }
        : null,
    },
  };
}

async function handleVaultCreate({ passphrase, remember }) {
  const auth = await store.getAuth();
  if (!auth?.token) throw new HandlerError('GitHub にサインインしてください。', 'NO_AUTH');
  const repo = await store.getRepoConfig();
  if (!repo?.owner || !repo?.name) {
    throw new HandlerError('先に同期リポジトリを接続してください。', 'NO_REPO');
  }
  const settings = await store.getSettings();
  const client = new GitHubClient({ token: auth.token });
  const { meta, keyBytes } = await createVaultInRepo(client, repo, String(passphrase || ''), {
    deviceId: settings.deviceId,
  });
  await store.setVaultMeta(meta);
  await store.setVaultKey(keyBytes, { remember: Boolean(remember) });
  await store.saveSettings({ rememberKey: Boolean(remember) });
  await resetCachesForNewVault();
  return { ok: true, vault: { exists: true, unlocked: true, iterations: meta.iterations } };
}

async function handleVaultUnlock({ passphrase, remember }) {
  const auth = await store.getAuth();
  if (!auth?.token) throw new HandlerError('GitHub にサインインしてください。', 'NO_AUTH');
  const repo = await store.getRepoConfig();
  if (!repo?.owner || !repo?.name) {
    throw new HandlerError('先に同期リポジトリを接続してください。', 'NO_REPO');
  }
  const client = new GitHubClient({ token: auth.token });
  const { meta, keyBytes } = await joinVault(client, repo, String(passphrase || ''));
  await store.setVaultMeta(meta);
  await store.setVaultKey(keyBytes, { remember: Boolean(remember) });
  await store.saveSettings({ rememberKey: Boolean(remember) });
  return { ok: true };
}

async function handleVaultLock() {
  await store.clearVaultKey();
  await store.saveSettings({ rememberKey: false });
  return { ok: true };
}

async function handleOptionsSave(patch = {}) {
  const allowed = {};
  if (typeof patch.clientId === 'string') allowed.clientId = patch.clientId.trim();
  if (typeof patch.repoName === 'string') {
    const name = patch.repoName.trim();
    if (!REPO_NAME_PATTERN.test(name)) {
      throw new HandlerError(
        'リポジトリ名は英数字と . _ - のみ、1〜100 文字で入力してください。',
        'BAD_REPO_NAME',
      );
    }
    allowed.repoName = name;
  }
  if (typeof patch.autoSync === 'boolean') allowed.autoSync = patch.autoSync;
  if (patch.syncIntervalMinutes !== undefined) {
    allowed.syncIntervalMinutes = store.clampInterval(patch.syncIntervalMinutes);
  }
  if (typeof patch.deviceName === 'string') {
    allowed.deviceName = patch.deviceName.trim().slice(0, 80) || store.defaultDeviceName();
  }
  if (typeof patch.rememberKey === 'boolean') allowed.rememberKey = patch.rememberKey;
  const next = await store.saveSettings(allowed);

  if ('rememberKey' in allowed) {
    const keyBytes = await store.getVaultKeyBytes();
    if (keyBytes) await store.setVaultKey(keyBytes, { remember: next.rememberKey });
    else if (!next.rememberKey) await store.removeKey(chrome.storage.local, 'vaultKeySaved');
  }
  await updateAlarm();
  return { ok: true };
}

async function handleMessage(message) {
  const type = message?.type;
  const payload = message?.payload || {};
  switch (type) {
    case 'status:get':
      return getStatusSummary();

    case 'options:save':
      return handleOptionsSave(payload);

    case 'auth:device-start': {
      const settings = await store.getSettings();
      const clientId = requireClientId(payload.clientId || settings.clientId);
      const flow = await startDeviceFlow({ clientId });
      await store.setPendingDeviceFlow({
        clientId,
        deviceCode: flow.deviceCode,
        interval: flow.interval,
        startedAt: Date.now(),
        expiresIn: flow.expiresIn,
      });
      return {
        userCode: flow.userCode,
        verificationUri: flow.verificationUri,
        verificationUriComplete: flow.verificationUriComplete,
        expiresIn: flow.expiresIn,
        interval: flow.interval,
      };
    }

    case 'auth:device-poll': {
      const pending = await store.getPendingDeviceFlow();
      if (!pending?.deviceCode) {
        throw new HandlerError('認証セッションがありません。もう一度サインインを開始してください。', 'NO_PENDING_AUTH');
      }
      if (Date.now() > pending.startedAt + pending.expiresIn * 1000) {
        await store.clearPendingDeviceFlow();
        return { status: 'expired' };
      }
      const result = await pollDeviceFlow({
        clientId: pending.clientId,
        deviceCode: pending.deviceCode,
      });
      if (result.status === 'success') {
        const user = await completeSignIn({
          token: result.token,
          tokenType: 'oauth',
          scope: result.scope || '',
        });
        return { status: 'success', user };
      }
      if (result.status === 'expired' || result.status === 'denied') {
        await store.clearPendingDeviceFlow();
      }
      return result;
    }

    case 'auth:device-cancel':
      await store.clearPendingDeviceFlow();
      return { ok: true };

    case 'auth:set-token': {
      const token = String(payload.token || '').trim();
      if (!token) throw new HandlerError('アクセストークンを入力してください。', 'EMPTY_TOKEN');
      const user = await completeSignIn({ token, tokenType: 'pat', scope: 'manual' });
      return { user };
    }

    case 'auth:sign-out':
      await store.clearPendingDeviceFlow();
      await store.clearAuth();
      await refreshBadge();
      return { ok: true };

    case 'repo:connect':
      return handleRepoConnect({ repoName: payload.repoName });

    case 'vault:create':
      return handleVaultCreate(payload);

    case 'vault:unlock':
      return handleVaultUnlock(payload);

    case 'vault:lock':
      return handleVaultLock();

    case 'sync:now':
      return triggerSync({ scopes: engine.ALL_SCOPES, force: Boolean(payload.force), reason: 'manual' });

    case 'history:full-resync': {
      await engine.markAllHistoryDirty();
      return triggerSync({ scopes: ['history'], force: true, reason: 'history-resync' });
    }

    case 'data:remoteTabs':
      return { devices: await engine.getRemoteTabs() };

    case 'data:unifiedHistory':
      return engine.getUnifiedHistory({ query: payload.query || '', limit: payload.limit || 0 });

    case 'data:bookmarks':
      return engine.getBookmarkTreeForUi();

    case 'bookmarks:add': {
      await engine.addVirtualBookmark({
        parentGuid: payload.parentGuid,
        title: payload.title,
        url: payload.url,
      });
      const sync = await triggerSync({ scopes: ['bookmarks'], reason: 'virtual-edit' });
      return { ok: true, sync };
    }

    case 'bookmarks:addFolder': {
      await engine.addVirtualFolder({ parentGuid: payload.parentGuid, title: payload.title });
      const sync = await triggerSync({ scopes: ['bookmarks'], reason: 'virtual-edit' });
      return { ok: true, sync };
    }

    case 'bookmarks:remove': {
      await engine.removeVirtualBookmark({ guid: payload.guid });
      const sync = await triggerSync({ scopes: ['bookmarks'], reason: 'virtual-edit' });
      return { ok: true, sync };
    }

    default:
      throw new HandlerError(`不明なメッセージ: ${String(type)}`, 'UNKNOWN_MESSAGE');
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: err?.message || String(err),
        code: err?.code || '',
      }),
    );
  return true;
});

// ---------------------------------------------------------------------------
// Lifecycle and browser events
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  (async () => {
    await store.getSettings();
    await updateAlarm();
    await refreshBadge();
  })().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  (async () => {
    await updateAlarm();
    await refreshBadge();
    await autoSync(engine.ALL_SCOPES, 'startup');
  })().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM_NAME) {
    autoSync(engine.ALL_SCOPES, 'alarm').catch(() => {});
  }
});

// Bookmarks events → debounced bookmarks sync.
if (chrome.bookmarks) {
  const bookmarkEvents = [
    'onCreated',
    'onRemoved',
    'onChanged',
    'onMoved',
    'onChildrenReordered',
    'onImportEnded',
  ];
  for (const eventName of bookmarkEvents) {
    if (chrome.bookmarks[eventName]?.addListener) {
      chrome.bookmarks[eventName].addListener(() => {
        scheduleSync('bookmarks', ['bookmarks'], 4000, 'bookmarks-event');
      });
    }
  }
}

// Native history events.
if (chrome.history) {
  if (chrome.history.onVisited?.addListener) {
    chrome.history.onVisited.addListener((item) => {
      engine
        .onNativeHistoryVisited(item)
        .then(() => scheduleSync('history', ['history'], 8000, 'history-event'))
        .catch(() => {});
    });
  }
  if (chrome.history.onVisitRemoved?.addListener) {
    chrome.history.onVisitRemoved.addListener((removed) => {
      engine
        .onNativeHistoryRemoved(removed)
        .then(() => scheduleSync('history', ['history'], 8000, 'history-removed'))
        .catch(() => {});
    });
  }
}

// Tabs events → debounced tabs push; also feed the history tracker fallback on
// platforms without chrome.history (Titanium / Android).
if (chrome.tabs) {
  const tabEvents = [
    'onCreated',
    'onRemoved',
    'onUpdated',
    'onMoved',
    'onAttached',
    'onDetached',
    'onReplaced',
  ];
  for (const eventName of tabEvents) {
    if (!chrome.tabs[eventName]?.addListener) continue;
    chrome.tabs[eventName].addListener((...args) => {
      if (eventName === 'onUpdated' && !engine.getCapabilities().nativeHistory) {
        const changeInfo = args[1] || {};
        const tab = args[2] || {};
        const url = changeInfo.url || tab.url || '';
        if (/^https?:\/\//i.test(url)) {
          const increment = Boolean(changeInfo.url);
          const title = tab.title || changeInfo.title || '';
          if (increment || changeInfo.title || changeInfo.status === 'complete') {
            engine
              .recordTrackedVisit({ url, title, increment })
              .then(() => scheduleSync('history', ['history'], 10000, 'tracked-history'))
              .catch(() => {});
          }
        }
      }
      scheduleSync('tabs', ['tabs'], 4000, 'tabs-event');
    });
  }
}

// Ensure settings exist when the worker wakes up for any reason.
store.getSettings().catch(() => {});
