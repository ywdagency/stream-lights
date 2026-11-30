import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Problem } from './common.mjs';
import { HomeAssistant } from './light.mjs';

export const panelUrl = 'http://127.0.0.1:8187/';

export function makeHomeAssistant(rawUrl, token) {
  let address;
  try { address = new URL(rawUrl); } catch { throw new Problem('Введите полный адрес Home Assistant с http:// или https://.'); }
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password || address.search || address.hash) {
    throw new Problem('Проверьте адрес Home Assistant.');
  }
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token.trim())) {
    throw new Problem('Введите токен доступа Home Assistant.');
  }
  return new HomeAssistant(address.href.replace(/\/+$/, '') + '/api', token.trim());
}

export function desktopSetup(store, lights) {
  return {
    view() { return {url: store.data.homeAssistant?.url || ''}; },
    async save(url, token) {
      const next = makeHomeAssistant(url, token);
      const base = next.url.slice(0, -4);
      await lights.run(async () => {
        await next.list();
        const changesHost = base !== store.data.homeAssistant?.url;
        if (changesHost && store.data.pulse) await lights.restore();
        store.set({homeAssistant: {url: base, token: next.token}, ...(changesHost ? {entity: ''} : {})});
        lights.ha = next;
        lights.error = '';
      });
    }
  };
}

export function openPanel() {
  console.log('Панель Stream Lights: ' + panelUrl);
  if (process.platform !== 'win32') return;
  const opener = spawn(join(process.env.SystemRoot, 'System32', 'rundll32.exe'),
    ['url.dll,FileProtocolHandler', panelUrl], {stdio:'ignore', windowsHide:true, detached:true});
  opener.on('error', () => console.log('Откройте адрес панели в браузере.'));
  opener.unref();
}
