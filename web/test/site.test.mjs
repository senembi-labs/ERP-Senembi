// Loja virtual (WooCommerce): webhooks de pedido, eventos do script do rodapé e painel.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as SITE from '../src/site.js';
import worker from '../src/worker.js';

const MIG = fileURLToPath(new URL('../migrations/', import.meta.url));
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
const SEGREDO = 'segredo-de-teste';
const env = (db) => ({ DB: db, ERP_USUARIO: 'u', ERP_SENHA: 'p', SITE_WEBHOOK_SECRET: SEGREDO });
const assinar = (corpo) => createHmac('sha256', SEGREDO).update(corpo).digest('base64');

async function preparar() {
  const db = d1();
  await SITE.garantirTabelas(db);
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (14,'products','PRD-00004','Mini Prensa',?)")
    .bind(JSON.stringify({ type: 'Impresso', cost: 3, sale: 12, stock: 5 })).run();
  await db.prepare("INSERT INTO records(id,kind,code,name,payload) VALUES (64,'products','PRD-00007','Painel com Base',?)")
    .bind(JSON.stringify({ type: 'Impresso', cost: 6, sale: 23, stock: 2 })).run();
  await db.prepare("INSERT INTO counters VALUES ('products',7)").run();
  await db.prepare("INSERT INTO integracoes VALUES ('site_auth',?)").bind(JSON.stringify({ secret: 'x', desde: '2026-01-01T00:00:00Z' })).run();
  return db;
}
const pedido = (status, extra = {}) => ({
  id: 210, number: '210', status, total: '43.50', shipping_total: '18.00', payment_method_title: 'Pix',
  date_created_gmt: '2026-12-18T12:00:00', customer_note: 'Pode ser dourado?',
  billing: { first_name: 'Ana', last_name: 'Lima', email: 'ana@exemplo.com' },
  line_items: [
    { product_id: 154, variation_id: 159, name: 'Kit 2 Mini Prensas - Dourado', sku: 'PRD-00004-DOU', quantity: 2, total: '25.50', meta_data: [] },
    { product_id: 999, name: 'Brinde', sku: '', quantity: 1, total: '0', meta_data: [] },
  ],
  ...extra,
});
const estoque = async (db, id) => JSON.parse((await db.prepare('SELECT payload FROM records WHERE id=?').bind(id).first()).payload).stock;

test('SKU de variação acha o produto pelo prefixo do código', () => {
  const produtos = [{ id: 1, code: 'PRD-00004' }, { id: 2, code: 'PRD-00007' }, { id: 3, code: 'PRD-0000' }];
  assert.equal(SITE.acharProduto(produtos, { sku: 'PRD-00004-BRA' }).id, 1);
  assert.equal(SITE.acharProduto(produtos, { sku: 'prd-00007' }).id, 2);
  assert.equal(SITE.acharProduto(produtos, { sku: 'XYZ' }), null);
});

test('webhook com assinatura errada é ignorado', async () => {
  const db = await preparar();
  const corpo = JSON.stringify(pedido('processing'));
  assert.equal(await SITE.receberWebhook(env(db), db, corpo, 'errada'), null);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM site_vendas').first()).n, 0);
});

test('pedido pago vira pedido no ERP, baixa estoque uma vez e devolve no reembolso', async () => {
  const db = await preparar();
  const e = env(db);
  // aguardando pagamento: só registra
  let corpo = JSON.stringify(pedido('pending'));
  assert.equal(await SITE.receberWebhook(e, db, corpo, assinar(corpo)), null);
  assert.equal(await estoque(db, 14), 5);
  // pago
  corpo = JSON.stringify(pedido('processing'));
  const r = await SITE.receberWebhook(e, db, corpo, assinar(corpo));
  assert.ok(r.recordId);
  assert.equal(await estoque(db, 14), 3);
  const v = await db.prepare('SELECT * FROM site_vendas WHERE order_id=?').bind('210').first();
  assert.equal(v.liquido, 25.5);
  assert.equal(v.comprador, 'Ana Lima');
  assert.match(v.sem_vinculo, /Brinde/);
  const op = await db.prepare('SELECT * FROM records WHERE id=?').bind(r.recordId).first();
  assert.equal(op.kind, 'orders');
  assert.equal(JSON.parse(op.payload).origin, 'Site');
  // repetido (order.updated) não baixa de novo
  corpo = JSON.stringify(pedido('completed'));
  await SITE.receberWebhook(e, db, corpo, assinar(corpo));
  assert.equal(await estoque(db, 14), 3);
  // reembolso devolve
  corpo = JSON.stringify(pedido('refunded'));
  await SITE.receberWebhook(e, db, corpo, assinar(corpo));
  assert.equal(await estoque(db, 14), 5);
  assert.equal((await db.prepare('SELECT status FROM records WHERE id=?').bind(r.recordId).first()).status, 'Cancelado');
  // observação do cliente vira mensagem
  const m = await db.prepare("SELECT * FROM site_mensagens WHERE tipo='pedido'").first();
  assert.equal(m.texto, 'Pode ser dourado?');
});

