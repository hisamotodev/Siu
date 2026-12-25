// MV3 service worker: message API for the UI, event listeners that trigger
// incremental syncs, periodic alarm, and badge updates.

import { resolveClientId } from '../shared/build-config.js';
import { verifyVaultKey } from '../shared/crypto.js';
import { parseExcludedDomains } from '../shared/url-filter.js';
import { queryLocalExtensions, storeUrlForExtension } from './extensions-sync.js';
import { GitHubClient, pollDeviceFlow, startDeviceFlow } from './github.js';
import * as store from './store.js';
import * as engine from './sync-engine.js';
import {
  addRecoveryInRepo,
  createVaultInRepo,
  fetchVaultMeta,
  joinVault,
  rotateVaultInRepo,
} from './vault.js';

const ALARM_NAME = 'siu-periodic';
const AUTOLOCK_ALARM = 'siu-autolock';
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
      repoName: settings.repoName,
      autoSync: settings.autoSync,
      syncIntervalMinutes: settings.syncIntervalMinutes,
      rememberKey: settings.rememberKey,
      autoLockMinutes: settings.autoLockMinutes || 0,
      excludedDomains: settings.excludedDomains || [],
      scopes: settings.scopes,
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
      lastErrorCode: status.lastErrorCode || '',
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
  await store.removeKey(chrome.storage.local, 'tabsState');
  await store.removeKey(chrome.storage.local, 'extensionsState');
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

