import { createHmac } from 'node:crypto';

/**
 * Generates time-limited coturn REST/use-auth-secret credentials.
 * Never exposes the shared secret to clients.
 */
export function createTurnCredentials({
  deviceId,
  turnSecret = '',
  stunUrls = [],
  turnUrls = [],
  ttlSeconds = 3600,
  nowSeconds = Math.floor(Date.now() / 1000)
}) {
  const iceServers = [];
  const cleanStun = stunUrls.map(u => u.trim()).filter(Boolean);
  const cleanTurn = turnUrls.map(u => u.trim()).filter(Boolean);

  if (cleanStun.length > 0) {
    iceServers.push({ urls: cleanStun });
  }

  const boundedTtl = Math.max(60, Math.min(86_400, Number(ttlSeconds) || 3600));
  const expiresAt = nowSeconds + boundedTtl;
  if (turnSecret && cleanTurn.length > 0) {
    const username = `${expiresAt}:${deviceId}`;
    const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
    iceServers.push({
      urls: cleanTurn,
      username,
      credential
    });
  }

  return {
    iceServers,
    ttlSeconds: boundedTtl,
    expiresAt
  };
}

export function parseUrlList(value) {
  if (typeof value !== 'string') return [];
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Resolves STUN and TURN server URLs from environment variables.
 * Uses explicit STUN_URLS / TURN_URLS if provided, or derives standard
 * coturn URLs from TURN_DOMAIN when configured.
 */
export function resolveIceConfigFromEnv(env = process.env) {
  const turnSecret = env.TURN_SHARED_SECRET ?? '';
  const domain = (env.TURN_DOMAIN ?? '').trim();
  let stunUrls = parseUrlList(env.STUN_URLS ?? '');
  let turnUrls = parseUrlList(env.TURN_URLS ?? '');

  if (domain && stunUrls.length === 0) {
    stunUrls = [`stun:${domain}:3478`];
  }
  if (domain && turnSecret && turnUrls.length === 0) {
    turnUrls = [
      `turn:${domain}:3478?transport=udp`,
      `turn:${domain}:3478?transport=tcp`,
      `turns:${domain}:5349?transport=tcp`
    ];
  }

  return {
    turnSecret,
    stunUrls,
    turnUrls,
    turnTtlSeconds: Number(env.TURN_TTL_SECONDS ?? 3600)
  };
}

export function filterIceServersForPolicy(iceServers, policy) {
  if (!Array.isArray(iceServers)) return [];
  if (policy !== 'direct') return iceServers;
  return iceServers
    .map(entry => {
      const urls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls])
        .filter(u => typeof u === 'string' && u.startsWith('stun:'));
      return urls.length ? { urls } : null;
    })
    .filter(Boolean);
}
