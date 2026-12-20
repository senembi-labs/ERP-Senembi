// Testa a integração com o Mercado Livre usando um D1 simulado (node:sqlite) e a API do ML simulada.
// Executar na pasta web/:  node --test test/
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeMlItems, Store, UserError } from '../src/core.js';
import * as ML from '../src/mercadolivre.js';
import worker from '../src/worker.js';

const MIG = fileURLToPath(new URL('../migrations/', import.meta.url));

// Interface mínima do D1 sobre o SQLite do Node.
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

const env = (db) => ({ DB: db, ML_APP_ID: '123', ML_CLIENT_SECRET: 's', ERP_USUARIO: 'u', ERP_SENHA: 'p' });
const SELLER = 999;

function mockFetch(orders, sent) {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const res = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    sent.push(u); // toda chamada externa fica registrada: nada pode ir para fora da API do ML
    if (u.endsWith('/oauth/token')) return res({ access_token: 'novo', refresh_token: 'r2', expires_in: 21600, user_id: SELLER });
    const m = u.match(/\/orders\/(\d+)$/);
    if (m) return orders[m[1]] ? res(orders[m[1]]) : res({ message: 'not found' }, 404);
    const co = u.match(/\/shipments\/(\d+)\/costs$/);
    if (co) return res({ receiver: { cost: 0 }, senders: [{ user_id: SELLER, cost: co[1] === '1' ? 6.5 : 0 }] });
    const sh = u.match(/\/shipments\/(\d+)$/);
    if (sh) return res({ id: Number(sh[1]), status: sh[1] === '1' ? 'shipped' : 'ready_to_ship' });
    if (u.includes('/orders/search')) return res({ results: Object.values(orders), paging: { total: Object.keys(orders).length } });
    throw new Error('fetch inesperado: ' + u);
  };
}

async function preparar() {
  const db = d1();
  await ML.garantirTabelas(db);
  const store = new Store(db);
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (16,'products','PRD-00001','Suporte',?)")
    .bind(JSON.stringify({ type: 'Impresso', cost: 10, sale: 30, stock: 5, ml_items: ['MLB1110001'] })).run();
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (32,'products','PRD-00002','Chaveiro',?)")
    .bind(JSON.stringify({ type: 'Impresso', cost: 2, sale: 8 })).run();
  await db.prepare("INSERT INTO counters VALUES ('products',2)").run();
  await db.prepare("INSERT INTO integracoes VALUES ('ml_auth',?)").bind(JSON.stringify({
    access_token: 'a', refresh_token: 'r', user_id: SELLER, expires_at: Date.now() + 3600e3, desde: '2026-01-01T00:00:00Z' })).run();
  return { db, store };
}

const venda = (id, status, itens, extra = {}) => ({
  id, status, date_created: '2026-12-03T10:00:00.000-03:00', total_amount: itens.reduce((t, x) => t + x.unit_price * x.quantity, 0),
  seller: { id: SELLER }, buyer: { nickname: 'COMPRADOR1' }, order_items: itens, ...extra,
});

test('normaliza códigos e links de anúncio', () => {
  assert.deepEqual(normalizeMlItems('MLB-1234567, mlb7654321:55 https://produto.mercadolivre.com.br/MLB-1234567-suporte'),
    ['MLB1234567', 'MLB7654321:55']);
  assert.deepEqual(normalizeMlItems(''), []);
  assert.throws(() => normalizeMlItems('abc'), UserError);
});

test('acha o produto por variação, anúncio e SKU', () => {
  const ps = [{ id: 1, code: 'PRD-00001', ml_items: ['MLB1'] }, { id: 2, code: 'PRD-00002', ml_items: ['MLB1:7'] }, { id: 3, code: 'PRD-00003' }];
  assert.equal(ML.acharProduto(ps, { id: 'MLB1', variation_id: 7 }).id, 2);
  assert.equal(ML.acharProduto(ps, { id: 'MLB1', variation_id: 8 }).id, 1);
  assert.equal(ML.acharProduto(ps, { id: 'MLB9', seller_sku: 'prd-00003' }).id, 3);
  assert.equal(ML.acharProduto(ps, { id: 'MLB9' }), null);
});

