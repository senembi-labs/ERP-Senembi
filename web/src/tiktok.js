// Integração com o TikTok Shop (Partner API, versões 202309/202501): autorização da loja, webhook de status
// de pedido, criação do pedido no ERP e baixa de estoque do produto vinculado. Mesmo desenho da Shopee.
//
// Variáveis no Cloudflare: TIKTOK_APP_KEY, TIKTOK_APP_SECRET e TIKTOK_SERVICE_ID (do app "Custom" no Partner Center).
// Tokens e estado ficam nas tabelas `integracoes` e `tiktok_vendas` do D1, fora da sincronização com o desktop.
import { amount, Store, UserError } from './core.js';
import { gravar, hmacHex, ler } from './shopee.js';
import { resumoVendas } from './vendas.js';

const API = 'https://open-api.tiktokglobalshop.com';
const AUTH = 'https://auth.tiktok-shops.com/api/v2/token';
const AUTORIZAR = 'https://services.tiktokshop.com/open/authorize';
// Liberado para envio (pago e fora da janela de desistência): cria o pedido e baixa o estoque.
// ON_HOLD já está pago, mas o comprador ainda pode desistir sem custo: espera virar AWAITING_SHIPMENT.
const CONTADAS = new Set(['AWAITING_SHIPMENT', 'PARTIALLY_SHIPPING', 'AWAITING_COLLECTION', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED']);

const ESQUEMA = [
  'CREATE TABLE IF NOT EXISTS integracoes (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS tiktok_vendas (order_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT '',
    record_id INTEGER, baixado INTEGER NOT NULL DEFAULT 0, comprador TEXT NOT NULL DEFAULT '',
    resumo TEXT NOT NULL DEFAULT '', total REAL NOT NULL DEFAULT 0, liquido REAL,
    liquido_em INTEGER NOT NULL DEFAULT 0, sem_vinculo TEXT NOT NULL DEFAULT '', baixas TEXT NOT NULL DEFAULT '[]',
    criado_em TEXT NOT NULL DEFAULT '', atualizado_em INTEGER NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS idx_tiktok_vendas_criado ON tiktok_vendas(criado_em)',
];
let esquemaPronto = false;
export async function garantirTabelas(db) {
  if (esquemaPronto) return;
  await db.batch(ESQUEMA.map((s) => db.prepare(s)));
  esquemaPronto = true;
}

export const configurado = (env) => Boolean(env.TIKTOK_APP_KEY && env.TIKTOK_APP_SECRET && env.TIKTOK_SERVICE_ID);
const agoraSeg = () => Math.floor(Date.now() / 1000);

// ---------- assinatura ----------
// HMAC-SHA256 (hex) de segredo + caminho + parâmetros em ordem alfabética (chave+valor, sem sign) + corpo + segredo.
export async function assinar(segredo, caminho, params, corpo = '') {
  const lista = Object.keys(params).filter((k) => k !== 'sign' && k !== 'access_token').sort().map((k) => k + params[k]).join('');
  return hmacHex(segredo, segredo + caminho + lista + corpo + segredo);
}

// O webhook traz no cabeçalho Authorization o HMAC-SHA256 (hex) de app_key + corpo, com o app secret.
export async function avisoValido(env, corpo, assinatura) {
  if (!assinatura) return false;
  return (await hmacHex(env.TIKTOK_APP_SECRET, env.TIKTOK_APP_KEY + corpo)) === assinatura.trim().toLowerCase();
}

// ---------- vínculo anúncio ↔ produto ----------
// Ordem: variação (produto:sku) vinculada > produto do TikTok vinculado > SKU do vendedor igual ao código do produto.
export function acharProduto(produtos, item) {
  const id = String(item.product_id || '');
  const lista = (p) => (Array.isArray(p.tiktok_items) ? p.tiktok_items : []);
  const sku = String(item.seller_sku || '').trim().toUpperCase();
  return produtos.find((p) => lista(p).includes(`${id}:${item.sku_id}`))
    || produtos.find((p) => lista(p).includes(id))
    || (sku && produtos.find((p) => p.code.toUpperCase() === sku)) || null;
}

// ---------- autorização ----------
// O TikTok volta para a Redirect URL cadastrada no app (/tiktok/retorno) com ?code=&state=.
export function urlAutorizacao(env, state) {
  return `${AUTORIZAR}?${new URLSearchParams({ service_id: String(env.TIKTOK_SERVICE_ID).trim(), state })}`;
}

async function pedirToken(env, acao, extra) {
  const q = new URLSearchParams({ app_key: env.TIKTOK_APP_KEY, app_secret: env.TIKTOK_APP_SECRET, ...extra });
  const res = await fetch(`${AUTH}/${acao}?${q}`);
  const r = await res.json().catch(() => ({}));
  const d = r.data;
  if (!res.ok || r.code !== 0 || !d?.access_token) throw new UserError(`TikTok recusou o token: ${r.message || res.status}`);
  // Os campos *_expire_in vêm como data (segundos desde 1970), não como duração.
  return { access_token: d.access_token, refresh_token: d.refresh_token, vendedor: d.seller_name || '',
    expires_at: Number(d.access_token_expire_in) * 1000, refresh_expira: Number(d.refresh_token_expire_in) * 1000 };
}

export async function concluirLogin(env, db, code) {
  const tok = await pedirToken(env, 'get', { auth_code: code, grant_type: 'authorized_code' });
  const lojas = (await chamar(env, tok, 'GET', '/authorization/202309/shops'))?.shops || [];
  const loja = lojas.find((s) => s.region === 'BR') || lojas[0];
  if (!loja) throw new UserError('O TikTok não informou nenhuma loja nesta conta.');
  const antigo = await ler(db, 'tiktok_auth');
  // Vendas anteriores à primeira conexão não geram pedido nem baixa de estoque (seriam histórico).
  const desde = antigo && antigo.shop_id === String(loja.id) ? antigo.desde : new Date().toISOString();
  await gravar(db, 'tiktok_auth', { ...tok, shop_id: String(loja.id), cipher: loja.cipher, loja: loja.name || tok.vendedor, desde });
}

// Token de acesso vale 7 dias; renova quando falta menos de 1 dia. Se duas execuções renovarem juntas, a segunda relê o banco.
async function tokenValido(env, db) {
  const auth = await ler(db, 'tiktok_auth');
  if (!auth) return null;
  if (auth.expires_at - Date.now() > 86400000) return auth;
  try {
    const salvo = { ...auth, ...(await pedirToken(env, 'refresh', { refresh_token: auth.refresh_token, grant_type: 'refresh_token' })) };
    await gravar(db, 'tiktok_auth', salvo);
    return salvo;
  } catch (e) {
    const atual = await ler(db, 'tiktok_auth');
    if (atual && atual.access_token !== auth.access_token) return atual;
    if (auth.expires_at > Date.now()) { console.error('TikTok token', e); return auth; } // ainda serve; tenta de novo depois
    throw e;
  }
}

async function chamar(env, auth, metodo, caminho, query = {}, corpo = null) {
  const params = { ...query, app_key: String(env.TIKTOK_APP_KEY), timestamp: String(agoraSeg()) };
  if (auth.cipher) params.shop_cipher = auth.cipher;
  const texto = corpo ? JSON.stringify(corpo) : '';
  params.sign = await assinar(env.TIKTOK_APP_SECRET, caminho, params, texto);
  const res = await fetch(`${API}${caminho}?${new URLSearchParams(params)}`, {
    method: metodo, headers: { 'content-type': 'application/json', 'x-tts-access-token': auth.access_token }, body: texto || undefined });
  const r = await res.json().catch(() => ({}));
  if (!res.ok || r.code !== 0) throw new UserError(`TikTok (${r.code ?? res.status}): ${r.message || 'erro'}`);
  return r.data;
}

// ---------- vendas ----------
export async function processarVenda(env, db, orderId) {
  orderId = String(orderId || '').trim();
  if (!/^\d{6,32}$/.test(orderId)) return null;
  await garantirTabelas(db);
  const auth = await tokenValido(env, db);
  if (!auth) throw new UserError('Loja do TikTok não conectada.');
  const o = ((await chamar(env, auth, 'GET', '/order/202309/orders', { ids: orderId }))?.orders || [])[0];
  return o ? registrar(db, auth, o) : null;
}

// Cada line_item do TikTok é uma unidade: agrupa por variação para montar as quantidades.
function agrupar(itens) {
  const grupos = new Map();
  for (const x of itens) {
    const chave = `${x.product_id}:${x.sku_id}`;
    const g = grupos.get(chave) || { ...x, chave, qtd: 0, valor: 0, nome: [x.product_name, x.sku_name].filter((t) => t && t !== 'Default').join(' · ') };
    g.qtd++;
    g.valor += Number(x.sale_price) || 0;
    grupos.set(chave, g);
  }
  return [...grupos.values()];
}

async function registrar(db, auth, o) {
  const orderId = String(o.id);
  const criado = o.create_time ? new Date(o.create_time * 1000).toISOString() : new Date().toISOString();
  if (criado < auth.desde) return null;

  const store = new Store(db);
  const agora = Date.now();
  const antes = await db.prepare('SELECT * FROM tiktok_vendas WHERE order_id=?').bind(orderId).first();
  const status = String(o.status || '');
  // Unidade cancelada antes do envio não baixa estoque; no pedido todo cancelado, mostra os itens mesmo assim.
  const itens = agrupar((o.line_items || []).filter((x) => status === 'CANCELLED' || x.display_status !== 'CANCELLED'));
  const comprador = o.buyer_nickname || o.recipient_address?.name || 'comprador';
  const resumo = itens.map((x) => `${x.qtd}× ${x.nome || x.product_id}`).join(', ');
  const total = amount(o.payment?.total_amount ?? itens.reduce((t, x) => t + x.valor, 0));

  // 1) Venda liberada e ainda não baixada: cria o pedido e baixa o estoque.
  if (CONTADAS.has(status) && !(antes && antes.baixado)) {
    // Reserva a venda antes de mexer no estoque: avisos repetidos não baixam duas vezes.
    const reserva = await db.prepare(`INSERT INTO tiktok_vendas(order_id,status,baixado,comprador,resumo,total,criado_em,atualizado_em)
      VALUES (?,?,1,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET baixado=1, status=excluded.status, comprador=excluded.comprador,
      resumo=excluded.resumo, total=excluded.total, atualizado_em=excluded.atualizado_em
      WHERE tiktok_vendas.baixado=0 RETURNING order_id`)
      .bind(orderId, status, comprador, resumo, total, criado, agora).first();
    if (!reserva) return null;

    const produtos = await store.all('products');
    const linhas = [];
    const semVinculo = [];
    for (const x of itens) {
      const p = acharProduto(produtos, x);
      if (!p) { semVinculo.push(`${x.chave} (${x.nome})`); continue; }
      const igual = linhas.find((l) => l.id === p.id);
      if (igual) igual.qty += x.qtd;
      else linhas.push({ id: p.id, code: p.code, name: p.name, qty: x.qtd, unit_sale: amount(x.valor / x.qtd) });
    }
    let recordId = null;
    if (linhas.length) {
      try {
        recordId = await store.save('orders', `TikTok ${comprador}`.slice(0, 200), {
          items: linhas, summary: linhas.map((l) => `${l.qty}× ${l.name}`).join(', '),
          suggested: amount(linhas.reduce((t, l) => t + l.unit_sale * l.qty, 0)), manual_charge: '',
          charge: total, payment: 'Pago', origin: 'TikTok Shop', tiktok_order_id: orderId,
        }, '', 'Aberto');
      } catch (e) {
        await db.prepare('UPDATE tiktok_vendas SET baixado=0 WHERE order_id=?').bind(orderId).run();
        throw e;
      }
      // Baixa atômica (json_set no próprio UPDATE): duas vendas simultâneas do mesmo produto não se sobrescrevem.
      await db.batch(linhas.map((l) => db.prepare(
        "UPDATE records SET payload=json_set(payload,'$.stock',COALESCE(json_extract(payload,'$.stock'),0)-?) WHERE id=? AND kind='products'")
        .bind(l.qty, l.id)));
    }
    await db.prepare('UPDATE tiktok_vendas SET record_id=?, sem_vinculo=?, baixas=? WHERE order_id=?')
      .bind(recordId, semVinculo.join('; '), JSON.stringify(linhas.map((l) => ({ id: l.id, qty: l.qty }))), orderId).run();
    return { orderId, recordId };
  }

  // 2) Venda cancelada depois da baixa: devolve o estoque e cancela o pedido no ERP.
  if (status === 'CANCELLED' && antes && antes.baixado) {
    const ok = await db.prepare('UPDATE tiktok_vendas SET status=?, baixado=0, atualizado_em=? WHERE order_id=? AND baixado=1 RETURNING order_id')
      .bind(status, agora, orderId).first();
    if (!ok) return null;
    const stmts = JSON.parse(antes.baixas || '[]').map((b) => db.prepare(
      "UPDATE records SET payload=json_set(payload,'$.stock',COALESCE(json_extract(payload,'$.stock'),0)+?) WHERE id=? AND kind='products'")
      .bind(b.qty, b.id));
    if (antes.record_id) stmts.push(db.prepare("UPDATE records SET status='Cancelado' WHERE id=? AND kind='orders'").bind(antes.record_id));
    if (stmts.length) await db.batch(stmts);
    return { orderId, cancelada: true };
  }

  // 3) Outros status (não paga, em espera, já baixada e enviada etc.): só registra para aparecer na lista.
  await db.prepare(`INSERT INTO tiktok_vendas(order_id,status,comprador,resumo,total,criado_em,atualizado_em) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(order_id) DO UPDATE SET status=excluded.status, atualizado_em=excluded.atualizado_em`)
    .bind(orderId, status, comprador, resumo, total, criado, agora).run();
  return null;
}

// Rede de segurança para avisos perdidos: revisa os pedidos atualizados nos últimos dias (também roda pelo cron).
export async function buscarVendasRecentes(env, db, dias = 3) {
  await garantirTabelas(db);
  const auth = await tokenValido(env, db);
  if (!auth) return { revisadas: 0, novas: 0 };
  const ate = agoraSeg();
  const de = Math.max(ate - dias * 86400, Math.floor(Date.parse(auth.desde) / 1000));
  const lista = [];
  let token = '';
  for (let pag = 0; pag < 5; pag++) {
    const query = { page_size: '50', sort_field: 'update_time', sort_order: 'DESC' };
    if (token) query.page_token = token;
    const d = await chamar(env, auth, 'POST', '/order/202309/orders/search', query, { update_time_ge: de, update_time_lt: ate + 1 });
    lista.push(...(d?.orders || []));
    token = d?.next_page_token;
    if (!token) break;
  }
  let novas = 0;
  for (const o of lista) {
    const antes = await db.prepare('SELECT status FROM tiktok_vendas WHERE order_id=?').bind(String(o.id)).first();
    if (antes && antes.status === o.status) continue;
    try { if (await registrar(db, auth, o)) novas++; } catch (e) { console.error('TikTok venda', o.id, e); }
  }
  await atualizarLiquido(env, db, auth);
  return { revisadas: lista.length, novas };
}

// Valor recebido: só existe depois que o TikTok fecha o repasse (dias após a entrega). Consulta poucas vendas
// por rodada e repete a mesma venda no máximo a cada 12 h.
async function atualizarLiquido(env, db, auth) {
  const agora = Date.now();
  const { results } = await db.prepare(`SELECT order_id FROM tiktok_vendas WHERE liquido IS NULL AND liquido_em < ?
    AND status IN ('DELIVERED','COMPLETED') ORDER BY liquido_em, criado_em DESC LIMIT 6`).bind(agora - 12 * 3600000).all();
  for (const { order_id: id } of results) {
    let valor = null;
    try {
      const d = await chamar(env, auth, 'GET', `/finance/202501/orders/${id}/statement_transactions`);
      if (Number(d?.settlement_amount)) valor = amount(d.settlement_amount);
    } catch (e) { console.error('TikTok repasse', id, e.message); }
    await db.prepare('UPDATE tiktok_vendas SET liquido=?, liquido_em=? WHERE order_id=?').bind(valor, agora, id).run();
  }
}

// Webhook (corpo já lido como texto). O aviso só indica qual pedido mudou; os dados vêm da API.
export async function receberAviso(env, db, corpo, assinatura) {
  if (!configurado(env) || !(await avisoValido(env, corpo, assinatura))) return null;
  let n;
  try { n = JSON.parse(corpo); } catch { return null; }
  const auth = await ler(db, 'tiktok_auth').catch(() => null);
  if (!auth || String(n.shop_id) !== auth.shop_id || !n.data?.order_id) return null;
  return processarVenda(env, db, n.data.order_id);
}

// ---------- painel ----------
export async function estado(env, db, origem) {
  await garantirTabelas(db);
  const auth = await ler(db, 'tiktok_auth');
  const { results } = await db.prepare(`SELECT v.*, r.code AS pedido FROM tiktok_vendas v LEFT JOIN records r ON r.id=v.record_id
    ORDER BY v.criado_em DESC LIMIT 30`).all();
  return {
    configurado: configurado(env),
    // Token vencido = o TikTok recusou a renovação (autorização cancelada ou expirada): precisa conectar de novo.
    conta: auth ? { loja: auth.loja, shop_id: auth.shop_id, desde: auth.desde, revogada: auth.expires_at < Date.now() } : null,
    retorno: `${origem}/tiktok/retorno`, notificacoes: `${origem}/tiktok/notificacoes`,
    vendas: results.map((v) => ({ ...v, baixas: undefined })),
    ...(await resumoVendas(db, 'tiktok_vendas', ['CANCELLED', 'UNPAID', 'ON_HOLD'], new Date(), 'COALESCE(liquido, total)')),
  };
}
