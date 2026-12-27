// Testa a integração com o TikTok Shop usando um D1 simulado (node:sqlite) e a Partner API simulada.
// Executar na pasta web/:  node --test test/
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeTiktokItems, Store, UserError } from '../src/core.js';
import * as TT from '../src/tiktok.js';
import worker from '../src/worker.js';

const MIG = fileURLToPath(new URL('../migrations/', import.meta.url));
const SHOP = '7490000000000000777';
const PROD = '1729400000000000111';

function d1() {
  const raw = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIG).sort()) raw.exec(readFileSync(MIG + f, 'utf8'));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => raw.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...args) }),
    run: async () => raw.prepare(sql).run(...args),
    _run: () => raw.prepare(sql).all(...args),
  });
  return {
    raw,
    prepare: (sql) => stmt(sql),
    batch: async (list) => {
      raw.exec('BEGIN');
      try { const out = list.map((s) => ({ results: s._run() })); raw.exec('COMMIT'); return out; }
      catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
  };
}

const env = (db) => ({ DB: db, TIKTOK_APP_KEY: 'chave', TIKTOK_APP_SECRET: 'segredo', TIKTOK_SERVICE_ID: '7001', ERP_USUARIO: 'u', ERP_SENHA: 'p' });
const hmac = (base, k = 'segredo') => createHmac('sha256', k).update(base).digest('hex');
const seg = (iso) => Math.floor(Date.parse(iso) / 1000);

function mockFetch(orders, { repasse = {}, sent = [], tokenOk = true } = {}) {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    sent.push(u);
    const p = u.searchParams;
    const res = (data, code = 0, message = 'Success') => new Response(JSON.stringify({ code, message, data }), { headers: { 'content-type': 'application/json' } });
    if (u.host === 'auth.tiktok-shops.com') {
      if (!tokenOk) return res(null, 36004004, 'refresh token is invalid');
      const novo = u.pathname.endsWith('/get');
      assert.equal(p.get('grant_type'), novo ? 'authorized_code' : 'refresh_token');
      return res({ access_token: novo ? 'a1' : 'novo', refresh_token: novo ? 'r1' : 'r2', seller_name: 'Senembi',
        access_token_expire_in: seg(new Date().toISOString()) + 604800, refresh_token_expire_in: 4818450857 });
    }
    assert.equal(u.host, 'open-api.tiktokglobalshop.com');
    // Confere a assinatura de toda chamada, refeita a partir da URL recebida.
    const base = [...p].filter(([k]) => k !== 'sign').sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => k + v).join('');
    if (p.get('sign') !== hmac(`segredo${u.pathname}${base}${init.body || ''}segredo`)) return res(null, 106001, 'Invalid sign');
    assert.ok(init.headers['x-tts-access-token']);
    if (u.pathname === '/authorization/202309/shops') {
      return res({ shops: [{ id: '1', region: 'US', cipher: 'x', name: 'Outra' }, { id: SHOP, region: 'BR', cipher: 'cifra', name: 'Senembi' }] });
    }
    assert.equal(p.get('shop_cipher'), 'cifra');
    if (u.pathname === '/order/202309/orders') return res({ orders: [orders[p.get('ids')]].filter(Boolean) });
    if (u.pathname === '/order/202309/orders/search') {
      assert.equal(init.method, 'POST');
      // Duas páginas: a segunda só vem com o page_token (com "=" e "/", que exercitam a assinatura).
      const lista = Object.values(orders);
      return p.get('page_token') === 'cGFn/Mg==' ? res({ orders: lista.slice(1) }) : res({ orders: lista.slice(0, 1), next_page_token: lista.length > 1 ? 'cGFn/Mg==' : '' });
    }
    const f = u.pathname.match(/^\/finance\/202501\/orders\/(\d+)\/statement_transactions$/);
    if (f) return res(repasse[f[1]] || {});
    throw new Error('fetch inesperado: ' + u);
  };
}

async function preparar(auth = {}) {
  const db = d1();
  await TT.garantirTabelas(db);
  const store = new Store(db);
  const ins = (id, code, name, extra) => db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (?,'products',?,?,?)")
    .bind(id, code, name, JSON.stringify({ type: 'Impresso', cost: 10, sale: 30, ...extra })).run();
  await ins(16, 'PRD-00001', 'Suporte', { stock: 5, tiktok_items: [PROD] });
  await ins(32, 'PRD-00002', 'Chaveiro', {});
  await db.prepare("INSERT INTO counters VALUES ('products',2)").run();
  await db.prepare("INSERT INTO integracoes VALUES ('tiktok_auth',?)").bind(JSON.stringify({ access_token: 'a', refresh_token: 'r',
    shop_id: SHOP, cipher: 'cifra', loja: 'Senembi', expires_at: Date.now() + 5 * 86400e3, desde: '2026-01-01T00:00:00.000Z', ...auth })).run();
  return { db, store };
}
const lerAuth = async (db) => JSON.parse((await db.prepare("SELECT value FROM integracoes WHERE key='tiktok_auth'").first()).value);