const req = (corpo, origin = 'https://senembi.com.br', ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile') =>
  new Request('https://erp.senembi.com/site/evento', { method: 'POST', body: corpo, headers: { Origin: origin, 'User-Agent': ua } });

test('eventos: origem, robôs, carrinho sem checkout e compra', async () => {
  const db = await preparar();
  const e = env(db);
  const ev = (d, ...r) => { const c = JSON.stringify(d); return SITE.receberEvento(e, db, req(c, ...r), c); };
  assert.equal(await ev({ tipo: 'pagina', vid: 'a' }, 'https://outro.com'), false);
  assert.equal(await ev({ tipo: 'pagina', vid: 'a' }, 'https://senembi.com.br', 'Googlebot/2.1'), false);
  assert.equal(await ev({ tipo: 'pagina', vid: 'a', caminho: '/produto/kit/', ref: 'https://www.google.com/', titulo: 'Kit – Senembi T-Labs' }), true);
  assert.equal(await ev({ tipo: 'pagina', vid: 'b', caminho: '/', ref: 'https://l.instagram.com/' }, 'https://www.senembi.com.br'), true);
  await ev({ tipo: 'whatsapp', vid: 'b', caminho: '/' });
  await ev({ tipo: 'carrinho', vid: 'a', itens: [{ nome: 'Kit', sku: 'PRD-00004-BRA', qtd: 1, var: 'Branco' }], total: 30.75 });
  await ev({ tipo: 'carrinho', vid: 'b', itens: [{ nome: 'Painel', qtd: 2 }], total: 60, email: 'B@x.com', checkout: true });
  // carrinhos com mais de 1 hora
  await db.prepare('UPDATE site_carrinhos SET atualizado_em=?').bind(Date.now() - 2 * 3600000).run();
  await ev({ tipo: 'pedido', vid: 'a', pedido: '211' });
  const st = await SITE.estado(e, db, 'https://erp.senembi.com');
  assert.equal(st.carrinhos.length, 1);
  assert.equal(st.carrinhos[0].email, 'b@x.com');
  assert.equal(st.visitas.hoje.visitantes, 2);
  assert.equal(st.visitas.funil.produto, 1);
  assert.equal(st.visitas.funil.pedido, 1);
  assert.equal(st.visitas.contatos.whatsapp, 1);
  assert.deepEqual(st.visitas.origens.map((o) => o.origem).sort(), ['Google', 'Instagram']);
  assert.equal(st.visitas.paginas.find((p) => p.caminho === '/produto/kit/').titulo, 'Kit');
  assert.equal(st.mensagens[0].tipo, 'whatsapp');
  assert.ok(st.script.includes('https://erp.senembi.com/site/evento'));
  // carrinho esvaziado some
  await ev({ tipo: 'carrinho', vid: 'b', itens: [] });
  assert.equal((await SITE.estado(e, db, 'https://erp.senembi.com')).carrinhos.length, 0);
});

test('rotas públicas do Worker: evento com CORS e webhook sem login', async () => {
  const db = await preparar();
  const e = env(db);
  const pend = [];
  const ctx = { waitUntil: (p) => pend.push(p) };
  const opt = await worker.fetch(new Request('https://erp.senembi.com/site/evento', { method: 'OPTIONS', headers: { Origin: 'https://senembi.com.br' } }), e, ctx);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('Access-Control-Allow-Origin'), 'https://senembi.com.br');
  const ping = await worker.fetch(new Request('https://erp.senembi.com/site/pedido', { method: 'POST', body: 'webhook_id=5',
    headers: { 'content-type': 'application/x-www-form-urlencoded' } }), e, ctx);
  assert.equal(ping.status, 200);
  const corpo = JSON.stringify(pedido('processing'));
  const res = await worker.fetch(new Request('https://erp.senembi.com/site/pedido', { method: 'POST', body: corpo,
    headers: { 'X-WC-Webhook-Signature': assinar(corpo) } }), e, ctx);
  assert.equal(res.status, 200);
  await Promise.all(pend);
  assert.equal(await estoque(db, 14), 3);
  // painel exige login
  const api = await worker.fetch(new Request('https://erp.senembi.com/api/site/estado'), e, ctx);
  assert.equal(api.status, 401);
});
