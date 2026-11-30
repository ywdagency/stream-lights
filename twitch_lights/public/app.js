'use strict';
const el = id => document.getElementById(id);
let state, busy = false, lightList = [];
async function api(path, body) {
  const options = body === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json','X-Stream-Lights':'1'},body:JSON.stringify(body)};
  const res = await fetch('api/' + path, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Запрос не выполнен.');
  return data;
}
function render() {
  if (!state) return;
  const a = state.auth;
  el('desktop').hidden = !state.desktop;
  el('ha-save').disabled = busy;
  if (state.desktop) {
    el('ha-current').textContent = state.desktop.url ? 'Подключён: ' + state.desktop.url : 'Подключите сервер, который управляет вашей лампой.';
    if (!state.desktop.url) el('ha-settings').open = true;
  }
  el('channel').textContent = a.connected ? 'Канал: ' + (a.login || 'проверяем вход…') : 'Канал пока не подключён.';
  el('auth-error').textContent = a.error;
  el('client-field').hidden = a.hasClientId || a.connected || !!a.pending;
  el('connect').hidden = a.connected || !!a.pending;
  el('disconnect').hidden = !a.connected && !a.pending;
  el('disconnect').textContent = a.pending ? 'Отменить вход' : 'Отключить канал';
  el('approval').hidden = !a.pending;
  if (a.pending) { el('activate').href = a.pending.link; el('code').textContent = a.pending.code; }
  else { el('activate').removeAttribute('href'); el('code').textContent = ''; }
  el('light-info').textContent = state.entity ? 'Сохранена: ' + state.entity : 'Сохраните лампу для проверки. Подключение к Twitch для теста не требуется.';
  const subscribed = type => state.subscriptions[type] || 'ожидание';
  el('events').textContent = a.connected ? state.connection + ' · Чат: ' + subscribed('channel.chat.message') + ' · Bits: ' + subscribed('channel.cheer') : 'Ожидаем подключения Twitch.';
  el('last').textContent = state.lightError || state.lastAction;
  for (const id of ['color','pulse']) el(id).disabled = busy || !state.entity || state.entity !== el('lights').value;
  el('save').disabled = busy || !el('lights').value || !lightList.some(l => l.id === el('lights').value && l.available);
  for (const id of ['connect','disconnect','refresh']) el(id).disabled = busy;
}
async function reload() { state = await api('state'); render(); }
async function loadLights() {
  lightList = await api('lights');
  const picker = el('lights');
  picker.replaceChildren(new Option(lightList.length ? 'Выберите лампу' : 'Цветные лампы не найдены', ''));
  for (const light of lightList) {
    const o = new Option(light.name + ' · ' + light.id + (light.available ? '' : ' (недоступна)'), light.id);
    o.disabled = !light.available; picker.add(o);
  }
  picker.value = state?.entity || ''; render();
}
async function action(fn, notice = '') {
  if (busy) return;
  busy = true; render();
  try { await fn(); await reload(); el('notice').textContent = notice; }
  catch (e) { el('notice').textContent = e.message; }
  finally { busy = false; render(); }
}
el('ha-settings').ontoggle = () => {
  if (el('ha-settings').open && !el('ha-url').value) el('ha-url').value = state?.desktop?.url || '';
};
el('ha-save').onclick = () => action(async () => {
  try {
    await api('home-assistant', {url:el('ha-url').value.trim(), token:el('ha-token').value.trim()});
  } catch (e) { el('ha-result').textContent = e.message; throw e; }
  el('ha-token').value = ''; el('ha-result').textContent = '';
  await reload(); await loadLights(); el('ha-settings').open = false;
}, 'Home Assistant подключён. Выберите цветную лампу.');
el('connect').onclick = () => action(() => api('connect',{clientId:el('client').value.trim()}));
el('disconnect').onclick = () => action(() => api('disconnect',{}));
el('save').onclick = () => action(() => api('select',{entity:el('lights').value}),'Лампа сохранена.');
el('refresh').onclick = () => action(loadLights);
el('lights').onchange = render;
el('color').onclick = () => action(() => api('test',{kind:'color'}),'Проверьте, что лампа стала красной.');
el('pulse').onclick = () => action(() => api('test',{kind:'pulse'}),'Проверьте синюю вспышку и возврат света.');
action(async () => { await reload(); await loadLights(); });
setInterval(() => { if (!busy && !document.hidden) reload().catch(() => { el('notice').textContent = 'Панель потеряла связь с приложением.'; }); }, 4000);