test('venda paga cria pedido, baixa estoque uma vez só', async () => {
  const { db, store } = await preparar();
  const sent = [];
  mockFetch({ 500: venda(500, 'paid', [
    { item: { id: 'MLB1110001', title: 'Suporte' }, quantity: 2, unit_price: 35, sale_fee: 4.2 },
    { item: { id: 'MLB2220002', title: 'Chaveiro', seller_sku: 'PRD-00002' }, quantity: 1, unit_price: 9 },
    { item: { id: 'MLB3330003', title: 'Sem vínculo' }, quantity: 1, unit_price: 5 }]) }, sent);
  const e = env(db);
  const r = await ML.processarVenda(e, db, '500');
  assert.ok(r.recordId);
  assert.equal((await store.get(16)).stock, 3);
  assert.equal((await store.get(32)).stock, -1);
  const pedido = await store.get(r.recordId);
  assert.equal(pedido.kind, 'orders');
  assert.equal(pedido.payment, 'Pago');
  assert.equal(pedido.charge, 84); // total pago no ML, inclusive o item sem vínculo
  assert.deepEqual(pedido.items.map((x) => [x.id, x.qty, x.unit_sale]), [[16, 2, 35], [32, 1, 9]]);
  assert.equal(pedido.ml_fee, 8.4); // tarifa por unidade × 2
  const linha = await db.prepare("SELECT sem_vinculo FROM ml_vendas WHERE order_id='500'").first();
  assert.match(linha.sem_vinculo, /MLB3330003/);

  // Notificação repetida e cron: nada muda.
  assert.equal(await ML.processarVenda(e, db, '500'), null);
  await ML.buscarVendasRecentes(e, db);
  assert.equal((await store.get(16)).stock, 3);
  assert.equal((await store.all('orders')).length, 1);
  assert.ok(sent.every((u) => u.startsWith('https://api.mercadolibre.com/')));
});

test('cancelamento devolve o estoque e cancela o pedido', async () => {
  const { db, store } = await preparar();
  const sent = [];
  const orders = { 600: venda(600, 'paid', [{ item: { id: 'MLB1110001', title: 'Suporte' }, quantity: 1, unit_price: 30 }]) };
  mockFetch(orders, sent);
  const e = env(db);
  const { recordId } = await ML.processarVenda(e, db, '600');
  assert.equal((await store.get(16)).stock, 4);
  orders[600] = { ...orders[600], status: 'cancelled' };
  await ML.processarVenda(e, db, '600');
  assert.equal((await store.get(16)).stock, 5);
  assert.equal((await store.get(recordId)).status, 'Cancelado');
  await ML.processarVenda(e, db, '600');
  assert.equal((await store.get(16)).stock, 5);
  assert.ok(sent.every((u) => u.startsWith('https://api.mercadolibre.com/')));
});

test('ignora venda de outro vendedor, anterior à conexão ou ainda não paga', async () => {
  const { db, store } = await preparar();
  const sent = [];
  const item = [{ item: { id: 'MLB1110001' }, quantity: 1, unit_price: 30 }];
  mockFetch({
    1: venda(1, 'paid', item, { seller: { id: 1 } }),
    2: venda(2, 'paid', item, { date_created: '2025-12-01T10:00:00Z' }),
    3: venda(3, 'payment_required', item),
  }, sent);
  for (const id of ['1', '2', '3']) assert.equal(await ML.processarVenda(env(db), db, id), null);
  assert.equal((await store.get(16)).stock, 5);
  assert.ok(sent.every((u) => u.startsWith('https://api.mercadolibre.com/')));
  const st = await ML.estado(env(db), db, 'https://x');
  // A venda antiga aparece só para consulta, sem baixa de estoque.
  assert.deepEqual(st.vendas.map((v) => v.status).sort(), ['paid', 'payment_required']);
  assert.ok(st.vendas.every((v) => !v.record_id && !v.baixado));
});