function requireBuildClientId() {
  const id = resolveClientId();
  if (!id) {
    throw new HandlerError(
      'このビルドには GitHub OAuth App の Client ID が設定されていません。README の「開発者・セルフホスト向け」を参照して Client ID を設定してください。',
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

async function handleRepoConnect({ repoName, mode = 'connect' }) {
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
  if (mode === 'create') {
    if (repo) {
      throw new HandlerError(
        `同名のリポジトリ「${name}」が既に存在します。別の名前を指定するか、「既存リポジトリに接続」を使用してください。`,
        'REPO_EXISTS',
      );
    }
    repo = await client.createPrivateRepo(name);
    created = true;
  } else {
    if (!repo) {
      throw new HandlerError(
        `リポジトリ「${name}」が見つかりません。名前を確認するか、「新規リポジトリを作成」を使用してください。`,
        'REPO_NOT_FOUND',
      );
    }
    if (!repo.private) {
      throw new HandlerError(
        '公開リポジトリは同期先に使えません。プライベートリポジトリの名前を指定してください。',
        'REPO_NOT_PRIVATE',
      );
    }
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

async function handleRepoDisconnect() {
  await store.removeKey(chrome.storage.local, 'repoConfig');
  await store.removeKey(chrome.storage.local, 'vaultMeta');
  await store.removeKey(chrome.storage.local, 'fileCache');
  await store.removeKey(chrome.storage.local, 'devicesCache');
  await store.removeKey(chrome.storage.local, 'tabsState');
  await store.removeKey(chrome.storage.local, 'extensionsState');
  await store.clearVaultKey();
  await store.resetBookmarkSnapshot();
  await engine.markAllHistoryDirty();
  await chrome.alarms.clear(AUTOLOCK_ALARM).catch(() => {});
  await store.setSyncStatus({
    state: 'idle',
    lastSyncAt: 0,
    lastError: '',
    lastErrorAt: 0,
    lastDurationMs: 0,
    details: {},
  });
  await refreshBadge();
  return { ok: true };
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
  const { meta, keyBytes, recoveryCode } = await createVaultInRepo(
    client,
    repo,
    String(passphrase || ''),
    { deviceId: settings.deviceId },
  );
  await store.setVaultMeta(meta);
  await store.setVaultKey(keyBytes, { remember: Boolean(remember) });
  await store.saveSettings({ rememberKey: Boolean(remember) });
  await resetCachesForNewVault();
  return {
    ok: true,
    vault: { exists: true, unlocked: true, iterations: meta.iterations },
    recoveryCode,
  };
}

async function handleVaultUnlock({ passphrase, remember }) {
  const auth = await store.getAuth();
  if (!auth?.token) throw new HandlerError('GitHub にサインインしてください。', 'NO_AUTH');
  const repo = await store.getRepoConfig();
  if (!repo?.owner || !repo?.name) {
    throw new HandlerError('先に同期リポジトリを接続してください。', 'NO_REPO');
  }
  const client = new GitHubClient({ token: auth.token });
  const { meta, keyBytes, method } = await joinVault(client, repo, String(passphrase || ''));
  await store.setVaultMeta(meta);
  await store.setVaultKey(keyBytes, { remember: Boolean(remember) });
  await store.saveSettings({ rememberKey: Boolean(remember) });
  return { ok: true, method };
}

async function handleVaultCreateRecovery() {
  const auth = await store.getAuth();
  if (!auth?.token) throw new HandlerError('GitHub にサインインしてください。', 'NO_AUTH');
  const repo = await store.getRepoConfig();
  if (!repo?.owner || !repo?.name) throw new HandlerError('リポジトリが接続されていません。', 'NO_REPO');
  const keyBytes = await store.getVaultKeyBytes();
  if (!keyBytes) throw new HandlerError('保管庫がロックされています。先にロック解除してください。', 'LOCKED');
  const client = new GitHubClient({ token: auth.token });
  const { meta, recoveryCode } = await addRecoveryInRepo(client, repo, keyBytes);
  await store.setVaultMeta(meta);
  return { ok: true, recoveryCode };
}

async function handleChangePassphrase({ currentPassphrase, newPassphrase, remember }) {
  const auth = await store.getAuth();
  if (!auth?.token) throw new HandlerError('GitHub にサインインしてください。', 'NO_AUTH');
  const repo = await store.getRepoConfig();
  if (!repo?.owner || !repo?.name) throw new HandlerError('リポジトリが接続されていません。', 'NO_REPO');
  const settings = await store.getSettings();
  const client = new GitHubClient({ token: auth.token });
  const { meta, keyBytes, recoveryCode } = await rotateVaultInRepo(client, repo, {
    oldPassphrase: String(currentPassphrase || ''),
    newPassphrase: String(newPassphrase || ''),
    deviceId: settings.deviceId,
  });
  const rememberKey = remember === undefined ? settings.rememberKey : Boolean(remember);
  await store.setVaultMeta(meta);
  await store.setVaultKey(keyBytes, { remember: rememberKey });
  await store.saveSettings({ rememberKey });
  await store.removeKey(chrome.storage.local, 'fileCache');
  return { ok: true, recoveryCode, vault: { iterations: meta.iterations } };
}

async function handleVaultLock() {
  await store.clearVaultKey();
  await store.saveSettings({ rememberKey: false });
  return { ok: true };
}

async function handleDataExtensions() {
  let permissionGranted = false;
  try {
    permissionGranted = await chrome.permissions.contains({ permissions: ['management'] });
  } catch {
    permissionGranted = false;
  }
  const managementApi = chrome.management;
  const managementAvailable = Boolean(
    managementApi && typeof managementApi.getAll === 'function',
  );
  let local = null;
  if (permissionGranted && managementAvailable) {
    attachManagementListeners();
    local = await queryLocalExtensions(managementApi, chrome.runtime.id);
  }
  if (local) {
    local = local.map((ext) => ({ ...ext, storeUrl: storeUrlForExtension(ext) }));
  }
  let devices = [];
  let error = '';
  try {
    devices = await engine.getRemoteExtensions();
  } catch (err) {
    error = err?.message || String(err);
  }
  return { permissionGranted, managementAvailable, local, devices, error };
}

async function handleOptionsSave(patch = {}) {
  const previous = await store.getSettings();
  const allowed = {};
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
  if (patch.autoLockMinutes !== undefined) {
    const n = Number(patch.autoLockMinutes);
    allowed.autoLockMinutes = Number.isFinite(n) && n > 0 ? Math.min(1440, Math.round(n)) : 0;
  }
  if (patch.excludedDomains !== undefined) {
    allowed.excludedDomains = parseExcludedDomains(patch.excludedDomains);
  }
  if (patch.scopes && typeof patch.scopes === 'object') {
    allowed.scopes = {
      bookmarks: patch.scopes.bookmarks !== false,
      history: patch.scopes.history !== false,
      tabs: patch.scopes.tabs !== false,
      extensions: patch.scopes.extensions !== false,
    };
  }
  const next = await store.saveSettings(allowed);

  if ('rememberKey' in allowed) {
    const keyBytes = await store.getVaultKeyBytes();
    if (keyBytes) await store.setVaultKey(keyBytes, { remember: next.rememberKey });
    else if (!next.rememberKey) await store.removeKey(chrome.storage.local, 'vaultKeySaved');
  }
  const excludedChanged =
    JSON.stringify(previous.excludedDomains || []) !== JSON.stringify(next.excludedDomains || []);
  if (excludedChanged) {
    await engine.markAllHistoryDirty();
    scheduleSync('settings-excluded', ['history', 'tabs'], 300, 'settings-excluded');
  }
  const scopesChanged =
    JSON.stringify(previous.scopes || {}) !== JSON.stringify(next.scopes || {});
  if (scopesChanged) {
    scheduleSync('settings-scopes', engine.ALL_SCOPES, 300, 'settings-scopes');
  }
  if (previous.autoLockMinutes !== next.autoLockMinutes) {
    await scheduleAutoLock(next.autoLockMinutes);
  }
  await updateAlarm();
  return { ok: true };
}

async function scheduleAutoLock(minutes) {
  const m = Number(minutes) || 0;
  if (m <= 0) {
    await chrome.alarms.clear(AUTOLOCK_ALARM);
    return;
  }
  if (!(await store.isVaultUnlocked())) return;
  await store.touchActivity(Date.now());
  await chrome.alarms.create(AUTOLOCK_ALARM, { delayInMinutes: Math.max(1, m) });
}

async function handleAutoLockAlarm() {
  const settings = await store.getSettings();
  const minutes = Number(settings.autoLockMinutes) || 0;
  if (minutes <= 0) return;
  if (!(await store.isVaultUnlocked())) return;
  const last = await store.getLastActivityAt();
  if (!last) {
    await store.touchActivity(Date.now());
    await chrome.alarms.create(AUTOLOCK_ALARM, { delayInMinutes: Math.max(1, minutes) });
    return;
  }
  const elapsed = Date.now() - last;
  const timeout = minutes * 60000;
  if (elapsed >= timeout - 2000) {
    await store.clearVaultKey();
    await store.saveSettings({ rememberKey: false });
    await refreshBadge();
  } else {
    await chrome.alarms.create(AUTOLOCK_ALARM, {
      delayInMinutes: Math.max(1, (timeout - elapsed) / 60000),
    });
  }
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
      const clientId = requireBuildClientId();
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
      const isOauth = payload.tokenType === 'oauth';
      const user = await completeSignIn({
        token,
        tokenType: isOauth ? 'oauth' : 'pat',
        scope: payload.scope || (isOauth ? 'repo' : 'manual'),
      });
      return { user };
    }

    case 'auth:sign-out':
      await store.clearPendingDeviceFlow();
      await store.clearAuth();
      await refreshBadge();
      return { ok: true };

    case 'repo:connect':
      return handleRepoConnect({ repoName: payload.repoName, mode: payload.mode || 'connect' });

    case 'repo:disconnect':
      return handleRepoDisconnect();

    case 'vault:create':
      return handleVaultCreate(payload);

    case 'vault:unlock':
      return handleVaultUnlock(payload);

    case 'vault:lock':
      return handleVaultLock();

    case 'vault:create-recovery':
      return handleVaultCreateRecovery();

    case 'vault:change-passphrase':
      return handleChangePassphrase(payload);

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

    case 'data:extensions':
      return handleDataExtensions();

    case 'data:bookmarkBackups':
      return { backups: await engine.listBookmarkBackups() };

    case 'bookmarks:restoreBackup':
      return engine.restoreBookmarkBackup({ path: payload.path });

    case 'bookmarks:restoreDeleted':
      return engine.restoreDeletedBookmark({ guid: payload.guid });

    case 'bookmarks:import': {
      const res = await engine.importBookmarks({ parentGuid: payload.parentGuid, items: payload.items || [] });
      const sync = await triggerSync({ scopes: ['bookmarks'], reason: 'bookmarks-import' });
      return { ...res, sync };
    }

    case 'history:import': {
      const res = await engine.importHistoryEntries({ entries: payload.entries || [] });
      const sync = await triggerSync({ scopes: ['history'], reason: 'history-import' });
      return { ...res, sync };
    }

    case 'data:inbox':
      return engine.getInboxForUi();

    case 'inbox:send':
      return engine.sendTabToDevice({
        targetDeviceId: payload.targetDeviceId,
        url: payload.url,
        title: payload.title,
      });

    case 'inbox:remove':
      return { removed: await engine.removeInboxItem({ itemId: payload.itemId }) };

    case 'devices:remove':
      return engine.removeDevice({ deviceId: payload.deviceId });

    case 'cloud:reset':
      return engine.resetCloudData();

    case 'extensions:refresh':
      attachManagementListeners();
      return triggerSync({ scopes: ['extensions'], force: false, reason: 'extensions-permission' });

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

async function touchUserActivity() {
  try {
    const settings = await store.getSettings();
    const minutes = Number(settings.autoLockMinutes) || 0;
    if (minutes <= 0) return;
    await store.touchActivity(Date.now());
    await chrome.alarms.create(AUTOLOCK_ALARM, { delayInMinutes: Math.max(1, minutes) });
  } catch {
    // ignore
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id && sender.id !== chrome.runtime.id) return false;
  touchUserActivity().catch(() => {});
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
    const settings = await store.getSettings();
    if (settings.autoLockMinutes > 0 && (await store.isVaultUnlocked())) {
      await scheduleAutoLock(settings.autoLockMinutes);
    }
    await autoSync(engine.ALL_SCOPES, 'startup');
  })().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM_NAME) {
    autoSync(engine.ALL_SCOPES, 'alarm').catch(() => {});
  } else if (alarm?.name === AUTOLOCK_ALARM) {
    handleAutoLockAlarm().catch(() => {});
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
      trackTabEvent(eventName, args).catch(() => {});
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

  initTabTracking().catch(() => {});
}

// Track tab url/title in memory+session cache so onRemoved can record recently
// closed tabs without requiring the "sessions" permission.
let tabInfoCache = null;

async function ensureTabInfoCache() {
  if (!tabInfoCache) tabInfoCache = await store.getTabInfoCache();
  return tabInfoCache;
}

async function initTabTracking() {
  try {
    await ensureTabInfoCache();
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs || []) {
      if (!tab || tab.id === undefined) continue;
      tabInfoCache[tab.id] = { url: tab.url || '', title: tab.title || '' };
    }
    await store.setTabInfoCache(tabInfoCache);
  } catch {
    // ignore
  }
}

async function addRecentlyClosed(entry) {
  if (!entry || !/^https?:\/\//i.test(entry.url || '')) return;
  await scheduleSync('recently-closed', ['tabs'], 3000, 'recently-closed');
  const list = await store.getRecentlyClosedTabs();
  list.unshift(entry);
  const seen = new Set();
  const deduped = [];
  for (const item of list) {
    if (!item?.url || seen.has(item.url)) continue;
    seen.add(item.url);
    deduped.push(item);
    if (deduped.length >= 25) break;
  }
  await store.setRecentlyClosedTabs(deduped);
}

async function trackTabEvent(eventName, args) {
  const cache = await ensureTabInfoCache();
  let dirty = false;
  if (eventName === 'onCreated' || eventName === 'onUpdated') {
    const tab = eventName === 'onCreated' ? args[0] : args[2];
    const tabId = eventName === 'onCreated' ? tab?.id : args[0];
    if (tabId !== undefined) {
      const prev = cache[tabId] || {};
      const next = {
        url: tab?.url || prev.url || '',
        title: tab?.title || prev.title || '',
      };
      if (next.url !== prev.url || next.title !== prev.title) {
        cache[tabId] = next;
        dirty = true;
      }
    }
  } else if (eventName === 'onRemoved') {
    const tabId = args[0];
    const info = cache[tabId];
    delete cache[tabId];
    dirty = true;
    if (info?.url && /^https?:\/\//i.test(info.url)) {
      await addRecentlyClosed({ url: info.url, title: info.title || info.url, closedAt: Date.now() });
    }
  } else if (eventName === 'onReplaced') {
    const added = args[0];
    const removed = args[1];
    if (removed !== undefined && cache[removed]) {
      cache[added] = cache[removed];
      delete cache[removed];
      dirty = true;
    }
  }
  if (dirty) await store.setTabInfoCache(cache);
}

// Omnibox: "siu <query>" searches synced bookmarks + this device's history.
if (chrome.omnibox) {
  const escapeXml = (s) =>
    String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  chrome.omnibox.setDefaultSuggestion({ description: 'Siu: 同期ブックマーク / この端末の履歴を検索' });
  chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    engine
      .searchLocalIndex(text)
      .then((results) => {
        suggest(
          results.map((r) => ({
            content: r.url,
            description: `${escapeXml(r.title)} — <url>${escapeXml(r.url)}</url>`,
          })),
        );
      })
      .catch(() => suggest([]));
  });
  chrome.omnibox.onInputEntered.addListener((text) => {
    const value = String(text || '').trim();
    if (/^https?:\/\//i.test(value)) {
      chrome.tabs.create({ url: value });
    } else {
      chrome.tabs.create({
        url: chrome.runtime.getURL(`src/history/history.html?q=${encodeURIComponent(value)}`),
      });
    }
  });
}

// Installed-extension inventory events (available once the optional
// "management" permission has been granted).
let managementListenersAttached = false;

function attachManagementListeners() {
  if (managementListenersAttached) return;
  const api = chrome.management;
  if (!api || typeof api.getAll !== 'function') return;
  managementListenersAttached = true;
  for (const eventName of ['onInstalled', 'onUninstalled', 'onEnabled', 'onDisabled', 'onUpdated']) {
    if (api[eventName]?.addListener) {
      api[eventName].addListener(() => {
        scheduleSync('extensions', ['extensions'], 4000, 'extensions-event');
      });
    }
  }
}

attachManagementListeners();

if (chrome.permissions?.onAdded?.addListener) {
  chrome.permissions.onAdded.addListener((added) => {
    if (added?.permissions?.includes('management')) {
      attachManagementListeners();
      scheduleSync('extensions', ['extensions'], 500, 'extensions-permission');
    }
  });
}

// Ensure settings exist when the worker wakes up for any reason.
store.getSettings().catch(() => {});