const un = (product_id, sale_price, extra = {}) => ({ product_id, sku_id: '55', product_name: 'Item', sku_name: 'Default', sale_price: String(sale_price), ...extra });
const pedido = (id, status, line_items, extra = {}) => ({ id, status, create_time: seg('2026-12-10T10:00:00Z'), buyer_nickname: 'comprador1',
  payment: { currency: 'BRL', total_amount: String(line_items.reduce((t, x) => t + Number(x.sale_price), 0)) }, line_items, ...extra });

test('normaliza número, variação e links do TikTok Shop', () => {
  assert.deepEqual(normalizeTiktokItems(`${PROD}, ${PROD}:55 https://shop.tiktok.com/view/product/1729400000000000222?region=BR https://www.tiktok.com/shop/pdp/suporte-3d/1729400000000000333`),
    [PROD, `${PROD}:55`, '1729400000000000222', '1729400000000000333']);
  assert.deepEqual(normalizeTiktokItems(undefined), []);
  assert.throws(() => normalizeTiktokItems('MLB123'), UserError);
});

test('acha o produto por variação, número e Seller SKU', () => {
  const ps = [{ id: 1, code: 'PRD-00001', tiktok_items: ['1'] }, { id: 2, code: 'PRD-00002', tiktok_items: ['1:7'] }, { id: 3, code: 'PRD-00003' }];
  assert.equal(TT.acharProduto(ps, { product_id: '1', sku_id: '7' }).id, 2);
  assert.equal(TT.acharProduto(ps, { product_id: '1', sku_id: '8' }).id, 1);
  assert.equal(TT.acharProduto(ps, { product_id: '9', sku_id: '8', seller_sku: 'prd-00003' }).id, 3);
  assert.equal(TT.acharProduto(ps, { product_id: '9', sku_id: '8' }), null);
});

test('venda liberada cria pedido, soma as unidades e baixa o estoque uma vez só', async () => {
  const { db, store } = await preparar();
  const id = '576000000000000001';
  mockFetch({ [id]: pedido(id, 'AWAITING_SHIPMENT', [un(PROD, 35), un(PROD, 35), un(PROD, 35, { display_status: 'CANCELLED' }),
    un('1729400000000000222', 9, { seller_sku: 'PRD-00002', product_name: 'Chaveiro', sku_name: 'Azul' }), un('1729400000000000333', 5)]) });
  const e = env(db);
  const r = await TT.processarVenda(e, db, id);
  assert.equal((await store.get(16)).stock, 3);
  assert.equal((await store.get(32)).stock, -1);
  const p = await store.get(r.recordId);
  assert.equal(p.origin, 'TikTok Shop');
  assert.equal(p.payment, 'Pago');
  assert.deepEqual(p.items.map((x) => [x.id, x.qty, x.unit_sale]), [[16, 2, 35], [32, 1, 9]]);
  const v = (await TT.estado(e, db, 'https://erp.test')).vendas[0];
  assert.match(v.sem_vinculo, /1729400000000000333/);
  assert.equal(v.resumo, '2× Item, 1× Chaveiro · Azul, 1× Item');
  assert.equal(await TT.processarVenda(e, db, id), null);
  await TT.buscarVendasRecentes(e, db);
  assert.equal((await store.get(16)).stock, 3);
  assert.equal((await store.all('orders')).length, 1);
});

test('ON_HOLD espera; cancelamento devolve o estoque uma vez', async () => {
  const { db, store } = await preparar();
  const id = '576000000000000002';
  const orders = { [id]: pedido(id, 'ON_HOLD', [un(PROD, 30)]) };
  mockFetch(orders);
  const passo = async (status) => { orders[id].status = status; return TT.processarVenda(env(db), db, id); };
  await passo('ON_HOLD');
  assert.equal((await store.get(16)).stock, 5);
  const { recordId } = await passo('AWAITING_SHIPMENT');
  assert.equal((await store.get(16)).stock, 4);
  await passo('CANCELLED');
  await passo('CANCELLED');
  assert.equal((await store.get(16)).stock, 5);
  assert.equal((await store.get(recordId)).status, 'Cancelado');
});

