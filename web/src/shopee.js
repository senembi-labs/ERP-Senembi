// Integração com a Shopee (Open Platform API v2): autorização da loja, push de status de pedido (código 3),
// criação do pedido no ERP e baixa de estoque do produto vinculado. Mesmo desenho do Mercado Livre.
//
// Variáveis no Cloudflare: SHOPEE_PARTNER_ID e SHOPEE_PARTNER_KEY (do app "Seller In-House System").
// Opcional: SHOPEE_HOST (padrão https://openplatform.shopee.com.br; sandbox:
// https://openplatform.sandbox.test-stable.shopee.sg).
// Tokens e estado ficam nas tabelas `integracoes` e `shopee_vendas` do D1, fora da sincronização com o desktop.
import { amount, normalizeShopeeItems, Store, UserError } from './core.js';
import { resumoVendas } from './vendas.js';

const HOST_PADRAO = 'https://openplatform.shopee.com.br';
// Pagamento confirmado: cria o pedido e baixa o estoque.
const CONTADAS = new Set(['READY_TO_SHIP', 'PROCESSED', 'RETRY_SHIP', 'SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED',
  'INVOICE_PENDING', 'PENDING_INVOICE', 'TO_RETURN']);
const CANCELADAS = new Set(['CANCELLED']); // devolve o estoque (IN_CANCEL ainda pode ser recusado: espera)

const ESQUEMA = [
  'CREATE TABLE IF NOT EXISTS integracoes (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS shopee_vendas (order_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT '',
    record_id INTEGER, baixado INTEGER NOT NULL DEFAULT 0, comprador TEXT NOT NULL DEFAULT '',
    resumo TEXT NOT NULL DEFAULT '', total REAL NOT NULL DEFAULT 0, tarifa REAL NOT NULL DEFAULT 0,
    sem_vinculo TEXT NOT NULL DEFAULT '', baixas TEXT NOT NULL DEFAULT '[]', criado_em TEXT NOT NULL DEFAULT '',
    atualizado_em INTEGER NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS idx_shopee_vendas_criado ON shopee_vendas(criado_em)',
];
let esquemaPronto = false;
export async function garantirTabelas(db) {
  if (esquemaPronto) return;
  await db.batch(ESQUEMA.map((s) => db.prepare(s)));
  esquemaPronto = true;
}

