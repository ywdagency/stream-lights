import { setTimeout as sleep } from 'node:timers/promises';
import { Problem, message, request } from './common.mjs';

const scopes = 'user:read:chat bits:read';
const denied = () => new Problem('Подтвердите доступ в Twitch заново.');
export class Auth {
  constructor(store, publicId, {http = request, wait = sleep, issuer = 'https://id.twitch.tv/oauth2'} = {}) {
    this.store = store; this.publicId = publicId; this.http = http; this.wait = wait; this.issuer = issuer;
    this.pending = null; this.error = ''; this.onChange = () => {};
  }
  async post(path, data) {
    return this.http(this.issuer + path, {method: 'POST', body: new URLSearchParams(data)});
  }
  async begin(override) {
    if (this.store.data.auth) throw new Problem('Сначала отключите текущий канал.');
    if (this.pending) return;
    const clientId = (this.publicId || override || '').trim();
    if (!/^[a-zA-Z0-9]{8,64}$/.test(clientId)) throw new Problem('Введите Client ID приложения Twitch типа Public.');
    const res = await this.post('/device', {client_id: clientId, scopes});
    if (!res.ok) throw new Problem('Twitch отклонил запрос на вход (HTTP ' + res.status + '). Проверьте Client ID и тип Public.');
    const d = await res.json();
    const link = new URL(d.verification_uri);
    if (link.protocol !== 'https:' || !['www.twitch.tv','twitch.tv'].includes(link.hostname) ||
        !d.device_code || !d.user_code || !(d.expires_in > 0)) throw new Problem('Twitch вернул неполные данные для входа.');
    const p = {link: link.href, code: d.user_code, expires: Date.now() + d.expires_in * 1000, abort: new AbortController()};
    this.pending = p; this.error = '';
    this.poll(p, clientId, d).catch(e => { if (!p.abort.signal.aborted) this.error = message(e); })
      .finally(() => { if (this.pending === p) this.pending = null; });
  }
  async poll(p, clientId, device) {
    let interval = Math.max(5, Number(device.interval) || 5);
    while (Date.now() < p.expires) {
      await this.wait(interval * 1000, undefined, {signal: p.abort.signal});
      if (this.pending !== p) return;
      let res;
      try { res = await this.post('/token', {client_id: clientId, device_code: device.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', scopes}); }
      catch { continue; }
      if (this.pending !== p) return;
      if (res.status >= 500) continue;
      const data = await res.json();
      if (this.pending !== p) return;
      if (res.ok) {
        this.saveTokens(clientId, data);
        this.onChange(); return;
      }
      const reason = String(data.message || data.error || '');
      if (reason.includes('authorization_pending')) continue;
      if (reason.includes('slow_down') || res.status === 429) { interval += 5; continue; }
      throw new Problem('Вход отменён или код истёк. Начните подключение ещё раз.');
    }
    throw new Problem('Срок кода истёк. Начните подключение ещё раз.');
  }
  saveTokens(clientId, t, identity = {}) {
    if (!t.access_token || !t.refresh_token || !(t.expires_in > 0)) throw denied();
    this.store.set({auth:{...identity, clientId, access: t.access_token, refresh: t.refresh_token, expires: Date.now() + t.expires_in * 1000}});
  }
  cancel() { this.pending?.abort.abort(); this.pending = null; }
  clear() { this.cancel(); this.store.set({auth: null, lastChat: 0}); this.error = ''; this.onChange(); }
  async disconnect() {
    const auth = this.store.data.auth;
    this.clear();
    if (!auth) return;
    let ok = false;
    try { ok = (await this.post('/revoke', {client_id: auth.clientId, token: auth.access})).ok; } catch {}
    if (!ok) this.error = 'Локальный вход удалён. При необходимости отзовите разрешение в настройках подключений Twitch.';
  }
  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.rotate().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
  async rotate() {
    const old = this.store.data.auth;
    if (!old) throw denied();
    const res = await this.post('/token', {client_id: old.clientId, refresh_token: old.refresh, grant_type:'refresh_token'});
    if (this.store.data.auth?.refresh !== old.refresh) throw denied();
    if (!res.ok) {
      if ([400,401,403].includes(res.status)) { this.clear(); this.error = denied().message; }
      throw new Problem('Обновление доступа Twitch: HTTP ' + res.status);
    }
    const t = await res.json();
    if (this.store.data.auth?.refresh !== old.refresh) throw denied();
    this.saveTokens(old.clientId, t, {login:old.login, userId:old.userId});
  }
  async validate() {
    if (this.validating) return this.validating;
    this.validating = this.check().finally(() => { this.validating = null; });
    return this.validating;
  }
  async check() {
    if (!this.store.data.auth) throw denied();
    if (this.store.data.auth.expires < Date.now() + 90000) await this.refresh();
    for (let attempt = 0; attempt < 2; attempt++) {
      const auth = this.store.data.auth;
      if (!auth) throw denied();
      const res = await this.http(this.issuer + '/validate', {headers:{Authorization:'OAuth ' + auth.access}});
      if (this.store.data.auth?.access !== auth.access) throw denied();
      if (res.status === 401 && !attempt) { await this.refresh(); continue; }
      if (res.status === 401) { this.clear(); this.error = denied().message; throw denied(); }
      if (!res.ok) throw new Problem('Проверка входа Twitch: HTTP ' + res.status);
      const user = await res.json();
      if (this.store.data.auth?.access !== auth.access) throw denied();
      if (user.client_id !== auth.clientId || !user.user_id || !scopes.split(' ').every(s => user.scopes?.includes(s))) {
        this.clear(); this.error = denied().message; throw denied();
      }
      if (auth.userId !== user.user_id || auth.login !== user.login) {
        this.store.set({auth: {...auth, userId:user.user_id, login:user.login}});
      }
      this.error = ''; return this.store.data.auth;
    }
  }
  view() {
    return {hasClientId: Boolean(this.publicId), connected: Boolean(this.store.data.auth),
      login: this.store.data.auth?.login || '', error: this.error,
      pending: this.pending ? {link:this.pending.link, code:this.pending.code, expires:this.pending.expires} : null};
  }
}
