import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../twitch_lights/src/common.mjs';
import { HomeAssistant, Lights } from '../twitch_lights/src/light.mjs';
import { Auth } from '../twitch_lights/src/auth.mjs';
import { EventSub } from '../twitch_lights/src/eventsub.mjs';
import { makeServer, trusted } from '../twitch_lights/src/server.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'stream-lights-test-'));
  const store = new Store(dir);
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return {dir,store};
}
const reply = (data,status = 200) => Response.json(data,{status});
const id = 'light.fixture';
function mockHA() {
  const lamp = {entity_id:id,state:'on',attributes:{friendly_name:'Test lamp',supported_color_modes:['rgb'],color_mode:'rgb',rgb_color:[1,2,3],brightness:66},context:{id:'original'}};
  const ha = new HomeAssistant('http://fixture.invalid/api','fixture',async (url,opts) => {
    assert.equal(opts.headers.Authorization,'Bearer fixture');
    if (url.endsWith('/states')) return reply([lamp,{entity_id:'light.white',attributes:{supported_color_modes:['brightness']}},{entity_id:'sensor.other',attributes:{}}]);
    if (url.endsWith('/states/' + id)) return reply(lamp);
    if (!url.includes('/services/light/')) return reply({},404);
    const {entity_id,brightness_pct,...fields} = JSON.parse(opts.body);
    assert.equal(entity_id,id);
    Object.assign(lamp.attributes,fields);
    if (brightness_pct === 100) lamp.attributes.brightness = 255;
    lamp.state = url.endsWith('/turn_off') ? 'off' : 'on';
    lamp.context = {id:randomBytes(5).toString('hex')};
    return reply([lamp]);
  });
  return {ha,lamp};
}
function login(auth) {
  auth.saveTokens('fixtureclient', {access_token:randomBytes(8).toString('hex'),refresh_token:randomBytes(8).toString('hex'),expires_in:3600});
}
class Socket extends EventTarget {
  close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  sendFrame(type,payload,id = 'msg') {
    this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({metadata:{message_type:type,message_id:id},payload})}));
  }
  welcome(id) { this.sendFrame('session_welcome',{session:{id,keepalive_timeout_seconds:10}}); }
}
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await delay(10); }
  assert.ok(check(),'timed out waiting for state');
}
function event(bits) { return {bits,broadcaster_user_id:'42'}; }

