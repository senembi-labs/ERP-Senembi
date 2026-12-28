// Testa a página Digital Products com um D1 simulado (node:sqlite) e as APIs do Google simuladas.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as G from '../src/google.js';
import worker from '../src/worker.js';

function d1() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('CREATE TABLE integracoes (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), first: async () => raw.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => raw.prepare(sql).run(...args) });
  return { prepare: (sql) => stmt(sql) };
}
const AGORA = new Date('2026-12-28T15:00:00Z');
const env = (db) => ({ DB: db, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs', ERP_USUARIO: 'u', ERP_SENHA: 'p' });
const E = 'https://www.googleapis.com/auth/';
const TODOS = ['admob.readonly', 'youtube.readonly', 'yt-analytics.readonly', 'yt-analytics-monetary.readonly'].map((x) => E + x).join(' ');
const linha = (dims, ganho, imp, cli) => ({ row: { dimensionValues: dims, metricValues: { ESTIMATED_EARNINGS: { microsValue: String(ganho * 1e6) },
  IMPRESSIONS: { integerValue: String(imp) }, CLICKS: { integerValue: String(cli) } } } });

// Respostas no formato dos documentos de descoberta das APIs (admob v1, youtubeAnalytics v2, youtube v3).
function mock({ monetizado = true, token = {}, tokenStatus = 200 } = {}) {
  const chamadas = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    chamadas.push({ u, init });
    const res = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
    const tab = (nomes, rows) => res({ columnHeaders: nomes.map((name) => ({ name })), rows });
    if (u.host === 'oauth2.googleapis.com') return res({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: TODOS, ...token }, tokenStatus);
    if (u.pathname === '/v1/accounts') return res({ account: [{ name: 'accounts/pub-1', publisherId: 'pub-1', currencyCode: 'USD' }] });
    if (u.pathname === '/v1/accounts/pub-1/networkReport:generate') {
      const { dimensions } = JSON.parse(init.body).reportSpec;
      const rows = dimensions[0] === 'DATE'
        ? [linha({ DATE: { value: '20261110' } }, 2, 1000, 5), linha({ DATE: { value: '20261201' } }, 1.5, 500, 3), linha({ DATE: { value: '20261227' } }, 0.75, 250, 1)]
        : [linha({ MONTH: { value: '202611' }, APP: { value: 'a~1', displayLabel: '3Drawn' } }, 2, 1000, 5),
          linha({ MONTH: { value: '202612' }, APP: { value: 'a~1', displayLabel: '3Drawn' } }, 0.25, 250, 1),
          linha({ MONTH: { value: '202612' }, APP: { value: 'a~2', displayLabel: 'Pizza 3D' } }, 2, 500, 3)];
      return res([{ header: {} }, ...rows, { footer: { matchingRowCount: '3' } }]);
    }
    if (u.pathname === '/youtube/v3/channels') return res({ items: [{ id: 'UC1', snippet: { title: 'Canal' }, statistics: { subscriberCount: '1234' } }] });
    if (u.pathname === '/youtube/v3/videos') return res({ items: [{ id: 'v1', snippet: { title: 'Vídeo 1' } }] });
    if (u.pathname === '/v2/reports') {
      const q = u.searchParams;
      if (q.get('metrics') === 'estimatedRevenue') {
        return monetizado ? tab(['day', 'estimatedRevenue'], [['2026-11-30', 4], ['2026-12-20', 10.5]]) : res({ error: { message: 'Forbidden' } }, 403);
      }
      if (q.get('dimensions') === 'video') return tab(q.get('metrics').split(',').reduce((l, m) => [...l, m], ['video']), [['v1', 90, 120, 3.25], ['v2', 10, 5, 0]]);
      return tab(['day', 'views', 'estimatedMinutesWatched', 'subscribersGained', 'subscribersLost'], [['2026-11-30', 40, 60, 1, 0], ['2026-12-20', 60, 100, 5, 2]]);
    }
    throw new Error('fetch inesperado: ' + u);
  };
  return chamadas;
}

test('AdMob: soma por mês e por app, em reais', async () => {
  const db = d1();
  const chamadas = mock();
  await G.concluirLogin(env(db), db, 'admob', 'c', 'https://erp.senembi.com');
  await G.atualizar(env(db), db, 'admob', AGORA);
  const st = await G.estado(env(db), db, 'https://erp.senembi.com', AGORA);
  const a = st.servicos.admob;
  assert.deepEqual(a.mes, { valor: 2.25, impressoes: 750, cliques: 4 });
  assert.equal(a.anterior.valor, 2);
  assert.equal(a.doze.valor, 4.25);
  assert.deepEqual(a.apps.map((x) => [x.nome, x.mes, x.doze, x.ecpm]), [['Pizza 3D', 2, 2, 4], ['3Drawn', 0.25, 2.25, 1]]);
  assert.deepEqual(st.meses.slice(-2).map((m) => [m.chave, m.admob, m.youtube]), [['2026-11', 2, 0], ['2026-12', 2.25, 0]]);
  const spec = JSON.parse(chamadas.find((c) => c.u.pathname.endsWith(':generate')).init.body).reportSpec;
  assert.equal(spec.localizationSettings.currencyCode, 'BRL');
  assert.deepEqual(spec.dateRange, { startDate: { year: 2026, month: 1, day: 1 }, endDate: { year: 2026, month: 12, day: 28 } });
  assert.ok(!JSON.stringify(st).includes('"rt"')); // tokens nunca vão para a página
});

test('YouTube monetizado: receita, visualizações, inscritos e vídeos', async () => {
  const db = d1();
  const chamadas = mock();
  await G.concluirLogin(env(db), db, 'youtube', 'c', 'https://erp.senembi.com');
  await G.atualizar(env(db), db, 'youtube', AGORA);
  const y = (await G.estado(env(db), db, 'https://erp.senembi.com', AGORA)).servicos.youtube;
  assert.equal(y.monetizado, true);
  assert.equal(y.mes.valor, 10.5);
  assert.equal(y.anterior.valor, 4);
  assert.deepEqual(y.dias28, { valor: 10.5, views: 60, minutos: 100, inscritos: 3 }); // 01/12 a 28/12
  assert.equal(y.conta.inscritos, 1234);
  assert.deepEqual(y.videos[0], { id: 'v1', titulo: 'Vídeo 1', views: 90, minutos: 120, valor: 3.25 });
  assert.ok(chamadas.filter((c) => c.u.pathname === '/v2/reports').every((c) => c.u.searchParams.get('currency') === 'BRL'));
});

test('YouTube sem monetização: mantém visualizações e não inventa receita', async () => {
  const db = d1();
  mock({ monetizado: false });
  await G.concluirLogin(env(db), db, 'youtube', 'c', 'https://erp.senembi.com');
  await G.atualizar(env(db), db, 'youtube', AGORA);
  const y = (await G.estado(env(db), db, 'https://erp.senembi.com', AGORA)).servicos.youtube;
  assert.equal(y.monetizado, false);
  assert.equal(y.mes.views, 60);
  assert.equal(y.videos[0].valor, null);
});

test('permissão desmarcada na tela do Google é recusada e nada é gravado', async () => {
  const db = d1();
  mock({ token: { scope: E + 'youtube.readonly' } });
  await assert.rejects(G.concluirLogin(env(db), db, 'youtube', 'c', 'https://erp.senembi.com'), /permissões/);
  assert.equal((await G.estado(env(db), db, 'https://erp.senembi.com', AGORA)).servicos.youtube.conectado, false);
});

test('autorização cancelada: avisa, mantém os últimos números e o cron para de tentar', async () => {
  const db = d1();
  mock();
  await G.concluirLogin(env(db), db, 'admob', 'c', 'https://erp.senembi.com');
  await G.atualizar(env(db), db, 'admob', AGORA);
  const auth = JSON.parse((await db.prepare("SELECT value FROM integracoes WHERE key='google_admob'").first()).value);
  await db.prepare("UPDATE integracoes SET value=? WHERE key='google_admob'").bind(JSON.stringify({ ...auth, expires_at: 0 })).run();
  mock({ token: { access_token: undefined, error: 'invalid_grant' }, tokenStatus: 400 });
  await assert.rejects(G.atualizar(env(db), db, 'admob', AGORA));
  const a = (await G.estado(env(db), db, 'https://erp.senembi.com', AGORA)).servicos.admob;
  assert.equal(a.revogada, true);
  assert.equal(a.mes.valor, 2.25);
  assert.match(a.erro, /invalid_grant/);
  const chamadas = mock();
  await G.atualizarVencidos(env(db), db, new Date(AGORA.getTime() + 86400000));
  assert.equal(chamadas.length, 0);
});

test('cron consulta no máximo a cada 3 horas', async () => {
  const db = d1();
  mock();
  await G.concluirLogin(env(db), db, 'admob', 'c', 'https://erp.senembi.com');
  await G.atualizarVencidos(env(db), db, AGORA);
  let chamadas = mock();
  await G.atualizarVencidos(env(db), db, new Date(AGORA.getTime() + 30 * 60000));
  assert.equal(chamadas.length, 0);
  chamadas = mock();
  await G.atualizarVencidos(env(db), db, new Date(AGORA.getTime() + 3 * 3600000));
  assert.ok(chamadas.length > 0);
});

test('período começa na virada do mês do Pacífico', () => {
  assert.deepEqual([G.periodo(new Date('2027-01-01T05:00:00Z'))].map((p) => [p.inicio, p.fim])[0], ['2026-01-01', '2026-12-31']);
});

test('rotas: exigem login, state assinado e concluem a conexão', async () => {
  const db = d1();
  mock();
  const e = env(db);
  const ctx = { waitUntil() {} };
  const pedir = (caminho, init) => worker.fetch(new Request('https://erp.senembi.com' + caminho, init), e, ctx);
  assert.equal((await pedir('/google/conectar/admob')).headers.get('Location'), '/login');
  assert.equal((await pedir('/api/digital/estado')).status, 401);
  const priv = await pedir('/privacidade'); // pública: o Google precisa abrir sem login
  assert.equal(priv.status, 200);
  assert.match(await priv.text(), /Política de Privacidade/);
  const login = await pedir('/login', { method: 'POST', body: new URLSearchParams({ username: 'u', password: 'p' }) });
  const headers = { Cookie: login.headers.get('Set-Cookie').split(';')[0] };
  const ida = new URL((await pedir('/google/conectar/youtube', { headers })).headers.get('Location'));
  assert.equal(ida.searchParams.get('redirect_uri'), 'https://erp.senembi.com/google/retorno');
  assert.equal(ida.searchParams.get('access_type'), 'offline');
  const state = ida.searchParams.get('state');
  // O serviço faz parte da assinatura: trocar youtube por admob invalida o retorno.
  assert.equal((await pedir(`/google/retorno?code=c&state=${state.replace('youtube', 'admob')}`, { headers })).status, 400);
  assert.equal((await pedir(`/google/retorno?code=c&state=${state}`, { headers })).headers.get('Location'), '/#digital');
  const st = await (await pedir('/api/digital/estado', { headers })).json();
  assert.equal(st.servicos.youtube.conectado, true);
  assert.equal(st.servicos.admob.conectado, false);
  assert.equal((await pedir('/api/digital/outro/atualizar', { method: 'POST', headers })).status, 404);
  assert.equal((await pedir('/api/digital/youtube/desconectar', { method: 'POST', headers })).status, 200);
  assert.equal((await (await pedir('/api/digital/estado', { headers })).json()).servicos.youtube.conectado, false);
});
