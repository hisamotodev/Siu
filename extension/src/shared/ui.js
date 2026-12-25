// Shared helpers for extension pages (popup, options, history, bookmarks).
import { decorateBrand, icon } from './icons.js';

export async function send(type, payload = {}) {
  let response;
  try {
    response = await chrome.runtime.sendMessage({ type, payload });
  } catch (err) {
    const error = new Error(
      err?.message?.includes('Receiving end does not exist')
        ? 'バックグラウンドが起動していません。少し待って再試行してください。'
        : err?.message || 'バックグラウンドとの通信に失敗しました。',
    );
    error.code = 'MESSAGE_FAILED';
    throw error;
  }
  if (!response) throw new Error('バックグラウンドから応答がありません。');
  if (!response.ok) {
    const error = new Error(response.error || 'エラーが発生しました。');
    error.code = response.code || '';
    throw error;
  }
  return response.data;
}

/** Tiny DOM builder. Children may be strings, nodes, or arrays. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'onclick' || key === 'onchange' || key === 'oninput' || key === 'onsubmit') {
      el.addEventListener(key.slice(2), value);
    } else if (key === 'dataset') {
      Object.assign(el.dataset, value);
    } else if (key === 'disabled' || key === 'checked' || key === 'open' || key === 'selected') {
      el[key] = Boolean(value);
    } else if (key === 'value') {
      el.value = value;
    } else {
      el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  const append = (child) => {
    if (child === undefined || child === null || child === false) return;
    if (Array.isArray(child)) child.forEach(append);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  };
  children.forEach(append);
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function formatDateTime(ts) {
  if (!ts) return '—';
  try {
    return new Intl.DateTimeFormat('ja-JP', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}

export function formatRelative(ts) {
  if (!ts) return '—';
  const diff = Date.now() - ts;
  if (diff < 0) return formatDateTime(ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return 'たった今';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 時間前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 日前`;
  return formatDateTime(ts);
}

export function formatDuration(ms) {
  if (!ms || ms < 0) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} 秒`;
}

export function hostnameOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url || '';
  }
}

export function faviconLetter(url, title) {
  const source = (title || hostnameOf(url) || '?').trim();
  return source ? source[0].toUpperCase() : '?';
}

export async function openTab(url) {
  if (!/^https?:\/\//i.test(url)) return;
  await chrome.tabs.create({ url });
}

export async function openExtensionPage(path) {
  const url = chrome.runtime.getURL(path);
  await chrome.tabs.create({ url });
}

export function showToast(message, duration = 2200) {
  const el = h('div', { class: 'toast', text: message });
  document.body.appendChild(el);
  setTimeout(() => el.remove(), duration);
}

export function statePill(state, lastError) {
  if (state === 'syncing') return h('span', { class: 'pill warn', text: '同期中…' });
  if (state === 'error') return h('span', { class: 'pill error', text: 'エラー' });
  if (state === 'ok') return h('span', { class: 'pill ok', text: '同期済み' });
  void lastError;
  return h('span', { class: 'pill', text: '未同期' });
}

export function setDisabled(button, disabled) {
  if (button) button.disabled = Boolean(disabled);
}

export const PAGE_LINKS = [
  { id: 'history', label: '履歴', icon: 'history', path: 'src/history/history.html' },
  { id: 'bookmarks', label: 'ブックマーク', icon: 'bookmark', path: 'src/bookmarks/bookmarks.html' },
  { id: 'extensions', label: '拡張機能', icon: 'extensions', path: 'src/extensions/extensions.html' },
  { id: 'options', label: '設定', icon: 'settings', path: 'src/options/options.html' },
];

/** Insert a consistent, mobile-friendly page navigation bar below the header. */
export function initPageNav(active) {
  const header = document.querySelector('.page-header');
  if (!header || document.querySelector('.page-nav')) return;
  const nav = h('nav', { class: 'page-nav', 'aria-label': 'ページ切り替え' });
  for (const page of PAGE_LINKS) {
    if (page.id === active) {
      nav.appendChild(
        h('span', { class: 'page-nav-item active', 'aria-current': 'page' }, icon(page.icon, { size: 14 }), page.label),
      );
    } else {
      nav.appendChild(
        h('button', {
          class: 'page-nav-item',
          type: 'button',
          onclick: () => openExtensionPage(page.path),
        }, icon(page.icon, { size: 14 }), page.label),
      );
    }
  }
  header.insertAdjacentElement('afterend', nav);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorateBrand);
  else decorateBrand();
}

/** Subscribe to chrome.storage changes (local + session) with debounce. */
export function watchStorageChanges(watchKeys, callback, { delay = 250 } = {}) {
  let timer = null;
  const keys = Array.isArray(watchKeys) && watchKeys.length > 0 ? new Set(watchKeys) : null;
  const listener = (changes, areaName) => {
    if (areaName !== 'local' && areaName !== 'session') return;
    if (keys && !Object.keys(changes).some((k) => keys.has(k))) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      callback(changes, areaName);
    }, delay);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => {
    clearTimeout(timer);
    chrome.storage.onChanged.removeListener(listener);
  };
}

/** Debounced refresh when the page/tab becomes visible again. */
export function watchVisibility(callback, { delay = 200 } = {}) {
  let timer = null;
  const onVisibility = () => {
    if (document.visibilityState !== 'visible') return;
    clearTimeout(timer);
    timer = setTimeout(() => callback(), delay);
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onVisibility);
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onVisibility);
  };
}
