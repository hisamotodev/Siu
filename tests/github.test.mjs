import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GitHubClient,
  GitHubError,
  pollDeviceFlow,
  startDeviceFlow,
} from '../extension/src/background/github.js';
import { bytesToBase64 } from '../extension/src/shared/bytes.js';

function jsonResponse(status, body, headers = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

test('startDeviceFlow posts client id and scope, returns user code', async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return jsonResponse(200, {
      device_code: 'dev-code',
      user_code: 'ABCD-1234',
      verification_uri: 'https://github.com/login/device',
      verification_uri_complete: 'https://github.com/login/device?user_code=ABCD-1234',
      expires_in: 900,
      interval: 5,
    });
  };
  const result = await startDeviceFlow({ clientId: 'cv_test', fetchImpl });
  assert.equal(captured.url, 'https://github.com/login/device/code');
  assert.equal(captured.init.method, 'POST');
  const body = new URLSearchParams(captured.init.body);
  assert.equal(body.get('client_id'), 'cv_test');
  assert.equal(body.get('scope'), 'repo');
  assert.equal(result.userCode, 'ABCD-1234');
  assert.equal(result.deviceCode, 'dev-code');
  assert.equal(result.interval, 5);
});

test('startDeviceFlow rejects missing client id', async () => {
  await assert.rejects(() => startDeviceFlow({ clientId: '' }), (err) => err.code === 'MISSING_CLIENT_ID');
});

test('pollDeviceFlow handles pending / slow_down / success / denied / expired', async () => {
  const make = (body, status = 200) => async () => jsonResponse(status, body);

  assert.deepEqual(
    await pollDeviceFlow({ clientId: 'x', deviceCode: 'd', fetchImpl: make({ error: 'authorization_pending' }) }),
    { status: 'pending' },
  );
  assert.deepEqual(
    await pollDeviceFlow({ clientId: 'x', deviceCode: 'd', fetchImpl: make({ error: 'slow_down', interval: 12 }) }),
    { status: 'slow_down', interval: 12 },
  );
  assert.equal(
    (await pollDeviceFlow({ clientId: 'x', deviceCode: 'd', fetchImpl: make({ error: 'expired_token' }) })).status,
    'expired',
  );
  assert.equal(
    (await pollDeviceFlow({ clientId: 'x', deviceCode: 'd', fetchImpl: make({ error: 'access_denied' }) })).status,
    'denied',
  );
  const ok = await pollDeviceFlow({
    clientId: 'x',
    deviceCode: 'd',
    fetchImpl: make({ access_token: 'gho_abc', scope: 'repo' }),
  });
  assert.deepEqual(ok, { status: 'success', token: 'gho_abc', scope: 'repo' });
});

test('pollDeviceFlow surfaces device_flow_disabled', async () => {
  await assert.rejects(
    () =>
      pollDeviceFlow({
        clientId: 'x',
        deviceCode: 'd',
        fetchImpl: async () => jsonResponse(200, { error: 'device_flow_disabled' }),
      }),
    (err) => err instanceof GitHubError && err.code === 'DEVICE_FLOW_DISABLED',
  );
});

test('GitHubClient.getRepo returns null on 404 and maps 401 to AUTH', async () => {
  const notFound = new GitHubClient({
    token: 't',
    fetchImpl: async () => jsonResponse(404, { message: 'Not Found' }),
  });
  assert.equal(await notFound.getRepo('u', 'missing'), null);

  const unauthorized = new GitHubClient({
    token: 't',
    fetchImpl: async () => jsonResponse(401, { message: 'Bad credentials' }),
  });
  await assert.rejects(() => unauthorized.getUser(), (err) => err.code === 'AUTH');
});