test('importa o histórico antes da ligação uma vez, só para a lista', async () => {
  const { db, store } = await preparar();
  const sent = [];
  const item = [{ item: { id: 'MLB1110001', title: 'Suporte' }, quantity: 1, unit_price: 30 }];
  mockFetch({ 10: venda(10, 'paid', item, { date_created: '2025-12-20T10:00:00Z' }),
    11: venda(11, 'paid', item, { date_created: '2025-12-21T10:00:00Z' }) }, sent);
  assert.equal(await ML.importarHistorico(env(db), db), 2);
  assert.equal(await ML.importarHistorico(env(db), db), 0); // só uma vez
  assert.equal((await store.get(16)).stock, 5);
  assert.equal((await store.all('orders')).length, 0);
  const st = await ML.estado(env(db), db, 'https://x');
  assert.equal(st.vendas.length, 2);
});

test('endereço workers.dev manda o navegador para o domínio oficial', async () => {
  const { db } = await preparar();
  const ctx = { waitUntil: () => {} };
  const r = await worker.fetch(new Request('https://erp-senembi.x.workers.dev/ml/conectar?a=1'), env(db), ctx);
  assert.equal(r.status, 301);
  assert.equal(r.headers.get('Location'), 'https://erp.senembi.com/ml/conectar?a=1');
  const api = await worker.fetch(new Request('https://erp-senembi.x.workers.dev/api/estado'), env(db), ctx);
  assert.equal(api.status, 401);
});

test('guarda a situação do envio', async () => {
  const { db } = await preparar();
  const item = [{ item: { id: 'MLB1110001' }, quantity: 1, unit_price: 30 }];
  const orders = { 20: venda(20, 'paid', item, { shipping: { id: 1 } }), 21: venda(21, 'paid', item, { shipping: { id: 2 } }),
    22: venda(22, 'paid', item, { tags: ['paid', 'delivered'], shipping: { id: 3 } }) };
  mockFetch(orders, []);
  for (const id of ['20', '21', '22']) await ML.processarVenda(env(db), db, id);
  const env_ = Object.fromEntries((await db.prepare('SELECT order_id, envio FROM ml_vendas').all()).results.map((r) => [r.order_id, r.envio]));
  assert.deepEqual(env_, { 20: 'enviado', 21: 'pendente', 22: 'entregue' });
});

test('token vencido é renovado antes de consultar', async () => {
  const { db } = await preparar();
  await db.prepare("UPDATE integracoes SET value=json_set(value,'$.expires_at',0) WHERE key='ml_auth'").run();
  mockFetch({ 7: venda(7, 'payment_required', []) }, []);
  await ML.processarVenda(env(db), db, '7');
  const auth = JSON.parse((await db.prepare("SELECT value FROM integracoes WHERE key='ml_auth'").first()).value);
  assert.equal(auth.access_token, 'novo');
  assert.equal(auth.refresh_token, 'r2');
  assert.equal(auth.desde, '2026-01-01T00:00:00Z');
});

test('vínculo pela lista move o anúncio entre produtos', async () => {
  const { db, store } = await preparar();
  await ML.vincular(db, 'MLB1110001', 32);
  assert.deepEqual((await store.get(16)).ml_items, []);
  assert.deepEqual((await store.get(32)).ml_items, ['MLB1110001']);
  await ML.vincular(db, 'MLB1110001', null);
  assert.deepEqual((await store.get(32)).ml_items, []);
});

test('rota de notificação responde na hora e processa depois', async () => {
  const { db, store } = await preparar();
  mockFetch({ 800: venda(800, 'paid', [{ item: { id: 'MLB1110001' }, quantity: 1, unit_price: 30 }]) }, []);
  const pend = [];
  const ctx = { waitUntil: (p) => pend.push(p) };
  const notif = (body) => worker.fetch(new Request('https://erp.test/ml/notificacoes', { method: 'POST', body: JSON.stringify(body) }), env(db), ctx);
  assert.equal((await notif({ topic: 'orders_v2', resource: '/orders/800', application_id: 999 })).status, 200);
  assert.equal(pend.length, 0); // outro app: ignora
  assert.equal((await notif({ topic: 'orders_v2', resource: '/orders/800', application_id: 123, user_id: SELLER })).status, 200);
  await Promise.all(pend);
  assert.equal((await store.get(16)).stock, 4);
  // Conectar sem login vai para o login.
  const r = await worker.fetch(new Request('https://erp.test/ml/conectar'), env(db), ctx);
  assert.equal(r.headers.get('Location'), '/login');
});

