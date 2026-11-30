import { readFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { desktopSetup, makeHomeAssistant, openPanel, panelUrl } from './desktop.mjs';
import { Store, Problem, message } from './common.mjs';
import { Lights } from './light.mjs';
import { Auth } from './auth.mjs';
import { EventSub } from './eventsub.mjs';
import { makeServer } from './server.mjs';

try {
  const windows = process.argv.includes('--windows');
  const standalone = windows || process.env.MODE === 'standalone';
  if (windows && (!process.env.LOCALAPPDATA || !isAbsolute(process.env.LOCALAPPDATA))) {
    throw new Problem('Не найдена папка настроек текущего пользователя Windows.');
  }
  const store = new Store(windows ? join(process.env.LOCALAPPDATA, 'Stream Lights') : '/data');
  let ha = null;
  if (windows) {
    const saved = store.data.homeAssistant;
    if (saved) ha = makeHomeAssistant(saved.url, saved.token);
  } else {
    const token = standalone ? process.env.HA_TOKEN : process.env.SUPERVISOR_TOKEN;
    if (!token) throw new Problem('Отсутствует доступ Home Assistant: проверьте настройки запуска.');
    ha = makeHomeAssistant(standalone ? process.env.HA_URL : 'http://supervisor/core', token);
  }
  const distribution = JSON.parse(readFileSync(new URL('../distribution.json', import.meta.url),'utf8'));
  const auth = new Auth(store, distribution.twitchClientId);
  const lights = new Lights(ha, store);
  const events = new EventSub(auth, lights);
  auth.onChange = () => events.start();
  const desktop = windows ? desktopSetup(store, lights) : null;
  const server = makeServer({store,auth,events,lights,standalone,desktop});
  server.on('error', async error => {
    if (windows && error.code === 'EADDRINUSE') {
      try {
        const res = await fetch(panelUrl + 'api/state', {redirect:'error', signal:AbortSignal.timeout(1500)});
        if (res.ok && (await res.json()).desktop) { openPanel(); return; }
      } catch {}
      console.error('Порт 8187 занят другим приложением.');
    } else console.error('Не удалось запустить локальную панель.');
    process.exitCode = 1;
  });
  server.listen(windows ? 8187 : 8099, windows ? '127.0.0.1' : '0.0.0.0', () => {
    lights.resume(); events.start();
    console.log('Stream Lights запущен.');
    if (windows) openPanel();
  });
  function stop() {
    auth.cancel(); events.stop(); clearTimeout(lights.timer);
    server.close(); server.closeIdleConnections();
    setTimeout(() => process.exit(0),1500).unref();
  }
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
} catch (e) { console.error(message(e)); process.exitCode = 1; }