test('createPrivateRepo requests a private repo with auto_init', async () => {
  let captured;
  const client = new GitHubClient({
    token: 't',
    fetchImpl: async (url, init) => {
      captured = { url, init };
      const body = JSON.parse(init.body);
      return jsonResponse(201, {
        name: body.name,
        private: body.private,
        default_branch: 'main',
        owner: { login: 'hisamotodev' },
        html_url: 'https://github.com/hisamotodev/siu-vault',
      });
    },
  });
  const repo = await client.createPrivateRepo('siu-vault');
  assert.equal(captured.url, 'https://api.github.com/user/repos');
  assert.equal(captured.init.method, 'POST');
  const body = JSON.parse(captured.init.body);
  assert.equal(body.name, 'siu-vault');
  assert.equal(body.private, true);
  assert.equal(body.auto_init, true);
  assert.equal(repo.private, true);
  assert.equal(repo.defaultBranch, 'main');
  assert.equal(repo.owner, 'hisamotodev');
});

test('getFile decodes base64, caches with ETag, and handles 304', async () => {
  const text = JSON.stringify({ hello: '世界' });
  const encoded = bytesToBase64(new TextEncoder().encode(text));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (init.headers['If-None-Match'] === '"etag-1"') {
      return new Response(null, { status: 304 });
    }
    return jsonResponse(
      200,
      { content: encoded + '\n', sha: 'sha-1', type: 'file' },
      { ETag: '"etag-1"' },
    );
  };
  const cache = new Map();
  const client = new GitHubClient({ token: 't', fetchImpl });
  const first = await client.getFile('u', 'r', 'data/bookmarks.enc', { ref: 'main', cache });
  assert.equal(first.content, text);
  assert.equal(first.sha, 'sha-1');
  assert.equal(first.etag, '"etag-1"');

  const second = await client.getFile('u', 'r', 'data/bookmarks.enc', { ref: 'main', cache });
  assert.equal(second.fromCache, true);
  assert.equal(second.content, text);
  assert.equal(second.sha, 'sha-1');
  assert.equal(calls[1].headers['If-None-Match'], '"etag-1"');
});

test('putFile sends base64 content and sha; 409 becomes CONFLICT', async () => {
  let captured;
  const okClient = new GitHubClient({
    token: 't',
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return jsonResponse(200, { content: { sha: 'new-sha' }, commit: { sha: 'commit-sha' } });
    },
  });
  const res = await okClient.putFile('u', 'r', 'data/tabs/dev.enc', {
    content: 'abc',
    message: 'sync tabs',
    sha: 'old-sha',
    branch: 'main',
  });
  assert.equal(res.sha, 'new-sha');
  assert.equal(res.commitSha, 'commit-sha');
  assert.equal(captured.url, 'https://api.github.com/repos/u/r/contents/data/tabs/dev.enc');
  assert.equal(captured.init.method, 'PUT');
  const body = JSON.parse(captured.init.body);
  assert.equal(body.sha, 'old-sha');
  assert.equal(body.branch, 'main');
  assert.equal(Buffer.from(body.content, 'base64').toString('utf8'), 'abc');

  const conflictClient = new GitHubClient({
    token: 't',
    fetchImpl: async () => jsonResponse(409, { message: 'sha does not match' }),
  });
  await assert.rejects(
    () => conflictClient.putFile('u', 'r', 'x', { content: 'a', message: 'm', sha: 'bad' }),
    (err) => err.code === 'CONFLICT',
  );
});

test('listDir returns entries and null for missing directory', async () => {
  const client = new GitHubClient({
    token: 't',
    fetchImpl: async (url) => {
      if (url.includes('/contents/data/tabs')) {
        return jsonResponse(200, [
          { name: 'dev-a.enc', path: 'data/tabs/dev-a.enc', sha: 's1', type: 'file', size: 10 },
        ]);
      }
      return jsonResponse(404, { message: 'Not Found' });
    },
  });
  const list = await client.listDir('u', 'r', 'data/tabs', 'main');
  assert.deepEqual(list.map((f) => f.name), ['dev-a.enc']);
  assert.equal(await client.listDir('u', 'r', 'missing', 'main'), null);
});

