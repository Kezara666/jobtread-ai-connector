import crypto from 'node:crypto';
import { clientStore, tokenStore } from './store.js';

const {
  JOBTREAD_AUTHORIZE_URL,
  JOBTREAD_TOKEN_URL,
  JOBTREAD_REGISTER_URL,
  REDIRECT_URI,
} = process.env;

// In-memory map of state -> { verifier, sessionId }, for the duration of one auth attempt.
const pendingAuth = new Map();

function base64url(buffer) {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makePkcePair() {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

// Registers a public OAuth client with JobTread the first time we run;
// reuses the stored client_id on every later request.
export async function ensureClient() {
  const existing = clientStore.read();
  if (existing?.client_id) return existing;

  const res = await fetch(JOBTREAD_REGISTER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'JobTread AI Connector (local dev)',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });

  if (!res.ok) {
    throw new Error(`Dynamic client registration failed: ${res.status} ${await res.text()}`);
  }

  const client = await res.json();
  clientStore.write(client);
  return client;
}

export async function buildAuthorizeUrl(sessionId) {
  const client = await ensureClient();
  const { verifier, challenge } = makePkcePair();
  const state = base64url(crypto.randomBytes(16));
  pendingAuth.set(state, { verifier, sessionId });

  const url = new URL(JOBTREAD_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', client.client_id);
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);

  return url.toString();
}

export async function handleCallback(code, state) {
  const pending = pendingAuth.get(state);
  if (!pending) {
    throw new Error('Unknown or expired state parameter — start the connect flow again.');
  }
  pendingAuth.delete(state);
  const { verifier, sessionId } = pending;

  const client = await ensureClient();

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
    code_verifier: verifier,
  });
  if (client.client_secret) body.set('client_secret', client.client_secret);

  const res = await fetch(JOBTREAD_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (!res.ok) {
    throw new Error(`Token exchange failed: ${res.status} ${await res.text()}`);
  }

  const tokens = await res.json();
  tokenStore.write(sessionId, {
    ...tokens,
    obtained_at: Date.now(),
  });
  return tokens;
}

async function refreshAccessToken(sessionId, refreshToken) {
  const client = await ensureClient();

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: client.client_id,
  });
  if (client.client_secret) body.set('client_secret', client.client_secret);

  const res = await fetch(JOBTREAD_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (!res.ok) {
    throw new Error(`Token refresh failed: ${res.status} ${await res.text()}`);
  }

  const tokens = await res.json();
  const merged = {
    ...tokens,
    refresh_token: tokens.refresh_token ?? refreshToken,
    obtained_at: Date.now(),
  };
  tokenStore.write(sessionId, merged);
  return merged;
}

export function isConnected(sessionId) {
  return !!tokenStore.read(sessionId)?.access_token;
}

// Returns a currently-valid access token for this session, refreshing it
// first if it's expired (or about to expire in the next 60s).
export async function getValidAccessToken(sessionId) {
  const tokens = tokenStore.read(sessionId);
  if (!tokens?.access_token) {
    throw new Error('Not connected to JobTread yet. Visit /connect first.');
  }

  const expiresInMs = (tokens.expires_in ?? 0) * 1000;
  const expiresAt = tokens.obtained_at + expiresInMs;
  const aboutToExpire = expiresInMs > 0 && Date.now() > expiresAt - 60_000;

  if (aboutToExpire && tokens.refresh_token) {
    const refreshed = await refreshAccessToken(sessionId, tokens.refresh_token);
    return refreshed.access_token;
  }

  return tokens.access_token;
}
