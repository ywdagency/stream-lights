import { Problem, message, request, serial } from './common.mjs';

const colorModes = new Set(['hs','xy','rgb','rgbw','rgbww']);
const palette = {red: [255,0,0], green: [0,255,0], blue: [0,0,255]};
const names = new Map([
  ['red','red'], ['красный','red'], ['червоний','red'],
  ['green','green'], ['зеленый','green'], ['зелёный','green'], ['зелений','green'],
  ['blue','blue'], ['синий','blue'], ['синій','blue']
]);
function eligible(state) {
  return /^light\.[a-z0-9_]+$/.test(state?.entity_id) &&
    state.attributes?.supported_color_modes?.some(mode => colorModes.has(mode));
}
function usable(state) { return eligible(state) && ['on','off'].includes(state.state); }
export class HomeAssistant {
  constructor(url, token, http = request) {
    this.url = url.replace(/\/$/, '');
    this.token = token;
    this.http = http;
  }
  async call(path, body) {
    let res;
    try {
      res = await this.http(this.url + path, {method: body ? 'POST' : 'GET', redirect: 'manual',
        headers: {Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json'},
        body: body ? JSON.stringify(body) : undefined});
    } catch { throw new Problem('Home Assistant недоступен. Проверьте сеть и адрес.'); }
    if ([301,302,303,307,308].includes(res.status)) throw new Problem('Home Assistant перенаправляет запрос. Укажите в HA_URL конечный адрес и порт Home Assistant.');
    if (!res.ok) throw new Problem('Home Assistant вернул HTTP ' + res.status + '. Проверьте доступ и состояние лампы.');
    return res.json();
  }
  async list() {
    return (await this.call('/states')).filter(eligible).map(s => ({
      id: s.entity_id, name: s.attributes.friendly_name || s.entity_id, available: usable(s)
    })).sort((a,b) => a.name.localeCompare(b.name));
  }
  async read(id) {
    if (!/^light\.[a-z0-9_]+$/.test(id)) throw new Problem('Сначала выберите цветную лампу.');
    const state = await this.call('/states/' + id);
    if (!usable(state)) throw new Problem('Лампа недоступна или не поддерживает цвет.');
    return state;
  }
  apply(id, service, fields) { return this.call('/services/light/' + service, {entity_id: id, ...fields}); }
}
function snapshot(state) {
  const a = state.attributes;
  const fields = {};
  if (Number.isInteger(a.brightness)) fields.brightness = a.brightness;
  const key = {rgb:'rgb_color', hs:'hs_color', xy:'xy_color', rgbw:'rgbw_color', rgbww:'rgbww_color', color_temp:'color_temp_kelvin',white:'white'}[a.color_mode];
  if (key === 'white') fields.white = a.brightness ?? 255;
  else if (key && a[key] != null) fields[key] = a[key];
  else if (Array.isArray(a.rgb_color)) fields.rgb_color = a.rgb_color;
  if (a.effect && a.effect_list?.includes(a.effect)) fields.effect = a.effect;
  return {service: state.state === 'off' ? 'turn_off' : 'turn_on', fields: state.state === 'off' ? {} : fields};
}
function stillFlashing(current, pulse) {
  if (current.state === 'off') return false;
  if (pulse.context && current.context?.id === pulse.context) return true;
  // Some integrations report a new context when the physical bulb confirms a command.
  const rgb = current.attributes.rgb_color;
  if (Array.isArray(rgb)) {
    const [r,g,b] = rgb;
    return b > r + 45 && b > g + 45 && (current.attributes.brightness ?? 255) >= 220;
  }
  return !pulse.context || !current.context?.id;
}
export class Lights {
  constructor(ha, store, pulseMs = 4000) {
    this.ha = ha; this.store = store; this.pulseMs = pulseMs;
    this.run = serial(); this.lastAction = ''; this.error = ''; this.timer = null;
  }
  arm(delay) {
    clearTimeout(this.timer);
    const pulse = this.store.data.pulse;
    this.timer = setTimeout(() => this.run(async () => {
      if (this.store.data.pulse !== pulse) return;
      try { await this.restore(); }
      catch (e) { this.error = message(e); this.arm(15000); }
    }), Math.max(0, delay));
    this.timer.unref?.();
  }
  resume() { if (this.store.data.pulse) this.arm(this.store.data.pulse.until - Date.now()); }
  async restore() {
    const p = this.store.data.pulse;
    if (!p) return;
    const current = await this.ha.read(p.id);
    // An unrelated manual change after the pulse takes precedence.
    if (stillFlashing(current, p)) await this.ha.apply(p.id, p.before.service, p.before.fields);
    this.store.set({pulse: null}); this.error = '';
  }
  select(id) { return this.run(async () => {
    await this.ha.read(id);
    if (this.store.data.pulse && id !== this.store.data.entity) await this.restore();
    this.store.set({entity: id}); this.error = '';
  }); }
  async paint(color, fromChat = false) {
    const id = this.store.data.entity;
    await this.ha.read(id);
    await this.ha.apply(id, 'turn_on', {rgb_color: palette[color]});
    clearTimeout(this.timer);
    this.store.set({pulse: null, ...(fromChat ? {lastChat: Date.now()} : {})});
    this.lastAction = 'Цвет изменён'; this.error = '';
  }
  async flash() {
    const id = this.store.data.entity, current = await this.ha.read(id);
    const active = this.store.data.pulse;
    const continuing = active?.id === id && stillFlashing(current, active);
    const pending = {id, until: Date.now() + this.pulseMs, before: continuing ? active.before : snapshot(current), context: null};
    this.store.set({pulse: pending});
    try {
      const changed = await this.ha.apply(id, 'turn_on', {rgb_color: palette.blue, brightness_pct: 100});
      pending.context = Array.isArray(changed) ? changed.find(s => s.entity_id === id)?.context?.id ?? null : null;
      this.store.set({pulse: pending}); this.lastAction = 'Синяя вспышка'; this.error = '';
    } finally { this.arm(pending.until - Date.now()); }
  }
  test(kind) { return this.run(() => kind === 'pulse' ? this.flash() : this.paint('red')); }
  event(type, e, id) {
    const match = type === 'channel.chat.message' && e.message?.text?.trim().toLowerCase().match(/^!bg\s+(\S+)$/u);
    const color = match && names.get(match[1]);
    const cheer = type === 'channel.cheer' && Number.isInteger(e.bits) && e.bits >= 100;
    if ((!color && !cheer) || !id || !this.store.data.entity) return;
    return this.run(async () => {
      const now = Date.now();
      const recent = this.store.data.recent.filter(x => now - x.at < 600000);
      if (recent.some(x => x.id === id) || (color && now - this.store.data.lastChat < 60000)) return;
      this.store.set({recent: [...recent.slice(-255), {id, at: now}]});
      if (color) await this.paint(color, true); else await this.flash();
    }).catch(e => { this.error = message(e); });
  }
}