test('fetch is always invoked as a plain function (no Illegal invocation in browsers)', async () => {
  // Native fetch throws TypeError("Illegal invocation") when called with a
  // foreign `this` (e.g. `this.fetchImpl(...)` where this is the client).
  function strictFetch(url, init) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch': Illegal invocation");
    }
    if (String(url).startsWith('https://api.github.com/user')) {
      return Promise.resolve(jsonResponse(200, { login: 'tester', name: 'Tester', avatar_url: '' }));
    }
    if (String(url).includes('/login/device/code')) {
      return Promise.resolve(
        jsonResponse(200, {
          device_code: 'dev',
          user_code: 'CODE-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      );
    }
    return Promise.resolve(jsonResponse(200, { error: 'authorization_pending' }));
  }

  const client = new GitHubClient({ token: 't', fetchImpl: strictFetch });
  const user = await client.getUser();
  assert.equal(user.login, 'tester');
  assert.equal(await client.getRepo('u', 'r').then((r) => r === null || r.name === 'r'), true);

  const flow = await startDeviceFlow({ clientId: 'cv_test', fetchImpl: strictFetch });
  assert.equal(flow.userCode, 'CODE-1234');
  const polled = await pollDeviceFlow({ clientId: 'cv_test', deviceCode: 'dev', fetchImpl: strictFetch });
  assert.equal(polled.status, 'pending');
});

test('rate limit responses map to RATE_LIMIT', async () => {
  const client = new GitHubClient({
    token: 't',
    fetchImpl: async () =>
      jsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' }),
  });
  await assert.rejects(() => client.getUser(), (err) => err.code === 'RATE_LIMIT');
});

test('getFile falls back to raw media type for large files returned with encoding none', async () => {
  const rawText = JSON.stringify({ format: 'siu-enc-v1', alg: 'AES-256-GCM', iv: 'AA==', data: 'BB==' });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, accept: init.headers.Accept });
    if (init.headers.Accept === 'application/vnd.github.raw+json') {
      return new Response(rawText, { status: 200, headers: { ETag: '"raw-etag"' } });
    }
    return jsonResponse(
      200,
      { content: '', encoding: 'none', size: 5_000_000, sha: 'big-sha', type: 'file' },
      { ETag: '"meta-etag"' },
    );
  };
  const cache = new Map();
  const client = new GitHubClient({ token: 't', fetchImpl });
  const file = await client.getFile('u', 'r', 'data/history/shard-0.enc', { ref: 'main', cache });
  assert.equal(file.content, rawText);
  assert.equal(file.sha, 'big-sha');
  assert.equal(file.etag, '"raw-etag"');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].accept, 'application/vnd.github.raw+json');
});

test('getFile falls back to raw when the Contents API rejects a too-large blob', async () => {
  const rawText = '{"format":"siu-enc-v1"}';
  const fetchImpl = async (url, init) => {
    if (init.headers.Accept === 'application/vnd.github.raw+json') {
      return new Response(rawText, { status: 200, headers: { ETag: '"e2"' } });
    }
    if (url.includes('/contents/data/history/shard-0.enc')) {
      return jsonResponse(403, { message: 'This API returns blobs up to 1 MB in size.' });
    }
    return jsonResponse(200, [
      { name: 'shard-0.enc', path: 'data/history/shard-0.enc', sha: 'sha-from-dir', type: 'file', size: 10 },
    ]);
  };
  const client = new GitHubClient({ token: 't', fetchImpl });
  const file = await client.getFile('u', 'r', 'data/history/shard-0.enc', { ref: 'main' });
  assert.equal(file.content, rawText);
  assert.equal(file.sha, 'sha-from-dir');
});

test('GitHubClient refuses absolute URLs outside the API base', async () => {
  const client = new GitHubClient({
    token: 't',
    fetchImpl: async () => {
      throw new Error('must not fetch');
    },
  });
  await assert.rejects(
    () => client.requestJson('GET', 'https://evil.example/steal'),
    (err) => err.code === 'BAD_URL',
  );
});
