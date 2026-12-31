import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function createLocalCredentialFile(databasePath: string, filename: string) {
  const directory = databasePath === ':memory:' ? null : join(dirname(databasePath), 'secrets');
  const path = directory && join(directory, filename);
  let memoryKey: string | null = null;

  return {
    read() {
      if (!path) return memoryKey;
      try {
        return readFileSync(path, 'utf8').trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    write(key: string, { ifAbsent = false } = {}) {
      if (!directory || !path) {
        if (!ifAbsent || memoryKey === null) memoryKey = key;
        return;
      }
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stage = mkdtempSync(join(directory, '.credential-'));
      try {
        const temporary = join(stage, 'key');
        writeFileSync(temporary, key, { mode: 0o600, flag: 'wx' });
        if (!ifAbsent) renameSync(temporary, path);
        else {
          try { linkSync(temporary, path); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        }
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    },
  };
}
