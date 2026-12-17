// Testa a integração com a Shopee usando um D1 simulado (node:sqlite) e a Open API simulada.
// Executar na pasta web/:  node --test test/
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeShopeeItems, Store, UserError } from '../src/core.js';
import * as SP from '../src/shopee.js';
import worker from '../src/worker.js';

const MIG = fileURLToPath(new URL('../migrations/', import.meta.url));
const HOST = 'https://openplatform.shopee.com.br';
const SHOP = 777;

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

const env = (db) => ({ DB: db, SHOPEE_PARTNER_ID: '2001234', SHOPEE_PARTNER_KEY: 'chave-teste', ERP_USUARIO: 'u', ERP_SENHA: 'p' });
const assinar = (base) => createHmac('sha256', 'chave-teste').update(base).digest('hex');

function mockFetch(orders, sent) {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    sent.push(u);
    const res = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    // Confere a assinatura de toda chamada.
    const p = u.searchParams;
    const base = p.get('partner_id') + u.pathname + p.get('timestamp') + (p.get('access_token') ? p.get('access_token') + p.get('shop_id') : '');
    if (p.get('sign') !== assinar(base)) return res({ error: 'error_sign', message: 'Wrong sign' }, 403);
    if (u.pathname === '/api/v2/auth/access_token/get') {
      const b = JSON.parse(init.body);
      return res({ access_token: 'novo', refresh_token: 'r2', expire_in: 14400, shop_id: b.shop_id, error: '' });
    }
    if (u.pathname === '/api/v2/auth/token/get') return res({ access_token: 'a1', refresh_token: 'r1', expire_in: 14400, error: '' });
    if (u.pathname === '/api/v2/shop/get_shop_info') return res({ error: '', response: undefined, shop_name: 'Senembi', expire_time: 1800000000 });
    if (u.pathname === '/api/v2/order/get_order_detail') {
      const o = orders[p.get('order_sn_list')];
      return res({ error: '', response: { order_list: o ? [o] : [] } });
    }
    if (u.pathname === '/api/v2/order/get_order_list') {
      return res({ error: '', response: { more: false, order_list: Object.values(orders).map((o) => ({ order_sn: o.order_sn, order_status: o.order_status })) } });
    }
    if (u.pathname === '/api/v2/payment/get_escrow_detail') {
      return res({ error: '', response: { order_income: { commission_fee: 3.5, service_fee: 2, seller_transaction_fee: 0.5 } } });
    }
    throw new Error('fetch inesperado: ' + u);
  };
}

async function preparar() {
  const db = d1();
  await SP.garantirTabelas(db);
  const store = new Store(db);
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (16,'products','PRD-00001','Suporte',?)")
    .bind(JSON.stringify({ type: 'Impresso', cost: 10, sale: 30, stock: 5, shopee_items: ['111000111'] })).run();
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (32,'products','PRD-00002','Chaveiro',?)")
    .bind(JSON.stringify({ type: 'Impresso', cost: 2, sale: 8 })).run();
  await db.prepare("INSERT INTO counters VALUES ('products',2)").run();
  await db.prepare("INSERT INTO integracoes VALUES ('shopee_auth',?)").bind(JSON.stringify({
    access_token: 'a', refresh_token: 'r', shop_id: SHOP, expires_at: Date.now() + 3600e3, desde: '2026-01-01T00:00:00Z' })).run();
  return { db, store };
}

const pedido = (sn, status, itens, extra = {}) => ({
  order_sn: sn, order_status: status, create_time: Math.floor(Date.parse('2026-12-10T10:00:00Z') / 1000),
  buyer_username: 'comprador1', total_amount: itens.reduce((t, x) => t + x.model_discounted_price * x.model_quantity_purchased, 0),
  item_list: itens, ...extra,
});

test('normaliza número, variação e links de anúncio da Shopee', () => {
  assert.deepEqual(normalizeShopeeItems('123456789, 123456789:55 https://shopee.com.br/Suporte-i.777.987654321 https://shopee.com.br/product/777/555555'),
    ['123456789', '123456789:55', '987654321', '555555']);
  assert.deepEqual(normalizeShopeeItems(''), []);
  assert.throws(() => normalizeShopeeItems('MLB123'), UserError);
});

