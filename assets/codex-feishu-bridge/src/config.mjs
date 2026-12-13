import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_PATH } from './paths.mjs';

export function loadConfig(file = CONFIG_PATH) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export function saveConfig(config, file = CONFIG_PATH) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function configMtime(file = CONFIG_PATH) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}
