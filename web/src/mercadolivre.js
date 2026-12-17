// Integração com o Mercado Livre: login OAuth da conta de vendedor, notificações de venda (tópico orders_v2),
// criação do pedido no ERP e baixa de estoque do produto vinculado.
//
// Variáveis no Cloudflare: ML_APP_ID e ML_CLIENT_SECRET.
// Tokens e estado ficam nas tabelas `integracoes` e `ml_vendas` do D1, que NÃO entram na sincronização
// com o app desktop (só o pedido criado e o estoque do produto, que estão em `records`, sincronizam).
import { amount, normalizeMlItems, Store, UserError } from './core.js';
import { mesesRecentes, resumoVendas } from './vendas.js';

const API = 'https://api.mercadolibre.com';
const AUTH = 'https://auth.mercadolivre.com.br/authorization';
const CONTADAS = new Set(['paid']); // venda confirmada: cria o pedido e baixa o estoque
const CANCELADAS = new Set(['cancelled', 'invalid']); // devolve o estoque

const ESQUEMA = [
  'CREATE TABLE IF NOT EXISTS integracoes (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS ml_vendas (order_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT '',
    record_id INTEGER, baixado INTEGER NOT NULL DEFAULT 0, comprador TEXT NOT NULL DEFAULT '',
    resumo TEXT NOT NULL DEFAULT '', total REAL NOT NULL DEFAULT 0, tarifa REAL NOT NULL DEFAULT 0,
    sem_vinculo TEXT NOT NULL DEFAULT '', baixas TEXT NOT NULL DEFAULT '[]', criado_em TEXT NOT NULL DEFAULT '',
    atualizado_em INTEGER NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS idx_ml_vendas_criado ON ml_vendas(criado_em)',
];
let esquemaPronto = false;
export async function garantirTabelas(db) {
  if (esquemaPronto) return;
  await db.batch(ESQUEMA.map((s) => db.prepare(s)));
  // Coluna nova (situação do envio): ALTER falha se já existe, e tudo bem.
  try { await db.prepare("ALTER TABLE ml_vendas ADD COLUMN envio TEXT NOT NULL DEFAULT ''").run(); } catch { /* já existe */ }
  // Valor recebido (venda − tarifa − frete do vendedor) e id do envio, para calcular o frete.
  try { await db.prepare('ALTER TABLE ml_vendas ADD COLUMN liquido REAL').run(); } catch { /* já existe */ }
  try { await db.prepare("ALTER TABLE ml_vendas ADD COLUMN envio_id TEXT NOT NULL DEFAULT ''").run(); } catch { /* já existe */ }
  esquemaPronto = true;
}

async function ler(db, key) {
  const row = await db.prepare('SELECT value FROM integracoes WHERE key=?').bind(key).first();
  return row ? JSON.parse(row.value) : null;
}
async function gravar(db, key, value) {
  if (value == null) return db.prepare('DELETE FROM integracoes WHERE key=?').bind(key).run();
  return db.prepare('INSERT INTO integracoes VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .bind(key, JSON.stringify(value)).run();
}

export const configurado = (env) => Boolean(env.ML_APP_ID && env.ML_CLIENT_SECRET);

// ---------- vínculo anúncio ↔ produto ----------
// Ordem: variação vinculada > anúncio vinculado > SKU do anúncio igual ao código do produto (PRD-00001).
export function acharProduto(produtos, item) {
  const id = String(item.id || '').toUpperCase();
  const variacao = item.variation_id ? `${id}:${item.variation_id}` : null;
  const lista = (p) => (Array.isArray(p.ml_items) ? p.ml_items : []);
  if (variacao) { const p = produtos.find((x) => lista(x).includes(variacao)); if (p) return p; }
  const porAnuncio = produtos.find((x) => lista(x).includes(id));
  if (porAnuncio) return porAnuncio;
  const sku = String(item.seller_sku || item.seller_custom_field || '').trim().toUpperCase();
  return sku ? produtos.find((x) => x.code.toUpperCase() === sku) || null : null;
}

// ---------- OAuth ----------
// PKCE (S256): o app no DevCenter tem "PKCE necessário" ligado; o verifier é derivado do state no worker.
export function urlAutorizacao(env, origem, state, codeChallenge) {
  const q = new URLSearchParams({ response_type: 'code', client_id: env.ML_APP_ID, redirect_uri: `${origem}/ml/retorno`, state,
    code_challenge: codeChallenge, code_challenge_method: 'S256' });
  return `${AUTH}?${q}`;
}

async function pedirToken(env, campos) {
  const res = await fetch(`${API}/oauth/token`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.ML_APP_ID, client_secret: env.ML_CLIENT_SECRET, ...campos }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new UserError(`Mercado Livre recusou o token: ${data.message || data.error || res.status}`);
  }
  return { access_token: data.access_token, refresh_token: data.refresh_token, user_id: data.user_id,
    expires_at: Date.now() + (Number(data.expires_in) || 21600) * 1000 };
}