export async function ler(db, key) {
  const row = await db.prepare('SELECT value FROM integracoes WHERE key=?').bind(key).first();
  return row ? JSON.parse(row.value) : null;
}
export async function gravar(db, key, value) {
  if (value == null) return db.prepare('DELETE FROM integracoes WHERE key=?').bind(key).run();
  return db.prepare('INSERT INTO integracoes VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .bind(key, JSON.stringify(value)).run();
}

export const configurado = (env) => Boolean(env.SHOPEE_PARTNER_ID && env.SHOPEE_PARTNER_KEY);
const host = (env) => String(env.SHOPEE_HOST || HOST_PADRAO).replace(/\/+$/, '');
const agoraSeg = () => Math.floor(Date.now() / 1000);

// ---------- assinatura ----------
const enc = new TextEncoder();
export async function hmacHex(chave, texto) {
  const key = await crypto.subtle.importKey('raw', enc.encode(chave), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(texto)));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Base da assinatura: partner_id + caminho + timestamp (+ access_token + shop_id nas APIs de loja).
async function urlAssinada(env, caminho, query = {}, auth = null) {
  const ts = agoraSeg();
  const pid = String(env.SHOPEE_PARTNER_ID).trim();
  const base = pid + caminho + ts + (auth ? auth.access_token + auth.shop_id : '');
  const q = new URLSearchParams({ partner_id: pid, timestamp: String(ts), sign: await hmacHex(env.SHOPEE_PARTNER_KEY, base) });
  if (auth) { q.set('access_token', auth.access_token); q.set('shop_id', String(auth.shop_id)); }
  for (const [k, v] of Object.entries(query)) if (v != null && v !== '') q.set(k, String(v));
  return `${host(env)}${caminho}?${q}`;
}

// O push traz no cabeçalho Authorization o HMAC-SHA256 (hex) de "URL|corpo" com a partner key.
export async function pushValido(env, url, corpo, assinatura) {
  if (!assinatura) return false;
  const esperado = await hmacHex(env.SHOPEE_PARTNER_KEY, `${url}|${corpo}`);
  return esperado.length === assinatura.length && esperado === assinatura.toLowerCase();
}

// ---------- vínculo anúncio ↔ produto ----------
// Ordem: variação (item:model) vinculada > anúncio vinculado > SKU da variação ou do anúncio igual ao código do produto.
export function acharProduto(produtos, item) {
  const id = String(item.item_id || '');
  const variacao = item.model_id ? `${id}:${item.model_id}` : null;
  const lista = (p) => (Array.isArray(p.shopee_items) ? p.shopee_items : []);
  if (variacao) { const p = produtos.find((x) => lista(x).includes(variacao)); if (p) return p; }
  const porAnuncio = produtos.find((x) => lista(x).includes(id));
  if (porAnuncio) return porAnuncio;
  for (const s of [item.model_sku, item.item_sku]) {
    const sku = String(s || '').trim().toUpperCase();
    const p = sku && produtos.find((x) => x.code.toUpperCase() === sku);
    if (p) return p;
  }
  return null;
}

// ---------- autorização ----------
// Link de autorização da loja (válido por 5 min). A Shopee volta para `retorno` com ?code=&shop_id=.
export async function urlAutorizacao(env, retorno) {
  return urlAssinada(env, '/api/v2/shop/auth_partner', { redirect: retorno });
}

async function post(env, caminho, corpo) {
  const res = await fetch(await urlAssinada(env, caminho), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(corpo),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error || !data.access_token) {
    throw new UserError(`Shopee recusou o token: ${data.message || data.error || res.status}`);
  }
  return data;
}
const tokenDe = (d, shopId) => ({ access_token: d.access_token, refresh_token: d.refresh_token, shop_id: Number(shopId),
  expires_at: Date.now() + (Number(d.expire_in) || 14400) * 1000 });

export async function concluirLogin(env, db, code, shopId) {
  shopId = Number(shopId);
  if (!shopId) throw new UserError('A Shopee não informou a loja (shop_id).');
  const d = await post(env, '/api/v2/auth/token/get', { code, shop_id: shopId, partner_id: Number(env.SHOPEE_PARTNER_ID) });
  const tok = tokenDe(d, shopId);
  const antigo = await ler(db, 'shopee_auth');
  let loja = {};
  try { loja = (await chamar(env, tok, '/api/v2/shop/get_shop_info')) || {}; } catch (e) { console.error('Shopee loja', e); }
  // Vendas anteriores à primeira conexão não geram pedido nem baixa de estoque (seriam histórico).
  const desde = antigo && antigo.shop_id === shopId && antigo.desde ? antigo.desde : new Date().toISOString();
  await gravar(db, 'shopee_auth', { ...tok, loja: loja.shop_name || '', expira_autorizacao: loja.expire_time || null, desde });
}

// O refresh_token é trocado a cada renovação: se duas execuções renovarem juntas, a segunda relê o banco.
async function tokenValido(env, db) {
  const auth = await ler(db, 'shopee_auth');
  if (!auth) return null;
  if (auth.expires_at - Date.now() > 10 * 60000) return auth;
  try {
    const d = await post(env, '/api/v2/auth/access_token/get',
      { refresh_token: auth.refresh_token, shop_id: auth.shop_id, partner_id: Number(env.SHOPEE_PARTNER_ID) });
    const salvo = { ...auth, ...tokenDe(d, auth.shop_id) };
    await gravar(db, 'shopee_auth', salvo);
    return salvo;
  } catch (e) {
    const atual = await ler(db, 'shopee_auth');
    if (atual && atual.access_token !== auth.access_token) return atual;
    throw e;
  }
}

async function chamar(env, auth, caminho, query = {}) {
  const res = await fetch(await urlAssinada(env, caminho, query, auth));
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new UserError(`Shopee (${res.status}): ${data.message || data.error || 'erro'}`);
  return data.response ?? data; // get_shop_info devolve os campos no topo, sem "response"
}
async function shopee(env, db, caminho, query) {
  const auth = await tokenValido(env, db);
  if (!auth) throw new UserError('Loja da Shopee não conectada.');
  return { data: await chamar(env, auth, caminho, query), auth };
}

// Tarifas da venda (comissão + serviço + transação), quando a Shopee já as informa.
async function tarifas(env, auth, orderSn) {
  try {
    const r = await chamar(env, auth, '/api/v2/payment/get_escrow_detail', { order_sn: orderSn });
    const i = r?.order_income || {};
    return amount(['commission_fee', 'service_fee', 'seller_transaction_fee'].reduce((t, k) => t + (Number(i[k]) || 0), 0));
  } catch { return 0; }
}

// ---------- vendas ----------
const CAMPOS = 'buyer_username,item_list,total_amount';

export async function processarVenda(env, db, orderSn) {
  orderSn = String(orderSn || '').trim().toUpperCase();
  if (!/^[0-9A-Z]{6,32}$/.test(orderSn)) return null;
  await garantirTabelas(db);
  const { data, auth } = await shopee(env, db, '/api/v2/order/get_order_detail',
    { order_sn_list: orderSn, response_optional_fields: CAMPOS });
  const o = (data?.order_list || [])[0];
  if (!o) return null;
  const criado = o.create_time ? new Date(o.create_time * 1000).toISOString() : new Date().toISOString();
  if (auth.desde && o.create_time && new Date(criado) < new Date(auth.desde)) return null;

  const store = new Store(db);
  const agora = Date.now();
  const antes = await db.prepare('SELECT * FROM shopee_vendas WHERE order_id=?').bind(orderSn).first();
  const itens = o.item_list || [];
  const qtd = (x) => Number(x.model_quantity_purchased) || 1;
  const preco = (x) => Number(x.model_discounted_price ?? x.model_original_price) || 0;
  const nomeItem = (x) => [x.item_name, x.model_name].filter(Boolean).join(' · ');
  const comprador = o.buyer_username || 'comprador';
  const resumo = itens.map((x) => `${qtd(x)}× ${nomeItem(x) || x.item_id}`).join(', ');
  const total = amount(o.total_amount ?? itens.reduce((t, x) => t + preco(x) * qtd(x), 0));
  const status = String(o.order_status || '');

  // 1) Venda paga e ainda não baixada: cria o pedido e baixa o estoque.
  if (CONTADAS.has(status) && !(antes && antes.baixado)) {
    // Reserva a venda antes de mexer no estoque: pushes repetidos não baixam duas vezes.
    const reserva = await db.prepare(`INSERT INTO shopee_vendas(order_id,status,baixado,comprador,resumo,total,criado_em,atualizado_em)
      VALUES (?,?,1,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET baixado=1, status=excluded.status, atualizado_em=excluded.atualizado_em
      WHERE shopee_vendas.baixado=0 RETURNING order_id`)
      .bind(orderSn, status, comprador, resumo, total, criado, agora).first();
    if (!reserva) return null;

    const produtos = await store.all('products');
    const linhas = [];
    const semVinculo = [];
    for (const x of itens) {
      const p = acharProduto(produtos, x);
      if (!p) { semVinculo.push(`${x.item_id}${x.model_id ? `:${x.model_id}` : ''} (${nomeItem(x)})`); continue; }
      const igual = linhas.find((l) => l.id === p.id);
      if (igual) igual.qty += qtd(x);
      else linhas.push({ id: p.id, code: p.code, name: p.name, qty: qtd(x), unit_sale: amount(preco(x)) });
    }
    const tarifa = await tarifas(env, auth, orderSn);
    let recordId = null;
    const baixas = [];
    if (linhas.length) {
      try {
        recordId = await store.save('orders', `Shopee ${comprador}`.slice(0, 200), {
          items: linhas, summary: linhas.map((l) => `${l.qty}× ${l.name}`).join(', '),
          suggested: amount(linhas.reduce((t, l) => t + l.unit_sale * l.qty, 0)), manual_charge: '',
          charge: total, payment: 'Pago', origin: 'Shopee', shopee_order_sn: orderSn, shopee_fee: tarifa,
        }, '', 'Aberto');
      } catch (e) {
        await db.prepare('UPDATE shopee_vendas SET baixado=0 WHERE order_id=?').bind(orderSn).run();
        throw e;
      }
      // Baixa atômica (json_set no próprio UPDATE): duas vendas simultâneas do mesmo produto não se sobrescrevem.
      await db.batch(linhas.map((l) => db.prepare(
        "UPDATE records SET payload=json_set(payload,'$.stock',COALESCE(json_extract(payload,'$.stock'),0)-?) WHERE id=? AND kind='products'")
        .bind(l.qty, l.id)));
      for (const l of linhas) baixas.push({ id: l.id, qty: l.qty });
    }
    await db.prepare('UPDATE shopee_vendas SET record_id=?, sem_vinculo=?, baixas=?, tarifa=? WHERE order_id=?')
      .bind(recordId, semVinculo.join('; '), JSON.stringify(baixas), tarifa, orderSn).run();
    return { orderId: orderSn, recordId };
  }

  // 2) Venda cancelada depois da baixa: devolve o estoque e cancela o pedido no ERP.
  if (CANCELADAS.has(status) && antes && antes.baixado) {
    const ok = await db.prepare('UPDATE shopee_vendas SET status=?, baixado=0, atualizado_em=? WHERE order_id=? AND baixado=1 RETURNING order_id')
      .bind(status, agora, orderSn).first();
    if (!ok) return null;
    const stmts = JSON.parse(antes.baixas || '[]').map((b) => db.prepare(
      "UPDATE records SET payload=json_set(payload,'$.stock',COALESCE(json_extract(payload,'$.stock'),0)+?) WHERE id=? AND kind='products'")
      .bind(b.qty, b.id));
    if (antes.record_id) stmts.push(db.prepare("UPDATE records SET status='Cancelado' WHERE id=? AND kind='orders'").bind(antes.record_id));
    if (stmts.length) await db.batch(stmts);
    return { orderId: orderSn, cancelada: true };
  }

  // 3) Outros status (não paga, cancelando, já baixada e enviada etc.): só registra para aparecer na lista.
  await db.prepare(`INSERT INTO shopee_vendas(order_id,status,comprador,resumo,total,criado_em,atualizado_em) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(order_id) DO UPDATE SET status=excluded.status, atualizado_em=excluded.atualizado_em`)
    .bind(orderSn, status, comprador, resumo, total, criado, agora).run();
  return null;
}

// Rede de segurança para pushes perdidos: revisa os pedidos atualizados nos últimos dias (também roda pelo cron).
// Só consulta o detalhe dos pedidos cujo status mudou, para gastar poucas chamadas.
export async function buscarVendasRecentes(env, db, dias = 3) {
  await garantirTabelas(db);
  const auth = await tokenValido(env, db);
  if (!auth) return { revisadas: 0, novas: 0 };
  const ate = agoraSeg();
  const de = Math.max(ate - Math.min(dias, 15) * 86400, Math.floor(new Date(auth.desde || 0).getTime() / 1000));
  const lista = [];
  let cursor = '';
  for (let pag = 0; pag < 5; pag++) {
    const { data } = await shopee(env, db, '/api/v2/order/get_order_list', {
      time_range_field: 'update_time', time_from: de, time_to: ate, page_size: 100, cursor, response_optional_fields: 'order_status' });
    lista.push(...(data?.order_list || []));
    if (!data?.more || !data.next_cursor) break;
    cursor = data.next_cursor;
  }
  let novas = 0;
  for (const o of lista) {
    const antes = await db.prepare('SELECT status FROM shopee_vendas WHERE order_id=?').bind(o.order_sn).first();
    if (antes && antes.status === o.order_status) continue;
    try { if (await processarVenda(env, db, o.order_sn)) novas++; } catch (e) { console.error('Shopee venda', o.order_sn, e); }
  }
  return { revisadas: lista.length, novas };
}

// Push da Shopee (corpo já lido como texto). Só código 3 (status do pedido) da nossa loja interessa.
export async function receberPush(env, db, url, corpo, assinatura) {
  if (!configurado(env) || !(await pushValido(env, url, corpo, assinatura))) return null;
  let n;
  try { n = JSON.parse(corpo); } catch { return null; }
  const auth = await ler(db, 'shopee_auth').catch(() => null);
  if (!auth || String(n.shop_id) !== String(auth.shop_id)) return null;
  if (Number(n.code) === 3 && n.data?.ordersn) return processarVenda(env, db, n.data.ordersn);
  if (Number(n.code) === 2) await gravar(db, 'shopee_auth', { ...auth, revogada: true }); // loja cancelou a autorização
  return null;
}

// ---------- painel ----------
export async function estado(env, db, origem) {
  await garantirTabelas(db);
  const auth = await ler(db, 'shopee_auth');
  const { results } = await db.prepare(`SELECT v.*, r.code AS pedido FROM shopee_vendas v LEFT JOIN records r ON r.id=v.record_id
    ORDER BY v.criado_em DESC LIMIT 30`).all();
  return {
    configurado: configurado(env),
    conta: auth ? { loja: auth.loja, shop_id: auth.shop_id, desde: auth.desde, revogada: Boolean(auth.revogada),
      expira: auth.expira_autorizacao ? new Date(auth.expira_autorizacao * 1000).toISOString() : null } : null,
    dominio: new URL(origem).host, retorno: `${origem}/shopee/retorno`, notificacoes: `${origem}/shopee/notificacoes`,
    vendas: results.map((v) => ({ ...v, baixas: undefined })),
    ...(await resumoVendas(db, 'shopee_vendas', ['CANCELLED', 'IN_CANCEL', 'UNPAID'])),
  };
}

// Anúncios ativos da loja, para vincular a produtos sem copiar códigos.
export async function anuncios(env, db) {
  const ids = [];
  for (let offset = 0, pag = 0; pag < 5; pag++) {
    const { data } = await shopee(env, db, '/api/v2/product/get_item_list', { offset, page_size: 100, item_status: 'NORMAL' });
    ids.push(...(data?.item || []).map((i) => i.item_id));
    if (!data?.has_next_page) break;
    offset = data.next_offset;
  }
  const auth = await tokenValido(env, db);
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const { data } = await shopee(env, db, '/api/v2/product/get_item_base_info', { item_id_list: ids.slice(i, i + 50).join(',') });
    for (const it of data?.item_list || []) {
      out.push({ id: String(it.item_id), title: it.item_name, sku: it.item_sku || '',
        price: it.price_info?.[0]?.current_price ?? null,
        available_quantity: it.stock_info_v2?.summary_info?.total_available_stock ?? null,
        permalink: `https://shopee.com.br/product/${auth.shop_id}/${it.item_id}` });
    }
  }
  return out;
}

export async function vincular(db, itemId, productId) {
  const [id] = normalizeShopeeItems(itemId);
  if (!id) throw new UserError('Informe o anúncio.');
  const store = new Store(db);
  if (productId != null && !(await store.get(productId))) throw new UserError('Produto não encontrado.');
  const stmts = [];
  for (const p of await store.all('products')) {
    const atual = Array.isArray(p.shopee_items) ? p.shopee_items : [];
    const quer = p.id === productId;
    if (quer === atual.includes(id)) continue;
    const lista = quer ? [...atual, id] : atual.filter((x) => x !== id);
    stmts.push(db.prepare("UPDATE records SET payload=json_set(payload,'$.shopee_items',json(?)) WHERE id=?").bind(JSON.stringify(lista), p.id));
  }
  if (stmts.length) await db.batch(stmts);
}