test('acha o produto por variação, anúncio e SKU', () => {
  const ps = [{ id: 1, code: 'PRD-00001', shopee_items: ['1'] }, { id: 2, code: 'PRD-00002', shopee_items: ['1:7'] }, { id: 3, code: 'PRD-00003' }];
  assert.equal(SP.acharProduto(ps, { item_id: 1, model_id: 7 }).id, 2);
  assert.equal(SP.acharProduto(ps, { item_id: 1, model_id: 8 }).id, 1);
  assert.equal(SP.acharProduto(ps, { item_id: 9, model_sku: 'prd-00003' }).id, 3);
  assert.equal(SP.acharProduto(ps, { item_id: 9, item_sku: 'PRD-00003', model_sku: '' }).id, 3);
  assert.equal(SP.acharProduto(ps, { item_id: 9 }), null);
});

test('venda paga cria pedido, baixa estoque uma vez só e registra a tarifa', async () => {
  const { db, store } = await preparar();
  const sent = [];
  mockFetch({ '2612100ABCD1': pedido('2612100ABCD1', 'READY_TO_SHIP', [
    { item_id: 111000111, item_name: 'Suporte', model_id: 0, model_quantity_purchased: 2, model_discounted_price: 35 },
    { item_id: 222000222, item_name: 'Chaveiro', model_sku: 'PRD-00002', model_quantity_purchased: 1, model_discounted_price: 9 },
    { item_id: 333000333, item_name: 'Sem vínculo', model_quantity_purchased: 1, model_discounted_price: 5 }]) }, sent);
  const e = env(db);
  const r = await SP.processarVenda(e, db, '2612100ABCD1');
  assert.ok(r.recordId);
  assert.equal((await store.get(16)).stock, 3);
  assert.equal((await store.get(32)).stock, -1);
  const p = await store.get(r.recordId);
  assert.equal(p.payment, 'Pago');
  assert.equal(p.origin, 'Shopee');
  assert.equal(p.charge, 84);
  assert.equal(p.shopee_fee, 6);
  assert.deepEqual(p.items.map((x) => [x.id, x.qty, x.unit_sale]), [[16, 2, 35], [32, 1, 9]]);
  const linha = await db.prepare("SELECT sem_vinculo, tarifa FROM shopee_vendas WHERE order_id='2612100ABCD1'").first();
  assert.match(linha.sem_vinculo, /333000333/);
  assert.equal(linha.tarifa, 6);

  // Push repetido, mudança para SHIPPED e cron: nada muda.
  assert.equal(await SP.processarVenda(e, db, '2612100ABCD1'), null);
  await SP.buscarVendasRecentes(e, db);
  assert.equal((await store.get(16)).stock, 3);
  assert.equal((await store.all('orders')).length, 1);
  assert.ok(sent.every((u) => u.origin === HOST));
});

test('cancelamento devolve o estoque; IN_CANCEL ainda não', async () => {
  const { db, store } = await preparar();
  const orders = { SN600AAAAAA: pedido('SN600AAAAAA', 'READY_TO_SHIP', [{ item_id: 111000111, model_quantity_purchased: 1, model_discounted_price: 30 }]) };
  mockFetch(orders, []);
  const e = env(db);
  const { recordId } = await SP.processarVenda(e, db, 'SN600AAAAAA');
  assert.equal((await store.get(16)).stock, 4);
  orders.SN600AAAAAA = { ...orders.SN600AAAAAA, order_status: 'IN_CANCEL' };
  await SP.processarVenda(e, db, 'SN600AAAAAA');
  assert.equal((await store.get(16)).stock, 4);
  orders.SN600AAAAAA = { ...orders.SN600AAAAAA, order_status: 'CANCELLED' };
  await SP.processarVenda(e, db, 'SN600AAAAAA');
  assert.equal((await store.get(16)).stock, 5);
  assert.equal((await store.get(recordId)).status, 'Cancelado');
  await SP.processarVenda(e, db, 'SN600AAAAAA');
  assert.equal((await store.get(16)).stock, 5);
});

test('ignora pedido anterior à conexão ou ainda não pago', async () => {
  const { db, store } = await preparar();
  const item = [{ item_id: 111000111, model_quantity_purchased: 1, model_discounted_price: 30 }];
  mockFetch({
    VELHO000001: pedido('VELHO000001', 'COMPLETED', item, { create_time: 1700000000 }),
    NAOPAGO0001: pedido('NAOPAGO0001', 'UNPAID', item),
  }, []);
  for (const sn of ['VELHO000001', 'NAOPAGO0001']) assert.equal(await SP.processarVenda(env(db), db, sn), null);
  assert.equal((await store.get(16)).stock, 5);
  const st = await SP.estado(env(db), db, 'https://erp.test');
  assert.deepEqual(st.vendas.map((v) => v.status), ['UNPAID']);
  assert.equal(st.dominio, 'erp.test');
});

