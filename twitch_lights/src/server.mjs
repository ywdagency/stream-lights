import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { Problem, message, serial } from './common.mjs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../public/app.js', import.meta.url));
const css = readFileSync(new URL('../public/style.css', import.meta.url));
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2048) throw new Problem('Запрос слишком велик.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
  catch { throw new Problem('Ожидается JSON.'); }
}
export function trusted(req, standalone) {
  if (!standalone) return ['172.30.32.2','::ffff:172.30.32.2'].includes(req.socket.remoteAddress);
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host || '');
}
export function makeServer({store, auth, events, lights, standalone, desktop}) {
  const authAction = serial();
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; base-uri 'self'; form-action 'none'; frame-ancestors 'self'");
    const send = (code,type,body) => { res.writeHead(code, {'Content-Type':type}); res.end(body); };
    const json = (code,content) => send(code,'application/json; charset=utf-8',JSON.stringify(content));
    if (!trusted(req, standalone)) return json(403,{error:'Доступ только через Home Assistant или локальную панель.'});
    const path = req.url.split('?')[0];
    try {
      if (req.method === 'GET') {
        if (path === '/') {
          const prefix = standalone ? '' : req.headers['x-ingress-path'] || '';
          if (typeof prefix !== 'string' || (prefix && !/^\/(?!\/)[a-zA-Z0-9_./-]+$/.test(prefix))) return json(400,{error:'Путь Ingress некорректен.'});
          return send(200,'text/html; charset=utf-8',html.replace('<!--BASE-->', '<base href="' + (prefix.replace(/\/$/,'') || '') + '/">'));
        }
        if (path === '/app.js') return send(200,'text/javascript; charset=utf-8',js);
        if (path === '/style.css') return send(200,'text/css; charset=utf-8',css);
        if (path === '/api/state') return json(200,{auth:auth.view(), entity:store.data.entity,
          ...(desktop ? {desktop:desktop.view()} : {}), connection:events.state, subscriptions:events.status, lastAction:lights.lastAction, lightError:lights.error});
        if (path === '/api/lights') return json(200,lights.ha ? await lights.ha.list() : []);
      } else if (req.method === 'POST') {
        if (req.headers['x-stream-lights'] !== '1' || req.headers['content-type']?.split(';')[0] !== 'application/json') return json(403,{error:'Запрос отклонён.'});
        const b = await readBody(req);
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Problem('Неверные параметры.');
        switch (path) {
          case '/api/home-assistant':
            if (!desktop) return json(404,{error:'Путь не найден.'});
            await desktop.save(b.url, b.token); break;
          case '/api/connect': await authAction(() => auth.begin(b.clientId)); break;
          case '/api/disconnect': await authAction(() => auth.disconnect()); break;
          case '/api/select': await lights.select(b.entity); break;
          case '/api/test':
            if (!['color','pulse'].includes(b.kind)) throw new Problem('Выберите действие для проверки.');
            await lights.test(b.kind); break;
          default: return json(404,{error:'Путь не найден.'});
        }
        return json(200,{ok:true});
      }
      return json(404,{error:'Путь не найден.'});
    } catch (e) { return json(e instanceof Problem ? 400 : 503,{error:message(e)}); }
  });
}
