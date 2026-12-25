// Minimal GitHub API client + OAuth 2.0 Device Flow helpers.
//
// SSO: the extension uses GitHub's OAuth Device Flow, so the user signs in with
// their GitHub account in the browser by clicking a single button. No client
// secret is ever required or shipped; the public OAuth App client id is baked
// into the build (extension/src/shared/build-config.js). Tokens are stored
// locally in the extension.

import { base64ToBytes, bytesToBase64, utf8Decode, utf8Encode } from '../shared/bytes.js';

export const API_BASE = 'https://api.github.com';
export const GITHUB_BASE = 'https://github.com';
export const OAUTH_SCOPE = 'repo';
export const DEFAULT_REPO_NAME = 'siu-vault';
export const REPO_DESCRIPTION =
  'Encrypted sync vault for the Siu browser extension. Do not edit manually.';

export class GitHubError extends Error {
  constructor(message, { status = 0, code = 'UNKNOWN', retryAfter = 0 } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

async function readJson(response) {
  try {
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function networkError(cause) {
  const detail = cause?.message || (typeof cause === 'string' ? cause : '');
  return new GitHubError(
    `GitHub に接続できませんでした（ネットワークまたは権限の問題）${detail ? `: ${detail}` : ''}`,
    { code: 'NETWORK' },
  );
}

export function normalizeClientId(clientId) {
  const value = String(clientId || '').trim();
  if (!value) {
    throw new GitHubError('GitHub OAuth App の Client ID を設定してください。', {
      code: 'MISSING_CLIENT_ID',
    });
  }
  return value;
}

/**
 * Step 1 of Device Flow: request a user code and verification URL.
 * @returns {Promise<{deviceCode:string,userCode:string,verificationUri:string,verificationUriComplete:string,expiresIn:number,interval:number}>}
 */
export async function startDeviceFlow({ clientId, scope = OAUTH_SCOPE, fetchImpl = fetch }) {
  const id = normalizeClientId(clientId);
  let response;
  try {
    response = await fetchImpl(`${GITHUB_BASE}/login/device/code`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: id, scope }).toString(),
    });
  } catch (err) {
    throw networkError(err);
  }
  const data = await readJson(response);
  if (!response.ok || data.error) {
    const detail = data.error_description || data.error || `HTTP ${response.status}`;
    throw new GitHubError(
      `GitHub のデバイス認証を開始できませんでした: ${detail}（OAuth App の設定で Device Flow が有効か確認してください）`,
      { status: response.status, code: data.error || 'DEVICE_FLOW_START_FAILED' },
    );
  }
  if (!data.device_code || !data.user_code) {
    throw new GitHubError('GitHub からデバイスコードが返されませんでした。', {
      code: 'BAD_DEVICE_FLOW_RESPONSE',
    });
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri || 'https://github.com/login/device',
    verificationUriComplete: data.verification_uri_complete || '',
    expiresIn: Number(data.expires_in) || 900,
    interval: Number(data.interval) || 5,
  };
}

/**
 * Step 2 of Device Flow: poll for the access token. The caller is responsible
 * for respecting the returned interval and stopping on terminal states.
 * @returns {Promise<{status:'pending'|'slow_down'|'expired'|'denied'|'success',token?:string,scope?:string,interval?:number}>}
 */
export async function pollDeviceFlow({ clientId, deviceCode, fetchImpl = fetch }) {
  const id = normalizeClientId(clientId);
  let response;
  try {
    response = await fetchImpl(`${GITHUB_BASE}/login/oauth/access_token`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: id,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }).toString(),
    });
  } catch (err) {
    throw networkError(err);
  }
  const data = await readJson(response);
  if (data.access_token) {
    return { status: 'success', token: data.access_token, scope: data.scope || '' };
  }
  switch (data.error) {
    case 'authorization_pending':
      return { status: 'pending' };
    case 'slow_down':
      return { status: 'slow_down', interval: Number(data.interval) || 10 };
    case 'expired_token':
      return { status: 'expired' };
    case 'access_denied':
      return { status: 'denied' };
    case 'device_flow_disabled':
      throw new GitHubError(
        'OAuth App で Device Flow が無効になっています。GitHub の OAuth App 設定で「Enable Device Flow」を有効にしてください。',
        { status: response.status, code: 'DEVICE_FLOW_DISABLED' },
      );
    default: {
      const detail = data.error_description || data.error || `HTTP ${response.status}`;
      throw new GitHubError(`GitHub 認証エラー: ${detail}`, {
        status: response.status,
        code: data.error || 'DEVICE_FLOW_ERROR',
      });
    }
  }
}

