import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const TOKENS_DIR = path.join(ROOT, '.jobtread-tokens');

function readJson(file) {
  const p = path.join(ROOT, file);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

function writeJson(file, data) {
  const p = path.join(ROOT, file);
  writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
}

export const clientStore = {
  read: () => readJson('.jobtread-client.json'),
  write: (data) => writeJson('.jobtread-client.json', data),
};

// One token file per browser session (see server.js's session cookie), so
// multiple people can each connect their own JobTread account concurrently.
export const tokenStore = {
  read: (sessionId) => {
    const p = path.join(TOKENS_DIR, `${sessionId}.json`);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8'));
  },
  write: (sessionId, data) => {
    if (!existsSync(TOKENS_DIR)) mkdirSync(TOKENS_DIR, { recursive: true });
    writeFileSync(path.join(TOKENS_DIR, `${sessionId}.json`), JSON.stringify(data, null, 2), 'utf8');
  },
};