test('first-run HTTP panel, device authorization, EventSub events, reconnect handoff and logout',async t => {
  const {store,dir} = fixture(t);
  const {ha,lamp} = mockHA();
  const lights = new Lights(ha,store,60);
  const sockets = [], subscriptions = [];
  let release; const approved = new Promise(r => {release = r;});
  const fresh = randomBytes(24).toString('hex'), refresh = randomBytes(24).toString('hex');
  const auth = new Auth(store,'',{wait:() => approved,http:async (url,opts) => {
    if (url.endsWith('/device')) {
      assert.equal(opts.body.get('scopes'),'user:read:chat bits:read');
      assert.equal(opts.body.get('client_id'),'fixtureclient');
      return reply({device_code:'mock-device',user_code:'DEMO',verification_uri:'https://www.twitch.tv/activate',interval:5,expires_in:300});
    }
    if (url.endsWith('/token')) {
      assert.equal(opts.body.get('device_code'),'mock-device'); assert.equal(opts.body.has('client_secret'),false);
      return reply({access_token:fresh,refresh_token:refresh,expires_in:14400});
    }
    if (url.endsWith('/validate')) return reply({user_id:'42',login:'example',client_id:'fixtureclient',scopes:['user:read:chat','bits:read']});
    if (url.endsWith('/revoke')) return reply({});
    assert.fail('unknown OAuth request');
  }});
  const events = new EventSub(auth,lights,{socket:() => { const s = new Socket(); sockets.push(s); return s; },
    http:async (_url,opts) => { assert.equal(opts.headers.Authorization,'Bearer ' + fresh); subscriptions.push(JSON.parse(opts.body)); return reply({},202); }});
  auth.onChange = () => events.start();
  const server = makeServer({auth,lights,events,store,standalone:true});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => { events.stop(); auth.cancel(); clearTimeout(lights.timer); server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const post = (path,data) => fetch(url+'/api/'+path,{method:'POST',headers:{'content-type':'application/json','x-stream-lights':'1'},body:JSON.stringify(data)});
  assert.match(await (await fetch(url)).text(),/Свет для Twitch/);
  assert.equal((await fetch(url+'/api/lights').then(r=>r.json())).length,1);
  assert.equal((await fetch(url+'/api/select',{method:'POST',body:'{}'})).status,403);
  assert.equal((await post('select',{entity:'switch.test'})).status,400);
  assert.equal((await post('select',{entity:id})).status,200);
  assert.equal((await post('test',{kind:'color'})).status,200); assert.deepEqual(lamp.attributes.rgb_color,[255,0,0]);
  assert.equal((await post('connect',{clientId:'fixtureclient'})).status,200);
  assert.equal((await fetch(url+'/api/state').then(r=>r.json())).auth.pending.code,'DEMO');
  release(); await until(() => sockets.length===1);
  sockets[0].welcome('one'); await until(() => subscriptions.length===2);
  assert.deepEqual(subscriptions[0].condition,{broadcaster_user_id:'42',user_id:'42'});
  assert.deepEqual(subscriptions[1].condition,{broadcaster_user_id:'42'});
  assert.deepEqual(subscriptions[0].transport,{method:'websocket',session_id:'one'});
  const packet = (text,broadcaster='42') => ({subscription:{type:'channel.chat.message'},event:{broadcaster_user_id:broadcaster,message:{text}}});
  sockets[0].sendFrame('notification',packet('!bg red','another'),'wrong-channel');
  sockets[0].sendFrame('notification',packet('!bg зелёный'),'chat'); await until(() => lamp.attributes.rgb_color[1]===255);
  sockets[0].sendFrame('notification',packet('!bg red'),'limited');
  sockets[0].sendFrame('notification',{subscription:{type:'channel.cheer'},event:event(99)},'below');
  await lights.run(() => {}); assert.deepEqual(lamp.attributes.rgb_color,[0,255,0]);
  const cheer = {subscription:{type:'channel.cheer'},event:event(100)};
  sockets[0].sendFrame('notification',cheer,'cheer'); await until(() => lamp.attributes.rgb_color[2]===255);
  await until(() => !store.data.pulse); assert.deepEqual(lamp.attributes.rgb_color,[0,255,0]);
  sockets[0].sendFrame('notification',cheer,'cheer'); await lights.run(() => {}); assert.equal(store.data.pulse,null);
  sockets[0].sendFrame('session_reconnect',{session:{reconnect_url:'wss://eventsub.wss.twitch.tv/reconnect'}});
  assert.equal(sockets[0].closed,undefined); sockets[1].welcome('two'); assert.equal(sockets[0].closed,true); assert.equal(subscriptions.length,2);
  assert.equal(new Store(dir).data.auth.login,'example');
  assert.equal(statSync(store.file).mode & 0o777,0o600);
  const view = await (await fetch(url+'/api/state')).text();
  assert.equal(view.includes(fresh) || view.includes(refresh),false);
  assert.equal((await post('disconnect',{})).status,200); assert.equal(new Store(dir).data.auth,null); assert.equal(sockets[1].closed,true);
});
test('overlapping pulses, restart recovery, manual changes and unavailable lights',async t => {
  const {store,dir} = fixture(t); const {ha,lamp} = mockHA(); const lights = new Lights(ha,store,2000);
  await lights.select(id); lamp.state='off';
  await lights.test('pulse'); await lights.test('pulse'); clearTimeout(lights.timer);
  const restarted = new Lights(ha,new Store(dir),1);
  restarted.store.set({pulse:{...restarted.store.data.pulse,until:Date.now()-1}});
  restarted.resume(); await until(() => !restarted.store.data.pulse); assert.equal(lamp.state,'off');
  await restarted.test('pulse'); lamp.attributes.rgb_color=[12,34,56]; lamp.context={id:'manual'};
  await until(() => !restarted.store.data.pulse); assert.deepEqual(lamp.attributes.rgb_color,[12,34,56]);
  lamp.state='unavailable'; await assert.rejects(restarted.test('color'),/недоступна/);
});
test('refresh token rotates once for concurrent requests and survives restart',async t => {
  const {store,dir} = fixture(t); let calls=0;
  const auth = new Auth(store,'fixtureclient',{http:async (_url,opts) => {
    assert.equal(opts.body.has('client_secret'),false); calls++; await delay(3);
    return reply({access_token:'rotated-access',refresh_token:'rotated-refresh',expires_in:14400});
  }});
  login(auth); await Promise.all([auth.refresh(),auth.refresh()]); assert.equal(calls,1);
  assert.equal(new Store(dir).data.auth.refresh,'rotated-refresh');
});
test('a cancelled authorization cannot restore the old session',async t => {
  const {store} = fixture(t);
  let release; const token = new Promise(r=>{release=r;});
  const auth = new Auth(store,'fixtureclient',{wait:async()=>{},http:async url=> url.endsWith('/device') ?
    reply({device_code:'dev',user_code:'code',verification_uri:'https://www.twitch.tv/activate',expires_in:600}):token});
  await auth.begin(''); await delay(0); auth.clear();
  release(reply({access_token:'old',refresh_token:'old',expires_in:3600})); await delay(0);
  assert.equal(store.data.auth,null);
});
test('Ingress checks the Supervisor peer and standalone restricts the Host header',() => {
  const req = (ip,host) => ({socket:{remoteAddress:ip},headers:{host,'x-forwarded-for':'172.30.32.2'}});
  assert.equal(trusted(req('10.0.0.8','localhost'),false),false);
  assert.equal(trusted(req('::ffff:172.30.32.2','anything'),false),true);
  assert.equal(trusted(req('127.0.0.1','foreign.invalid'),true),false);
  assert.equal(trusted(req('127.0.0.1','127.0.0.1:8187'),true),true);
});

test('a second welcome after an ordinary network loss creates new subscriptions; revocation forgets tokens',async t => {
  const {store} = fixture(t); const {ha} = mockHA(); const lights = new Lights(ha,store);
  const auth = new Auth(store,'fixtureclient',{http:async()=>reply({client_id:'fixtureclient',user_id:'42',login:'demo',scopes:['user:read:chat','bits:read']})});
  login(auth);
  const sockets=[], sessions=[];
  const ev = new EventSub(auth,lights,{socket:()=>{const s=new Socket(); sockets.push(s); return s;},
    http:async(_url,opts)=>{const b=JSON.parse(opts.body); sessions.push(b.transport.session_id); return reply({},b.type==='channel.cheer'?403:202);}});
  auth.onChange=()=>ev.start(); ev.start(); t.after(()=>ev.stop());
  await until(()=>sockets.length===1); sockets[0].welcome('a'); await until(()=>ev.status['channel.cheer']==='HTTP 403');
  assert.equal(ev.status['channel.chat.message'],'готово');
  ev.retryMs=1; sockets[0].close(); await until(()=>sockets.length===2);
  sockets[1].welcome('b'); await until(()=>sessions.length===4);
  assert.deepEqual(sessions,['a','a','b','b']);
  sockets[1].sendFrame('revocation',{subscription:{type:'channel.chat.message',status:'authorization_revoked'}});
  assert.equal(store.data.auth,null); assert.equal(sockets[1].closed,true);
});
test('HA can confirm a blue pulse with a new physical-device context',async t => {
  const {store}=fixture(t), {ha,lamp}=mockHA(), lights=new Lights(ha,store,35);
  await lights.select(id); await lights.test('pulse'); lamp.context={id:'hardware-report'};
  await until(()=>!store.data.pulse); assert.deepEqual(lamp.attributes.rgb_color,[1,2,3]); assert.equal(lamp.attributes.brightness,66);
});

test('a queued restore cannot shorten a newer Cheer while Home Assistant is slow', async t => {
  const {store} = fixture(t);
  const {ha, lamp} = mockHA();
  const lights = new Lights(ha, store, 4000);
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 100000});
  await lights.select(id);
  await lights.test('pulse');
  t.mock.timers.tick(3900);

  let finishRead, entered;
  const reading = new Promise(resolve => { entered = resolve; });
  const originalRead = ha.read.bind(ha);
  ha.read = async entity => {
    ha.read = originalRead;
    entered();
    await new Promise(resolve => { finishRead = resolve; });
    return originalRead(entity);
  };
  const nextPulse = lights.event('channel.cheer', event(100), 'second');
  await reading;
  t.mock.timers.tick(200);
  finishRead();
  await nextPulse;
  await lights.run(() => {});
  assert.deepEqual(lamp.attributes.rgb_color, [0, 0, 255]);
  t.mock.timers.tick(3999);
  await lights.run(() => {});
  assert.ok(store.data.pulse);
  t.mock.timers.tick(1);
  await lights.run(() => {});
  assert.equal(store.data.pulse, null);
  assert.deepEqual(lamp.attributes.rgb_color, [1, 2, 3]);
});