function encodePath(path) {
  return String(path)
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join('/');
}

function repoPath(owner, repo, suffix = '') {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
}

function contentPath(owner, repo, path) {
  return repoPath(owner, repo, `/contents/${encodePath(path)}`);
}

export class GitHubClient {
  constructor({ token, fetchImpl = fetch, apiBase = API_BASE }) {
    if (!token) throw new GitHubError('GitHub にサインインしてください。', { code: 'NO_TOKEN' });
    this.token = token;
    // Call fetch as a plain function: invoking native `fetch` as a method of
    // this object throws "Illegal invocation" in real browser service workers.
    this.fetchImpl = (url, init) => fetchImpl(url, init);
    this.apiBase = apiBase;
  }

  async _fetch(method, path, { body, headers = {}, allow404 = false } = {}) {
    const url = path.startsWith('http') ? path : `${this.apiBase}${path}`;
    if (path.startsWith('http') && !url.startsWith(this.apiBase + '/')) {
      throw new GitHubError('許可されていない API URL です。', { code: 'BAD_URL' });
    }
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'siu',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw networkError(err);
    }
    if (allow404 && response.status === 404) return { notFound: true, response };
    if (response.status === 304) return { notModified: true, response };
    if (!response.ok) throw await toGitHubError(response);
    return { response };
  }

  async requestJson(method, path, options = {}) {
    const { response } = await this._fetch(method, path, options);
    const data = await readJson(response);
    return data;
  }

  async getUser() {
    const data = await this.requestJson('GET', '/user');
    return { login: data.login, name: data.name || '', avatarUrl: data.avatar_url || '' };
  }

  async getRepo(owner, repo) {
    const result = await this._fetch('GET', repoPath(owner, repo), { allow404: true });
    if (result.notFound) return null;
    const data = await readJson(result.response);
    return {
      owner: data.owner?.login || owner,
      name: data.name || repo,
      private: Boolean(data.private),
      defaultBranch: data.default_branch || 'main',
      htmlUrl: data.html_url || '',
      permissions: data.permissions || {},
    };
  }

  async createPrivateRepo(repo, { description = REPO_DESCRIPTION } = {}) {
    const data = await this.requestJson('POST', '/user/repos', {
      body: { name: repo, private: true, auto_init: true, description },
    });
    return {
      owner: data.owner?.login || '',
      name: data.name || repo,
      private: Boolean(data.private),
      defaultBranch: data.default_branch || 'main',
      htmlUrl: data.html_url || '',
    };
  }

  /** List a directory. Returns null when the path does not exist. */
  async listDir(owner, repo, path, ref) {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const result = await this._fetch('GET', `${contentPath(owner, repo, path)}${query}`, {
      allow404: true,
    });
    if (result.notFound) return null;
    const data = await readJson(result.response);
    if (!Array.isArray(data)) return null;
    return data.map((item) => ({
      name: item.name,
      path: item.path,
      sha: item.sha,
      type: item.type,
      size: item.size || 0,
    }));
  }

  /**
   * Fetch a text file with ETag-based conditional requests.
   * `cache` is an optional Map-like with async or sync get/set/delete.
   * @returns {Promise<{content:string, sha:string, etag:string, fromCache?:boolean}|null>}
   */
  async getFile(owner, repo, path, { ref, cache } = {}) {
    const cacheKey = fileCacheKey(owner, repo, ref, path);
    const cached = cache ? await cache.get(cacheKey) : null;
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const headers = cached?.etag ? { 'If-None-Match': cached.etag } : {};
    const url = `${contentPath(owner, repo, path)}${query}`;
    let result;
    try {
      result = await this._fetch('GET', url, { headers, allow404: true });
    } catch (err) {
      // Files larger than 1 MB cannot be fetched as base64 JSON via the
      // Contents API; fall back to the raw media type.
      if (err?.code === 'FORBIDDEN' && /too large|1 MB|blobs up to/i.test(err.message)) {
        return this._getFileRaw(owner, repo, path, ref, cacheKey, cache, cached);
      }
      throw err;
    }
    if (result.notFound) {
      if (cache) await cache.delete(cacheKey);
      return null;
    }
    if (result.notModified) {
      if (!cached) return null;
      return {
        content: cached.content,
        sha: cached.sha,
        etag: cached.etag,
        fromCache: true,
      };
    }
    const data = await readJson(result.response);
    if (Array.isArray(data) || typeof data !== 'object' || data === null) {
      throw new GitHubError(`${path} はファイルではありません。`, { code: 'NOT_A_FILE' });
    }
    const etag = result.response.headers.get('etag') || '';
    // Large files are returned with encoding="none" and an empty content field.
    if (data.encoding === 'none' || (typeof data.content !== 'string')) {
      return this._getFileRaw(owner, repo, path, ref, cacheKey, cache, cached, data.sha, etag);
    }
    if ((data.size || 0) > 0 && data.content === '') {
      return this._getFileRaw(owner, repo, path, ref, cacheKey, cache, cached, data.sha, etag);
    }
    const content = utf8Decode(base64ToBytes(data.content.replace(/\n/g, '')));
    const sha = data.sha;
    if (cache) await cache.set(cacheKey, { content, sha, etag });
    return { content, sha, etag };
  }

  async _getFileRaw(owner, repo, path, ref, cacheKey, cache, cached, knownSha, knownEtag) {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const url = `${contentPath(owner, repo, path)}${query}`;
    let result;
    try {
      result = await this._fetch('GET', url, {
        headers: { Accept: 'application/vnd.github.raw+json' },
        allow404: true,
      });
    } catch (err) {
      throw err;
    }
    if (result.notFound) {
      if (cache) await cache.delete(cacheKey);
      return null;
    }
    const content = await result.response.text();
    const etag = result.response.headers.get('etag') || knownEtag || '';
    let sha = knownSha || '';
    if (!sha) {
      // Resolve the blob sha from the parent directory listing.
      const slash = path.lastIndexOf('/');
      const dir = slash >= 0 ? path.slice(0, slash) : '';
      const fileName = slash >= 0 ? path.slice(slash + 1) : path;
      const entries = await this.listDir(owner, repo, dir, ref);
      const found = (entries || []).find((entry) => entry.name === fileName);
      sha = found?.sha || '';
    }
    if (cache) await cache.set(cacheKey, { content, sha, etag });
    return { content, sha, etag };
  }

  async putFile(owner, repo, path, { content, message, sha, branch }) {
    const body = {
      message,
      content: bytesToBase64(utf8Encode(content)),
      ...(sha ? { sha } : {}),
      ...(branch ? { branch } : {}),
    };
    const data = await this.requestJson('PUT', contentPath(owner, repo, path), { body });
    return {
      sha: data.content?.sha || '',
      commitSha: data.commit?.sha || '',
    };
  }

  async deleteFile(owner, repo, path, { message, sha, branch }) {
    await this.requestJson('DELETE', contentPath(owner, repo, path), {
      body: { message, sha, ...(branch ? { branch } : {}) },
    });
  }
}

