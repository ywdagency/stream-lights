import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class Problem extends Error {}
export const message = error => error instanceof Problem ? error.message : 'Сбой операции. Проверьте соединение и повторите.';
export class Store {
  constructor(directory) {
    mkdirSync(directory, {recursive: true, mode: 0o700});
    this.file = join(directory, 'stream-lights.json');
    this.data = {entity: '', auth: null, pulse: null, recent: [], lastChat: 0};
    try { Object.assign(this.data, JSON.parse(readFileSync(this.file, 'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT') throw new Problem('Не удалось прочитать сохранённые настройки. Проверьте том /data.'); }
  }
  set(patch) {
    const next = {...this.data, ...patch};
    writeFileSync(this.file + '.tmp', JSON.stringify(next), {mode: 0o600, flush: true});
    renameSync(this.file + '.tmp', this.file);
    this.data = next;
  }
}
export function serial() {
  let previous = Promise.resolve();
  return job => {
    const task = previous.then(job);
    previous = task.catch(() => {});
    return task;
  };
}
export async function request(url, options = {}) {
  return fetch(url, {redirect: 'error', ...options, signal: AbortSignal.timeout(8000)});
}