test('chat can retry immediately after an unavailable light comes back', async t => {
  const {store} = fixture(t);
  const {ha, lamp} = mockHA();
  const lights = new Lights(ha, store);
  await lights.select(id);
  lamp.state = 'unavailable';
  const chat = {message: {text: '!bg red'}};
  await lights.event('channel.chat.message', chat, 'first');
  assert.ok(lights.error);
  lamp.state = 'on';
  await lights.event('channel.chat.message', chat, 'second');
  assert.deepEqual(lamp.attributes.rgb_color, [255, 0, 0]);
  assert.equal(lights.error, '');
});

test('standalone setup reports a redirected Home Assistant address', async t => {
  let redirected = false;
  const server = createServer((req, res) => {
    if (req.url === '/api/states') res.writeHead(307, {Location: '/new-address'});
    else { redirected = true; res.writeHead(200); }
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const ha = new HomeAssistant('http://127.0.0.1:' + server.address().port + '/api', 'fixture');
  await assert.rejects(ha.list(), /HA_URL/);
  assert.equal(redirected, false);
});

test('desktop validates new credentials before replacing the saved HA connection', async t => {
  const {desktopSetup, makeHomeAssistant} = await import('../twitch_lights/src/desktop.mjs');
  const {store, dir} = fixture(t);
  const requests = [];
  const haServer = createServer((req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer valid-fixture') { res.writeHead(401); res.end('{}'); return; }
    res.end(JSON.stringify([]));
  });
  haServer.listen(0, '127.0.0.1');
  await once(haServer, 'listening');
  t.after(() => { haServer.close(); haServer.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + haServer.address().port;
  const lights = new Lights(null, store);
  const desktop = desktopSetup(store, lights);
  assert.deepEqual(desktop.view(), {url: ''});
  await desktop.save(base + '/', ' valid-fixture ');
  assert.deepEqual(desktop.view(), {url: base});
  assert.equal(new Store(dir).data.homeAssistant.token, 'valid-fixture');
  assert.deepEqual(requests, ['/api/states']);
  store.set({entity: 'light.selected'});
  await assert.rejects(desktop.save(base + '/other', 'invalid'), /401/);
  assert.equal(desktop.view().url, base);
  await desktop.save(base, 'valid-fixture');
  assert.equal(store.data.entity, 'light.selected');
  await desktop.save(base + '/other', 'valid-fixture');
  assert.equal(store.data.entity, '');
  assert.equal(lights.ha.url, base + '/other/api');
  assert.throws(() => makeHomeAssistant('file:///tmp/home-assistant', 'anything'), /адрес/);
});