test('busca pagina, ignora venda anterior à conexão e usa o repasse como valor recebido', async () => {
  const { db, store } = await preparar();
  const [a, b, velho] = ['576000000000000003', '576000000000000004', '576000000000000005'];
  const agora = seg(new Date().toISOString());
  const orders = { [a]: pedido(a, 'COMPLETED', [un(PROD, 30)], { create_time: agora }), [b]: pedido(b, 'AWAITING_SHIPMENT', [un(PROD, 40)], { create_time: agora }),
    [velho]: pedido(velho, 'COMPLETED', [un(PROD, 30)], { create_time: 1700000000 }) };
  const sent = [];
  mockFetch(orders, { repasse: { [a]: { settlement_amount: '22.50' } }, sent });
  assert.deepEqual(await TT.buscarVendasRecentes(env(db), db), { revisadas: 3, novas: 2 });
  assert.equal((await store.get(16)).stock, 3);
  const st = await TT.estado(env(db), db, 'https://erp.test');
  assert.deepEqual(Object.fromEntries(st.vendas.map((v) => [v.order_id, v.liquido])), { [a]: 22.5, [b]: null });
  assert.equal(st.faturamento_12m.total, 62.5);
  const financeiro = () => sent.filter((u) => u.pathname.startsWith('/finance')).length;
  await TT.buscarVendasRecentes(env(db), db);
  assert.equal(financeiro(), 1);
});

test('token perto de vencer é renovado; recusa só derruba a conexão depois de vencido', async () => {
  const id = '576000000000000006';
  const o = { [id]: pedido(id, 'UNPAID', []) };
  let { db } = await preparar({ expires_at: Date.now() + 3600e3 });
  mockFetch(o);
  await TT.processarVenda(env(db), db, id);
  let auth = await lerAuth(db);
  assert.deepEqual([auth.access_token, auth.refresh_token, auth.cipher], ['novo', 'r2', 'cifra']);
  assert.ok(Math.abs(auth.expires_at - Date.now() - 7 * 86400e3) < 5000);

  ({ db } = await preparar({ expires_at: Date.now() + 3600e3 }));
  mockFetch(o, { tokenOk: false });
  await TT.processarVenda(env(db), db, id);
  assert.equal((await TT.estado(env(db), db, 'https://erp.test')).conta.revogada, false);

  ({ db } = await preparar({ expires_at: 1 }));
  await assert.rejects(TT.processarVenda(env(db), db, id), /recusou o token/);
  assert.equal((await TT.estado(env(db), db, 'https://erp.test')).conta.revogada, true);
});

test('conexão completa pelo navegador: state assinado, loja do Brasil e "desde" preservado', async () => {
  const { db } = await preparar();
  mockFetch({});
  const e = env(db);
  const ctx = { waitUntil() {} };
  const ir = (path, cookie) => worker.fetch(new Request('https://erp.test' + path, { headers: cookie ? { Cookie: cookie } : {} }), e, ctx);
  assert.equal((await ir('/tiktok/conectar')).headers.get('Location'), '/login');
  const login = await worker.fetch(new Request('https://erp.test/login', { method: 'POST', body: new URLSearchParams({ username: 'u', password: 'p' }) }), e, ctx);
  const cookie = login.headers.get('Set-Cookie').split(';')[0];
  const link = new URL((await ir('/tiktok/conectar', cookie)).headers.get('Location'));
  assert.equal(link.origin + link.pathname, 'https://services.tiktokshop.com/open/authorize');
  assert.equal(link.searchParams.get('service_id'), '7001');
  assert.equal((await ir('/tiktok/retorno?code=c&state=1.falso', cookie)).status, 400);
  const volta = await ir(`/tiktok/retorno?code=c&state=${encodeURIComponent(link.searchParams.get('state'))}`, cookie);
  assert.equal(volta.headers.get('Location'), '/#vendas');
  const auth = await lerAuth(db);
  assert.deepEqual([auth.access_token, auth.shop_id, auth.cipher, auth.desde], ['a1', SHOP, 'cifra', '2026-01-01T00:00:00.000Z']);
  const st = await (await ir('/api/tiktok/estado', cookie)).json();
  assert.equal(st.retorno, 'https://erp.test/tiktok/retorno');
});

test('webhook: só processa com assinatura válida e da loja conectada', async () => {
  const { db, store } = await preparar();
  const id = '576000000000000007';
  mockFetch({ [id]: pedido(id, 'AWAITING_SHIPMENT', [un(PROD, 30)]) });
  const pend = [];
  const enviar = async (shop_id, sig) => {
    const body = JSON.stringify({ type: 1, tts_notification_id: '1', shop_id, timestamp: 1, data: { order_id: id, order_status: 'AWAITING_SHIPMENT', update_time: 1 } });
    const r = await worker.fetch(new Request('https://erp.test/tiktok/notificacoes', { method: 'POST', body,
      headers: { Authorization: sig || hmac('chave' + body) } }), env(db), { waitUntil: (p) => pend.push(p) });
    assert.equal(r.status, 200);
    await Promise.all(pend);
    return (await store.get(16)).stock;
  };
  assert.equal(await enviar(SHOP, 'falsa'), 5);
  assert.equal(await enviar('999'), 5);
  assert.equal(await enviar(SHOP), 4);
});