export function fileCacheKey(owner, repo, ref, path) {
  return `${owner}/${repo}@${ref || ''}/${path}`;
}

async function toGitHubError(response) {
  const data = await readJson(response);
  const status = response.status;
  const message = data.message || `HTTP ${status}`;
  const remaining = response.headers.get('x-ratelimit-remaining');
  const retryAfter = Number(response.headers.get('retry-after')) || 0;

  if (status === 401) {
    return new GitHubError('GitHub の認証が無効になりました。サインインし直してください。', {
      status,
      code: 'AUTH',
    });
  }
  if (status === 403 || status === 429) {
    if (remaining === '0' || /rate limit/i.test(message)) {
      return new GitHubError(
        'GitHub API のレート制限に達しました。しばらく待ってから再試行してください。',
        { status, code: 'RATE_LIMIT', retryAfter },
      );
    }
    return new GitHubError(`GitHub API へのアクセスが拒否されました: ${message}`, {
      status,
      code: 'FORBIDDEN',
    });
  }
  if (status === 404) {
    return new GitHubError('GitHub のリポジトリまたはファイルが見つかりません。', {
      status,
      code: 'NOT_FOUND',
    });
  }
  if (status === 409 || (status === 422 && /sha|does not match|already exists/i.test(message))) {
    return new GitHubError('GitHub 上で同時更新が発生しました。再試行します。', {
      status,
      code: 'CONFLICT',
    });
  }
  if (status === 422) {
    return new GitHubError(`GitHub の検証エラー: ${message}`, { status, code: 'UNPROCESSABLE' });
  }
  return new GitHubError(`GitHub API エラー (${status}): ${message}`, { status, code: 'API_ERROR' });
}