test('produto salvo pela web guarda estoque e anúncios', async () => {
  const { db, store } = await preparar();
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (48,'filaments','PLA-PRE-00001','Preto',?)")
    .bind(JSON.stringify({ material: 'PLA', reel_g: 1000, value: 100, density: 1.24 })).run();
  const id = await store.saveProduct({ name: 'Peça', type: 'Impresso', profit: 30, filament_ids: [48], weight_g: 10,
    print_hours: 1, labor_hours: 0, hour_rate: 0, additional_cost: 0, stock: '7', ml_items: 'MLB-1234567' }, null);
  const p = await store.get(id);
  assert.equal(p.stock, 7);
  assert.deepEqual(p.ml_items, ['MLB1234567']);
  await assert.rejects(store.saveProduct({ name: 'X', type: 'Impresso', profit: 30, filament_ids: [48], weight_g: 1,
    print_hours: 1, labor_hours: 0, hour_rate: 0, additional_cost: 0, stock: '1,5' }, null), UserError);
});

test('produto: minutos de impressão, quantidade de itens adicionais e duplicar com código seguinte', async () => {
  const { db, store } = await preparar();
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (48,'filaments','PETG-PRE-00017','Preto',?)")
    .bind(JSON.stringify({ material: 'PETG', reel_g: 1000, value: 66, density: 1.24 })).run();
  const base = { name: 'Base', type: 'Impresso', profit: 30, filament_ids: [48], weight_g: 9,
    print_minutes: '30', labor_hours: 0, hour_rate: 100, additional_items: 'Embalagem', additional_cost: '0,20', stock: 0 };
  const id = await store.saveProduct({ ...base, additional_qty: '2' }, null);
  const p = await store.get(id);
  assert.equal(p.print_minutes, 30);
  assert.equal(p.print_hours, 0.5);
  const hora = await store.productQuote({ ...base, print_minutes: undefined, print_hours: 0.5 });
  assert.equal(p.energy, hora.energy); // 30 min = 0,5 h
  assert.equal(p.material, 0.99); // 9 g × 66/1000 = 0,59 + 2 × 0,20
  // Sem quantidade (registro antigo) = 1 item adicional.
  const antigo = await store.productQuote({ ...base, additional_qty: undefined, print_minutes: undefined, print_hours: 0.5 });
  assert.equal(antigo.material, 0.79);
  assert.equal(antigo.print_minutes, 30);
  // Duplicar = POST com os dados do produto, sem código: ganha o código seguinte.
  const copia = await store.saveProduct({ ...p, name: 'Base (cópia)', stock: 0, ml_items: '', shopee_items: '' }, null);
  const c = await store.get(copia);
  assert.notEqual(c.code, p.code);
  assert.equal(Number(c.code.slice(4)), Number(p.code.slice(4)) + 1);
  assert.equal(c.material, p.material);
});

test('valor recebido: venda menos tarifa e frete do vendedor, sem custo de produção', async () => {
  const { db } = await preparar();
  const sent = [];
  mockFetch({
    700: venda(700, 'paid', [{ item: { id: 'MLB1110001', title: 'Suporte' }, quantity: 2, unit_price: 19.9, sale_fee: 3.5 }], { shipping: { id: 1 } }),
    701: venda(701, 'paid', [{ item: { id: 'MLB9', title: 'Outro' }, quantity: 1, unit_price: 24.9, sale_fee: 4 }]),
  }, sent);
  await ML.processarVenda(env(db), db, 700);
  await ML.processarVenda(env(db), db, 701);
  assert.equal(await ML.atualizarLiquidos(env(db), db), 2);
  const l = Object.fromEntries((await db.prepare('SELECT order_id, liquido FROM ml_vendas').all()).results.map((r) => [r.order_id, r.liquido]));
  assert.equal(l['700'], 26.3); // 39,80 − 7,00 − 6,50
  assert.equal(l['701'], 20.9); // sem envio: 24,90 − 4,00
  assert.ok(sent.some((u) => u.endsWith('/shipments/1/costs')));
  assert.equal(await ML.atualizarLiquidos(env(db), db), 0); // já calculado: não chama de novo
  const st = await ML.estado(env(db), db, 'https://erp.senembi.com');
  assert.ok(st.faturamento_12m);
});
