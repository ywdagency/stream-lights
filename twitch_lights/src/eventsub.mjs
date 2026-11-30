import { Problem, message, request } from './common.mjs';

const types = ['channel.chat.message','channel.cheer'];
const endpoint = 'wss://eventsub.wss.twitch.tv/ws';
export class EventSub {
  constructor(auth, lights, {http = request, socket = url => new WebSocket(url), url = endpoint,
    helix = 'https://api.twitch.tv/helix/eventsub/subscriptions'} = {}) {
    this.auth = auth; this.lights = lights; this.http = http; this.socket = socket;
    this.url = url; this.helix = helix; this.sockets = new Set(); this.epoch = 0;
    this.status = {}; this.state = 'Отключено'; this.retryMs = 1000;
  }
  stop() {
    this.epoch++; clearTimeout(this.retry); clearInterval(this.maintenance);
    for (const c of this.sockets) this.close(c);
    this.status = {}; this.active = null; this.state = 'Отключено';
  }
  close(c) {
    this.sockets.delete(c); clearTimeout(c.watch); clearTimeout(c.subRetry);
    try { c.ws.close(); } catch {}
  }
  start() {
    this.stop();
    if (!this.auth.store.data.auth) return;
    const epoch = this.epoch;
    this.maintenance = setInterval(() => {
      this.auth.validate().catch(e => { if (epoch === this.epoch) this.restart(message(e)); });
    }, 55 * 60000);
    this.maintenance.unref?.(); this.openFresh(epoch);
  }
  async openFresh(epoch) {
    if (epoch !== this.epoch) return;
    this.state = 'Подключение';
    try {
      await this.auth.validate();
      if (epoch === this.epoch) this.open(this.url, null);
    } catch (e) { if (epoch === this.epoch) this.restart(message(e)); }
  }
  restart(reason) {
    for (const c of this.sockets) this.close(c);
    this.active = null; this.status = {}; clearTimeout(this.retry);
    if (!this.auth.store.data.auth) { this.state = 'Отключено'; return; }
    this.state = reason + ' — повторное подключение';
    const epoch = this.epoch;
    this.retry = setTimeout(() => this.openFresh(epoch), this.retryMs);
    this.retry.unref?.(); this.retryMs = Math.min(this.retryMs * 2, 60000);
  }
  open(url, parent) {
    const ws = this.socket(url);
    const c = {ws, parent, welcomed:false, keepalive:15000, session:'', migrating:false};
    this.sockets.add(c);
    const arm = () => {
      clearTimeout(c.watch);
      c.watch = setTimeout(() => { if (this.sockets.has(c)) this.restart('Нет ответа Twitch'); }, c.keepalive);
      c.watch.unref?.();
    };
    arm();
    ws.addEventListener('error', () => { /* close or watchdog handles recovery */ });
    ws.addEventListener('close', () => {
      if (!this.sockets.has(c)) return;
      this.close(c);
      if (c.migrating && [...this.sockets].some(other => other.parent === c)) return;
      this.restart('Соединение закрыто');
    });
    ws.addEventListener('message', ({data}) => {
      if (!this.sockets.has(c)) return;
      try {
        const {metadata:m, payload:p} = JSON.parse(data);
        if (m.message_type === 'session_welcome') {
          if (c.welcomed || !p.session.id) return;
          c.welcomed = true; c.session = p.session.id;
          c.keepalive = (p.session.keepalive_timeout_seconds || 10) * 1000 + 2000;
          this.active = c; this.state = 'Подключено'; this.retryMs = 1000;
          if (parent) this.close(parent);
          this.subscribe(c);
        } else if (m.message_type === 'session_reconnect' && !c.migrating) {
          const next = new URL(p.session.reconnect_url);
          if (next.protocol !== 'wss:' || !next.hostname.endsWith('.twitch.tv') || next.username || next.password) throw new Error();
          c.migrating = true; this.open(next.href, c);
        } else if (m.message_type === 'notification' && c.welcomed && p.event?.broadcaster_user_id === this.auth.store.data.auth?.userId) {
          this.lights.event(p.subscription.type, p.event, m.message_id);
        } else if (m.message_type === 'revocation') {
          if (p.subscription.status === 'authorization_revoked') {
            this.auth.clear(); this.auth.error = 'Twitch отозвал доступ. Подключите канал заново.';
          } else this.restart('Подписка Twitch отозвана');
        }
        if (this.sockets.has(c)) arm();
      } catch { this.restart('Не удалось прочитать сообщение Twitch'); }
    });
  }
  async subscribe(c) {
    // Directed reconnects transfer existing subscriptions to the replacement session.
    const failed = types.filter(t => this.status[t] !== 'готово');
    let transient = false;
    await Promise.all(failed.map(async type => {
      const auth = this.auth.store.data.auth;
      if (!auth || !this.sockets.has(c)) return;
      const condition = {broadcaster_user_id:auth.userId};
      if (type === 'channel.chat.message') condition.user_id = auth.userId;
      try {
        const res = await this.http(this.helix, {method:'POST', headers:{Authorization:'Bearer ' + auth.access,
          'Client-Id':auth.clientId, 'Content-Type':'application/json'}, body:JSON.stringify({type, version:'1', condition,
          transport:{method:'websocket', session_id:c.session}})});
        if (!this.sockets.has(c)) return;
        if (res.status === 202) this.status[type] = 'готово';
        else {
          this.status[type] = 'HTTP ' + res.status;
          if (res.status === 401) { await this.auth.refresh(); transient = true; }
          else if (![400,403].includes(res.status)) transient = true;
        }
      } catch (e) {
        if (this.sockets.has(c)) { this.status[type] = e instanceof Problem ? e.message : 'Ошибка связи'; transient = true; }
      }
    }));
    if (this.sockets.has(c) && transient) {
      c.subRetry = setTimeout(() => this.subscribe(c), 10000);
      c.subRetry.unref?.();
    }
  }
}