test('token vencido é renovado antes de consultar', async () => {
  const { db } = await preparar();
  await db.prepare("UPDATE integracoes SET value=json_set(value,'$.expires_at',0) WHERE key='shopee_auth'").run();
  mockFetch({ X0000000001: pedido('X0000000001', 'UNPAID', []) }, []);
  await SP.processarVenda(env(db), db, 'X0000000001');
  const auth = JSON.parse((await db.prepare("SELECT value FROM integracoes WHERE key='shopee_auth'").first()).value);
  assert.equal(auth.access_token, 'novo');
  assert.equal(auth.refresh_token, 'r2');
  assert.equal(auth.shop_id, SHOP);
  assert.equal(auth.desde, '2026-01-01T00:00:00Z');
});

test('login guarda a loja e mantém o "desde" da mesma loja', async () => {
  const { db } = await preparar();
  mockFetch({}, []);
  await SP.concluirLogin(env(db), db, 'codigo', String(SHOP));
  const auth = JSON.parse((await db.prepare("SELECT value FROM integracoes WHERE key='shopee_auth'").first()).value);
  assert.equal(auth.access_token, 'a1');
  assert.equal(auth.loja, 'Senembi');
  assert.equal(auth.desde, '2026-01-01T00:00:00Z');
});

test('vínculo pela lista move o anúncio entre produtos', async () => {
  const { db, store } = await preparar();
  await SP.vincular(db, '111000111', 32);
  assert.deepEqual((await store.get(16)).shopee_items, []);
  assert.deepEqual((await store.get(32)).shopee_items, ['111000111']);
  await SP.vincular(db, '111000111', null);
  assert.deepEqual((await store.get(32)).shopee_items, []);
});

test('push: só processa com assinatura válida e da loja conectada; responde 200 vazio', async () => {
  const { db, store } = await preparar();
  mockFetch({ PUSH0000001: pedido('PUSH0000001', 'READY_TO_SHIP', [{ item_id: 111000111, model_quantity_purchased: 1, model_discounted_price: 30 }]) }, []);
  const url = 'https://erp.test/shopee/notificacoes';
  const pend = [];
  const ctx = { waitUntil: (p) => pend.push(p) };
  const push = (body, sig) => worker.fetch(new Request(url, { method: 'POST', body, headers: sig ? { Authorization: sig } : {} }), env(db), ctx);
  const corpo = (shop) => JSON.stringify({ code: 3, shop_id: shop, timestamp: 1, data: { ordersn: 'PUSH0000001', status: 'READY_TO_SHIP' } });

  let r = await push(corpo(SHOP), 'assinatura-falsa');
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '');
  r = await push(corpo(999), assinar(`${url}|${corpo(999)}`)); // outra loja
  await Promise.all(pend);
  assert.equal((await store.get(16)).stock, 5);
  r = await push(corpo(SHOP), assinar(`${url}|${corpo(SHOP)}`));
  await Promise.all(pend);
  assert.equal((await store.get(16)).stock, 4);

  // Conectar sem login vai para o login.
  const c = await worker.fetch(new Request('https://erp.test/shopee/conectar'), env(db), ctx);
  assert.equal(c.headers.get('Location'), '/login');
});

test('link de autorização é assinado e volta para /shopee/retorno', async () => {
  const u = new URL(await SP.urlAutorizacao(env(null), 'https://erp.test/shopee/retorno?state=x.y'));
  assert.equal(u.origin + u.pathname, HOST + '/api/v2/shop/auth_partner');
  assert.equal(u.searchParams.get('sign'), assinar('2001234/api/v2/shop/auth_partner' + u.searchParams.get('timestamp')));
  assert.equal(u.searchParams.get('redirect'), 'https://erp.test/shopee/retorno?state=x.y');
});

test('produto salvo pela web guarda os anúncios da Shopee', async () => {
  const { db, store } = await preparar();
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (48,'filaments','PLA-PRE-00001','Preto',?)")
    .bind(JSON.stringify({ material: 'PLA', reel_g: 1000, value: 100, density: 1.24 })).run();
  const id = await store.saveProduct({ name: 'Peça', type: 'Impresso', profit: 30, filament_ids: [48], weight_g: 10,
    print_hours: 1, labor_hours: 0, hour_rate: 0, additional_cost: 0, stock: '7', shopee_items: 'https://shopee.com.br/x-i.1.23456789' }, null);
  assert.deepEqual((await store.get(id)).shopee_items, ['23456789']);
});
