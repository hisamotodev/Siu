// Encrypted device registry (`data/devices.enc`) used to display friendly
// device names in history / tabs views.

import { decryptJson, encryptJson } from '../shared/crypto.js';

export const DEVICES_PATH = 'data/devices.enc';
export const DEVICES_VERSION = 1;

export function normalizeDevices(raw) {
  const devices = {};
  const source = raw?.devices && typeof raw.devices === 'object' ? raw.devices : {};
  for (const [id, device] of Object.entries(source)) {
    if (!id || !device) continue;
    devices[id] = {
      id,
      name: String(device.name || '').slice(0, 120),
      platform: String(device.platform || '').slice(0, 60),
      updatedAt: Number(device.updatedAt) || 0,
    };
  }
  return { version: DEVICES_VERSION, devices };
}

export function mergeDevices(remote, own) {
  const merged = normalizeDevices(remote);
  if (own?.id) {
    const existing = merged.devices[own.id];
    const next = {
      id: own.id,
      name: String(own.name || existing?.name || '').slice(0, 120),
      platform: String(own.platform || existing?.platform || '').slice(0, 60),
      updatedAt: Number(own.updatedAt) || Date.now(),
    };
    if (!existing || existing.name !== next.name || existing.platform !== next.platform) {
      merged.devices[own.id] = next;
    }
  }
  const devices = {};
  for (const id of Object.keys(merged.devices).sort()) devices[id] = merged.devices[id];
  return { version: DEVICES_VERSION, devices };
}

/**
 * Update this device's registry entry. Writes only when the name/platform
 * changed or the file does not exist yet.
 */
export async function updateDeviceRegistry({ client, repo, key, cache, device, now = Date.now() }) {
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fetched = await client.getFile(repo.owner, repo.name, DEVICES_PATH, {
        ref: repo.branch,
        cache,
      });
      const remote = fetched ? await decryptJson(key, JSON.parse(fetched.content), DEVICES_PATH) : null;
      const before = normalizeDevices(remote);
      const merged = mergeDevices(remote, { ...device, updatedAt: now });
      const changed = JSON.stringify(before) !== JSON.stringify(merged);
      if (!changed && fetched) return { devices: merged.devices, changed: false };
      const envelope = await encryptJson(key, merged, DEVICES_PATH);
      await client.putFile(repo.owner, repo.name, DEVICES_PATH, {
        content: JSON.stringify(envelope),
        message: 'Update device registry',
        sha: fetched?.sha,
        branch: repo.branch,
      });
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${DEVICES_PATH}`);
      return { devices: merged.devices, changed: true };
    } catch (err) {
      lastError = err;
      if (err?.code !== 'CONFLICT') throw err;
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${DEVICES_PATH}`);
    }
  }
  throw lastError;
}
