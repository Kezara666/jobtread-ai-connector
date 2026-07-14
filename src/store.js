import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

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

export const tokenStore = {
  read: () => readJson('.jobtread-tokens.json'),
  write: (data) => writeJson('.jobtread-tokens.json', data),
};