export async function concluirLogin(env, db, code, origem, codeVerifier) {
  const tok = await pedirToken(env, { grant_type: 'authorization_code', code, redirect_uri: `${origem}/ml/retorno`, code_verifier: codeVerifier });
  const antigo = await ler(db, 'ml_auth');
  const me = await fetch(`${API}/users/me`, { headers: { Authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json()).catch(() => ({}));
  // Vendas anteriores à primeira conexão não geram pedido nem baixa de estoque (seriam histórico).
  const desde = antigo && antigo.user_id === tok.user_id && antigo.desde ? antigo.desde : new Date().toISOString();
  await gravar(db, 'ml_auth', { ...tok, apelido: me.nickname || '', desde });
}

// O refresh_token só pode ser usado uma vez: se duas execuções renovarem juntas, a segunda relê o banco.
async function tokenValido(env, db) {
  const auth = await ler(db, 'ml_auth');
  if (!auth) return null;
  if (auth.expires_at - Date.now() > 5 * 60000) return auth;
  try {
    const novo = await pedirToken(env, { grant_type: 'refresh_token', refresh_token: auth.refresh_token });
    const salvo = { ...auth, ...novo };
    await gravar(db, 'ml_auth', salvo);
    return salvo;
  } catch (e) {
    const atual = await ler(db, 'ml_auth');
    if (atual && atual.access_token !== auth.access_token) return atual;
    throw e;
  }
}

async function ml(env, db, caminho) {
  const auth = await tokenValido(env, db);
  if (!auth) throw new UserError('Conta do Mercado Livre não conectada.');
  const res = await fetch(`${API}${caminho}`, { headers: { Authorization: `Bearer ${auth.access_token}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new UserError(`Mercado Livre (${res.status}): ${data.message || data.error || 'erro'}`);
  return { data, auth };
}

// ---------- vendas ----------
export async function processarVenda(env, db, orderId) {
  orderId = String(orderId).replace(/\D/g, '');
  if (!orderId) return null;
  await garantirTabelas(db);
  const { data: o, auth } = await ml(env, db, `/orders/${orderId}`);
  if (String(o.seller?.id) !== String(auth.user_id)) return null;
  // Venda anterior à ligação: só aparece na lista (sem pedido nem baixa de estoque).
  if (auth.desde && o.date_created && new Date(o.date_created) < new Date(auth.desde)) { await registrarHistorico(db, o); return null; }

  const store = new Store(db);
  const agora = Date.now();
  const antes = await db.prepare('SELECT * FROM ml_vendas WHERE order_id=?').bind(orderId).first();
  const itens = o.order_items || [];
  const comprador = o.buyer?.nickname || [o.buyer?.first_name, o.buyer?.last_name].filter(Boolean).join(' ') || 'comprador';
  const resumo = itens.map((x) => `${x.quantity}× ${x.item?.title || x.item?.id}`).join(', ');
  const total = amount(o.total_amount ?? itens.reduce((t, x) => t + x.unit_price * x.quantity, 0));
  const tarifa = amount(itens.reduce((t, x) => t + (Number(x.sale_fee) || 0) * (Number(x.quantity) || 1), 0));

  // 1) Venda paga e ainda não baixada: cria o pedido e baixa o estoque.
  if (CONTADAS.has(o.status) && !(antes && antes.baixado)) {
    // Reserva a venda antes de mexer no estoque: notificações repetidas não baixam duas vezes.
    const reserva = await db.prepare(`INSERT INTO ml_vendas(order_id,status,baixado,comprador,resumo,total,tarifa,criado_em,atualizado_em)
      VALUES (?,?,1,?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET baixado=1, status=excluded.status, atualizado_em=excluded.atualizado_em
      WHERE ml_vendas.baixado=0 RETURNING order_id`)
      .bind(orderId, o.status, comprador, resumo, total, tarifa, o.date_created || new Date().toISOString(), agora).first();
    if (!reserva) return null;

    const produtos = await store.all('products');
    const linhas = [];
    const semVinculo = [];
    for (const x of itens) {
      const p = acharProduto(produtos, x.item || {});
      if (!p) { semVinculo.push(`${x.item?.id}${x.item?.variation_id ? `:${x.item.variation_id}` : ''} (${x.item?.title || ''})`); continue; }
      const igual = linhas.find((l) => l.id === p.id);
      if (igual) igual.qty += Number(x.quantity) || 1;
      else linhas.push({ id: p.id, code: p.code, name: p.name, qty: Number(x.quantity) || 1, unit_sale: amount(x.unit_price) });
    }
    let recordId = null;
    let codigo = '';
    const baixas = [];
    if (linhas.length) {
      try {
        recordId = await store.save('orders', `ML ${comprador}`.slice(0, 200), {
        items: linhas, summary: linhas.map((l) => `${l.qty}× ${l.name}`).join(', '),
        suggested: amount(linhas.reduce((t, l) => t + l.unit_sale * l.qty, 0)), manual_charge: '',
        charge: total, payment: 'Pago', origin: 'Mercado Livre', ml_order_id: orderId, ml_fee: tarifa,
        }, '', 'Aberto');
      } catch (e) {
        // Libera a venda para a próxima tentativa (notificação repetida ou cron).
        await db.prepare('UPDATE ml_vendas SET baixado=0 WHERE order_id=?').bind(orderId).run();
        throw e;
      }
      codigo = (await store.get(recordId)).code;
      // Baixa atômica (json_set no próprio UPDATE): duas vendas simultâneas do mesmo produto não se sobrescrevem.
      await db.batch(linhas.map((l) => db.prepare(
        "UPDATE records SET payload=json_set(payload,'$.stock',COALESCE(json_extract(payload,'$.stock'),0)-?) WHERE id=? AND kind='products'")
        .bind(l.qty, l.id)));
      for (const l of linhas) baixas.push({ id: l.id, qty: l.qty });
    }
    await db.prepare('UPDATE ml_vendas SET record_id=?, sem_vinculo=?, baixas=? WHERE order_id=?')
      .bind(recordId, semVinculo.join('; '), JSON.stringify(baixas), orderId).run();

    await db.prepare('UPDATE ml_vendas SET envio=?, envio_id=? WHERE order_id=?')
      .bind(await situacaoEnvio(env, db, o), String(o.shipping?.id || ''), orderId).run();
    return { orderId, recordId, codigo };
  }

  // 2) Venda cancelada depois da baixa: devolve o estoque e cancela o pedido no ERP.
  if (CANCELADAS.has(o.status) && antes && antes.baixado && antes.status !== o.status) {
    const ok = await db.prepare('UPDATE ml_vendas SET status=?, baixado=0, atualizado_em=? WHERE order_id=? AND baixado=1 RETURNING order_id')
      .bind(o.status, agora, orderId).first();
    if (!ok) return null;
    const baixas = JSON.parse(antes.baixas || '[]');
    const stmts = baixas.map((b) => db.prepare(
      "UPDATE records SET payload=json_set(payload,'$.stock',COALESCE(json_extract(payload,'$.stock'),0)+?) WHERE id=? AND kind='products'")
      .bind(b.qty, b.id));
    if (antes.record_id) stmts.push(db.prepare("UPDATE records SET status='Cancelado' WHERE id=? AND kind='orders'").bind(antes.record_id));
    if (stmts.length) await db.batch(stmts);
    await db.prepare("UPDATE ml_vendas SET envio='cancelado' WHERE order_id=?").bind(orderId).run();
    return { orderId, cancelada: true };
  }

  // 3) Outros status (aguardando pagamento etc.): só registra para aparecer na lista.
  await db.prepare(`INSERT INTO ml_vendas(order_id,status,comprador,resumo,total,tarifa,criado_em,atualizado_em) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(order_id) DO UPDATE SET status=excluded.status, atualizado_em=excluded.atualizado_em`)
    .bind(orderId, o.status || '', comprador, resumo, total, tarifa, o.date_created || '', agora).run();
  await db.prepare('UPDATE ml_vendas SET envio=?, envio_id=? WHERE order_id=?')
    .bind(await situacaoEnvio(env, db, o), String(o.shipping?.id || ''), orderId).run();
  return null;
}

function dadosVenda(o) {
  const itens = o.order_items || [];
  return {
    comprador: o.buyer?.nickname || [o.buyer?.first_name, o.buyer?.last_name].filter(Boolean).join(' ') || 'comprador',
    resumo: itens.map((x) => `${x.quantity}× ${x.item?.title || x.item?.id}`).join(', '),
    total: amount(o.total_amount ?? itens.reduce((t, x) => t + x.unit_price * x.quantity, 0)),
    tarifa: amount(itens.reduce((t, x) => t + (Number(x.sale_fee) || 0) * (Number(x.quantity) || 1), 0)),
  };
}

// ---------- envio ----------
// Situação do envio da venda: pendente, enviado, entregue, não entregue ou cancelado.
const ENVIO = { pending: 'pendente', handling: 'pendente', ready_to_ship: 'pendente', shipped: 'enviado',
  delivered: 'entregue', not_delivered: 'nao_entregue', cancelled: 'cancelado' };
const ENVIO_FINAL = new Set(['entregue', 'cancelado', 'nao_entregue', 'sem_envio']);
async function situacaoEnvio(env, db, o) {
  if (CANCELADAS.has(o.status)) return 'cancelado';
  if ((o.tags || []).includes('delivered')) return 'entregue';
  const id = o.shipping?.id;
  if (!id) return o.status === 'paid' ? 'sem_envio' : '';
  try {
    const { data } = await ml(env, db, `/shipments/${id}`);
    return ENVIO[data.status] || 'pendente';
  } catch (e) { console.error('ML envio', id, e); return ''; }
}

// Atualiza o envio das vendas recentes que ainda não terminaram (poucas por vez, para não estourar o limite de chamadas).
export async function atualizarEnvios(env, db, max = 10) {
  await garantirTabelas(db);
  const de = new Date(Date.now() - 60 * 86400000).toISOString();
  const { results } = await db.prepare(`SELECT order_id FROM ml_vendas WHERE criado_em >= ? AND status NOT IN ('cancelled','invalid')
    AND envio NOT IN ('entregue','cancelado','nao_entregue','sem_envio') ORDER BY atualizado_em LIMIT ?`).bind(de, max).all();
  let n = 0;
  for (const r of results) {
    try {
      const { data: o } = await ml(env, db, `/orders/${r.order_id}`);
      const envio = await situacaoEnvio(env, db, o);
      await db.prepare('UPDATE ml_vendas SET envio=?, status=?, atualizado_em=? WHERE order_id=?').bind(envio, o.status || '', Date.now(), r.order_id).run();
      n++;
    } catch (e) { console.error('ML envio', r.order_id, e); }
  }
  return n;
}

// ---------- valor recebido ----------
// Frete pago pelo vendedor no envio (Mercado Envios): /shipments/{id}/costs → senders[].cost.
async function freteVendedor(env, db, envioId, sellerId) {
  if (!envioId) return 0;
  const { data } = await ml(env, db, `/shipments/${envioId}/costs`);
  const s = (data.senders || []).find((x) => String(x.user_id) === String(sellerId)) || (data.senders || [])[0];
  return amount(Number(s?.cost) || 0);
}

// Valor que o ML repassa: venda − tarifa de venda − frete pago pelo vendedor (sem custo de produção do ERP).
export function valorRecebido(total, tarifa, frete) {
  return amount(Math.max(0, (Number(total) || 0) - (Number(tarifa) || 0) - (Number(frete) || 0)));
}

// Calcula o valor recebido das vendas que ainda não têm (poucas por vez: até 2 chamadas por venda).
export async function atualizarLiquidos(env, db, max = 6) {
  await garantirTabelas(db);
  const auth = await tokenValido(env, db);
  if (!auth) return 0;
  const { results } = await db.prepare(`SELECT order_id, total, tarifa, envio_id FROM ml_vendas WHERE liquido IS NULL
    AND status NOT IN ('cancelled','invalid') ORDER BY criado_em DESC LIMIT ?`).bind(max).all();
  let n = 0;
  for (const r of results) {
    let { total, tarifa, envio_id: envioId } = r;
    try {
      if (!envioId) {
        const { data: o } = await ml(env, db, `/orders/${r.order_id}`);
        const d = dadosVenda(o);
        total = d.total; tarifa = d.tarifa; envioId = String(o.shipping?.id || '');
      }
      let frete = 0;
      try { frete = await freteVendedor(env, db, envioId, auth.user_id); } catch (e) { console.error('ML frete', envioId, e); }
      await db.prepare('UPDATE ml_vendas SET liquido=?, total=?, tarifa=?, envio_id=? WHERE order_id=?')
        .bind(valorRecebido(total, tarifa, frete), total, tarifa, envioId, r.order_id).run();
      n++;
    } catch (e) { console.error('ML líquido', r.order_id, e); }
  }
  return n;
}

// Venda antiga (antes da ligação): grava só para consulta na lista; nunca baixa estoque.
async function registrarHistorico(db, o, envio = '') {
  const d = dadosVenda(o);
  if (!envio && CANCELADAS.has(o.status)) envio = 'cancelado';
  if (!envio && (o.tags || []).includes('delivered')) envio = 'entregue';
  await db.prepare(`INSERT INTO ml_vendas(order_id,status,comprador,resumo,total,tarifa,criado_em,atualizado_em,envio,envio_id) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(order_id) DO UPDATE SET status=excluded.status, atualizado_em=excluded.atualizado_em, envio_id=excluded.envio_id,
      envio=CASE WHEN excluded.envio<>'' THEN excluded.envio ELSE ml_vendas.envio END WHERE ml_vendas.baixado=0`)
    .bind(String(o.id), o.status || '', d.comprador, d.resumo, d.total, d.tarifa, o.date_created || '', Date.now(), envio,
      String(o.shipping?.id || '')).run();
}

// Traz uma vez as vendas dos últimos `dias` antes da ligação, para a lista não começar vazia.
// A busca do ML já devolve a venda completa: uma chamada por página de 50.
export async function importarHistorico(env, db, dias = 60) {
  await garantirTabelas(db);
  const auth = await tokenValido(env, db);
  if (!auth || !auth.desde) return 0;
  // Desde o início do mês de 11 meses atrás (para o total de 12 meses) ou `dias` antes da ligação, o que vier antes.
  const m0 = mesesRecentes(new Date(), 12)[0].chave;
  const inicioMes = Date.UTC(Number(m0.slice(0, 4)), Number(m0.slice(5)) - 1, 1) + 3 * 3600000;
  const de = new Date(Math.min(inicioMes, new Date(auth.desde).getTime() - dias * 86400000)).toISOString();
  const feito = await ler(db, 'ml_historico');
  if (feito && feito.desde === auth.desde && feito.de && feito.de <= de) return 0;
  let total = 0;
  for (let offset = 0; offset < 1000; offset += 50) {
    const { data } = await ml(env, db, `/orders/search?seller=${auth.user_id}&order.date_created.from=${encodeURIComponent(de)}`
      + `&order.date_created.to=${encodeURIComponent(auth.desde)}&sort=date_desc&limit=50&offset=${offset}`);
    const lista = data.results || [];
    for (const o of lista) if (o.date_created && new Date(o.date_created) < new Date(auth.desde)) await registrarHistorico(db, o);
    total += lista.length;
    if (lista.length < 50 || offset + 50 >= (data.paging?.total ?? 0)) break;
  }
  await gravar(db, 'ml_historico', { desde: auth.desde, de, em: new Date().toISOString(), vendas: total });
  return total;
}

// Rede de segurança para notificações perdidas: revisa as vendas recentes (também roda pelo cron).
export async function buscarVendasRecentes(env, db, dias = 3) {
  await garantirTabelas(db);
  const auth = await tokenValido(env, db);
  if (!auth) return { revisadas: 0, novas: 0 };
  let historico = 0;
  try { historico = await importarHistorico(env, db); } catch (e) { console.error('ML histórico', e); }
  try { await atualizarEnvios(env, db); } catch (e) { console.error('ML envios', e); }
  try { await atualizarLiquidos(env, db); } catch (e) { console.error('ML líquidos', e); }
  const de = new Date(Math.max(Date.now() - dias * 86400000, new Date(auth.desde || 0).getTime())).toISOString();
  const { data } = await ml(env, db, `/orders/search?seller=${auth.user_id}&order.date_created.from=${encodeURIComponent(de)}&sort=date_desc&limit=50`);
  let novas = 0;
  for (const o of data.results || []) {
    try { if (await processarVenda(env, db, o.id)) novas++; } catch (e) { console.error('venda', o.id, e); }
  }
  return { revisadas: (data.results || []).length + historico, novas };
}

// ---------- painel ----------
export async function estado(env, db, origem) {
  await garantirTabelas(db);
  const auth = await ler(db, 'ml_auth');
  const { results } = await db.prepare(`SELECT v.*, r.code AS pedido FROM ml_vendas v LEFT JOIN records r ON r.id=v.record_id
    ORDER BY v.criado_em DESC LIMIT 100`).all();
  return {
    configurado: configurado(env),
    conta: auth ? { apelido: auth.apelido, user_id: auth.user_id, desde: auth.desde } : null,
    retorno: `${origem}/ml/retorno`, notificacoes: `${origem}/ml/notificacoes`,
    vendas: results.map((v) => ({ ...v, baixas: undefined })),
    ...(await resumoVendas(db, 'ml_vendas', ['cancelled', 'invalid', 'payment_required', 'payment_in_process', 'pending_cancel'],
      new Date(), 'COALESCE(liquido, total - tarifa)')),
  };
}

// Anúncios ativos da conta, para vincular a produtos sem copiar códigos.
export async function anuncios(env, db) {
  const auth = await tokenValido(env, db);
  if (!auth) throw new UserError('Conta do Mercado Livre não conectada.');
  const { data: ids } = await ml(env, db, `/users/${auth.user_id}/items/search?status=active&limit=100`);
  const lista = ids.results || [];
  const out = [];
  for (let i = 0; i < lista.length; i += 20) {
    const { data } = await ml(env, db, `/items?ids=${lista.slice(i, i + 20).join(',')}&attributes=id,title,price,available_quantity,permalink,thumbnail,seller_custom_field`);
    for (const r of data) if (r.code === 200) out.push(r.body);
  }
  return out;
}

export async function vincular(db, itemId, productId) {
  const [id] = normalizeMlItems(itemId);
  if (!id) throw new UserError('Informe o anúncio.');
  const store = new Store(db);
  const stmts = [];
  for (const p of await store.all('products')) {
    const atual = Array.isArray(p.ml_items) ? p.ml_items : [];
    const quer = p.id === productId;
    const tem = atual.includes(id);
    if (quer === tem) continue;
    const ml_items = quer ? [...atual, id] : atual.filter((x) => x !== id);
    stmts.push(db.prepare("UPDATE records SET payload=json_set(payload,'$.ml_items',json(?)) WHERE id=?").bind(JSON.stringify(ml_items), p.id));
  }
  if (productId != null && !(await store.get(productId))) throw new UserError('Produto não encontrado.');
  if (stmts.length) await db.batch(stmts);
}
