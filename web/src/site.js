// Loja virtual Senembi (WordPress + WooCommerce em senembi.com.br).
//
// Como os dados chegam (nada de plugin novo no WordPress além de um script no rodapé):
// 1) Pedidos: webhooks do WooCommerce (order.created / order.updated) em POST /site/pedido,
//    assinados com HMAC-SHA256 (cabeçalho X-WC-Webhook-Signature, base64) com o segredo de `site_auth`.
//    Pedido pago (processing/completed) vira pedido no ERP e baixa o estoque, igual ML e Shopee.
// 2) Visitas, cliques em WhatsApp/e-mail e carrinhos: o script do rodapé do site (scriptRodape) manda
//    eventos para POST /site/evento. O carrinho vem da Store API do próprio WooCommerce, lida no navegador.
// 3) Mensagens: observação do cliente no pedido, cliques em "Chamar no WhatsApp"/"Enviar e-mail" e
//    avaliações de produtos (Store API pública, lida no cron).
// Tabelas site_* e a chave `site_auth` de `integracoes` ficam fora da sincronização com o desktop.
import { amount, Store } from './core.js';
import { resumoVendas } from './vendas.js';

export const SITE_PADRAO = 'https://senembi.com.br';
const PAGAS = new Set(['processing', 'completed']);
const CANCELADAS = new Set(['cancelled', 'refunded', 'failed']);
const DIA = 86400000;
const RETENCAO_DIAS = 400;

const ESQUEMA = [
  'CREATE TABLE IF NOT EXISTS integracoes (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS site_vendas (order_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT '',
    record_id INTEGER, baixado INTEGER NOT NULL DEFAULT 0, comprador TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
    resumo TEXT NOT NULL DEFAULT '', total REAL NOT NULL DEFAULT 0, tarifa REAL NOT NULL DEFAULT 0, frete REAL NOT NULL DEFAULT 0,
    liquido REAL, pagamento TEXT NOT NULL DEFAULT '', nota TEXT NOT NULL DEFAULT '', sem_vinculo TEXT NOT NULL DEFAULT '',
    baixas TEXT NOT NULL DEFAULT '[]', criado_em TEXT NOT NULL DEFAULT '', atualizado_em INTEGER NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS idx_site_vendas_criado ON site_vendas(criado_em)',
  `CREATE TABLE IF NOT EXISTS site_eventos (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, dia TEXT NOT NULL,
    vid TEXT NOT NULL DEFAULT '', tipo TEXT NOT NULL, caminho TEXT NOT NULL DEFAULT '', titulo TEXT NOT NULL DEFAULT '',
    origem TEXT NOT NULL DEFAULT '', disp TEXT NOT NULL DEFAULT '', pais TEXT NOT NULL DEFAULT '')`,
  'CREATE INDEX IF NOT EXISTS idx_site_eventos_ts ON site_eventos(ts)',
  `CREATE TABLE IF NOT EXISTS site_carrinhos (vid TEXT PRIMARY KEY, itens TEXT NOT NULL DEFAULT '[]', resumo TEXT NOT NULL DEFAULT '',
    total REAL NOT NULL DEFAULT 0, qtd INTEGER NOT NULL DEFAULT 0, email TEXT NOT NULL DEFAULT '', nome TEXT NOT NULL DEFAULT '',
    checkout INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'aberto', pedido TEXT NOT NULL DEFAULT '',
    criado_em INTEGER NOT NULL DEFAULT 0, atualizado_em INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS site_mensagens (id TEXT PRIMARY KEY, tipo TEXT NOT NULL, autor TEXT NOT NULL DEFAULT '',
    texto TEXT NOT NULL DEFAULT '', referencia TEXT NOT NULL DEFAULT '', nota INTEGER, criado_em TEXT NOT NULL DEFAULT '',
    lida INTEGER NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS idx_site_mensagens_criado ON site_mensagens(criado_em)',
];
let esquemaPronto = false;
export async function garantirTabelas(db) {
  if (esquemaPronto) return;
  await db.batch(ESQUEMA.map((s) => db.prepare(s)));
  esquemaPronto = true;
}

async function ler(db, key) {
  const row = await db.prepare('SELECT value FROM integracoes WHERE key=?').bind(key).first();
  return row ? JSON.parse(row.value) : null;
}
async function gravar(db, key, value) {
  return db.prepare('INSERT INTO integracoes VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .bind(key, JSON.stringify(value)).run();
}

export const siteUrl = (env) => String(env.SITE_URL || SITE_PADRAO).replace(/\/+$/, '');
const hostsPermitidos = (env) => {
  const h = new URL(siteUrl(env)).hostname.replace(/^www\./, '');
  return new Set([`https://${h}`, `https://www.${h}`]);
};

// Segredo dos webhooks: SITE_WEBHOOK_SECRET no Cloudflare ou, sem ele, um gerado e guardado no D1.
export async function configuracao(env, db) {
  await garantirTabelas(db);
  let cfg = await ler(db, 'site_auth');
  if (!cfg) {
    const b = crypto.getRandomValues(new Uint8Array(24));
    cfg = { secret: [...b].map((x) => x.toString(16).padStart(2, '0')).join(''), desde: new Date().toISOString() };
    await gravar(db, 'site_auth', cfg);
  }
  return { ...cfg, secret: env.SITE_WEBHOOK_SECRET || cfg.secret };
}

const enc = new TextEncoder();
async function hmacB64(chave, corpo) {
  const key = await crypto.subtle.importKey('raw', enc.encode(chave), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(corpo)));
  return btoa(String.fromCharCode(...sig));
}
export async function assinaturaValida(segredo, corpo, assinatura) {
  if (!assinatura || !segredo) return false;
  const esperado = await hmacB64(segredo, corpo);
  if (esperado.length !== assinatura.length) return false;
  let d = 0;
  for (let i = 0; i < esperado.length; i++) d |= esperado.charCodeAt(i) ^ assinatura.charCodeAt(i);
  return d === 0;
}

// ---------- vínculo item do site ↔ produto do ERP ----------
// SKU igual ao código (PRD-00007) ou SKU de variação que começa pelo código (PRD-00004-BRA).
export function acharProduto(produtos, item) {
  for (const s of [item.sku, item.parent_sku]) {
    const sku = String(s || '').trim().toUpperCase();
    if (!sku) continue;
    const exato = produtos.find((p) => p.code.toUpperCase() === sku);
    if (exato) return exato;
    const prefixo = produtos.filter((p) => sku.startsWith(p.code.toUpperCase() + '-'))
      .sort((a, b) => b.code.length - a.code.length)[0];
    if (prefixo) return prefixo;
  }
  return null;
}

const limpar = (s, n = 500) => String(s ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const nomeItem = (x) => {
  const extra = (x.meta_data || []).filter((m) => m && typeof m.display_value === 'string' && !String(m.key).startsWith('_'))
    .map((m) => limpar(m.display_value, 40));
  const nome = limpar(x.name, 160);
  return extra.length && !extra.every((e) => nome.includes(e)) ? `${nome} · ${extra.join(' ')}` : nome;
};

// ---------- pedidos (webhook do WooCommerce) ----------
export async function processarPedido(env, db, o) {
  if (!o || !o.id || !o.status || o.status === 'checkout-draft') return null;
  await garantirTabelas(db);
  const cfg = await configuracao(env, db);
  const orderId = String(o.number || o.id);
  const criado = o.date_created_gmt ? new Date(o.date_created_gmt + 'Z').toISOString()
    : (o.date_created ? new Date(o.date_created).toISOString() : new Date().toISOString());
  const status = String(o.status);
  const itens = (o.line_items || []).filter((x) => Number(x.quantity) > 0);
  const qtd = (x) => Number(x.quantity) || 1;
  const comprador = limpar([o.billing?.first_name, o.billing?.last_name].filter(Boolean).join(' '), 120) || 'cliente do site';
  const email = limpar(o.billing?.email, 120);
  const resumo = itens.map((x) => `${qtd(x)}× ${nomeItem(x)}`).join(', ');
  const total = amount(o.total || 0);
  const frete = amount(o.shipping_total || 0);
  const liquido = amount(Math.max(0, total - frete));
  const pagamento = limpar(o.payment_method_title, 80);
  const nota = limpar(o.customer_note, 1000);
  const agora = Date.now();

  if (nota) {
    await db.prepare(`INSERT INTO site_mensagens(id,tipo,autor,texto,referencia,criado_em) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET texto=excluded.texto`)
      .bind(`nota:${orderId}`, 'pedido', comprador, nota, `Pedido #${orderId}`, criado).run();
  }

  const antes = await db.prepare('SELECT * FROM site_vendas WHERE order_id=?').bind(orderId).first();
  // Mantém os dados do pedido sempre atualizados (status, valores, nota), sem mexer em baixado/baixas.
  await db.prepare(`INSERT INTO site_vendas(order_id,status,comprador,email,resumo,total,frete,liquido,pagamento,nota,criado_em,atualizado_em)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET status=excluded.status, comprador=excluded.comprador,
    email=excluded.email, resumo=excluded.resumo, total=excluded.total, frete=excluded.frete, liquido=excluded.liquido,
    pagamento=excluded.pagamento, nota=excluded.nota, atualizado_em=excluded.atualizado_em`)
    .bind(orderId, status, comprador, email, resumo, total, frete, liquido, pagamento, nota, criado, agora).run();

  // Carrinho do mesmo e-mail vira "comprou".
  if (email) {
    await db.prepare("UPDATE site_carrinhos SET status='comprou', pedido=? WHERE lower(email)=lower(?) AND status='aberto'")
      .bind(orderId, email).run();
  }
  const anteriorAoInicio = cfg.desde && new Date(criado) < new Date(cfg.desde);

  // 1) Pago e ainda não baixado: cria o pedido no ERP e baixa o estoque.
  if (PAGAS.has(status) && !anteriorAoInicio) {
    const reserva = await db.prepare('UPDATE site_vendas SET baixado=1 WHERE order_id=? AND baixado=0 RETURNING order_id').bind(orderId).first();
    if (!reserva) return null;
    const store = new Store(db);
    const produtos = await store.all('products');
    const linhas = [];
    const semVinculo = [];
    for (const x of itens) {
      const p = acharProduto(produtos, x);
      const unit = amount((Number(x.total) || 0) / qtd(x));
      if (!p) { semVinculo.push(`${x.sku || x.product_id} (${nomeItem(x)})`); continue; }
      const igual = linhas.find((l) => l.id === p.id);
      if (igual) igual.qty += qtd(x);
      else linhas.push({ id: p.id, code: p.code, name: p.name, qty: qtd(x), unit_sale: unit });
    }
    let recordId = null;
    const baixas = [];
    if (linhas.length) {
      try {
        recordId = await store.save('orders', `Site ${comprador}`.slice(0, 200), {
          items: linhas, summary: linhas.map((l) => `${l.qty}× ${l.name}`).join(', '),
          suggested: amount(linhas.reduce((t, l) => t + l.unit_sale * l.qty, 0)), manual_charge: '',
          charge: total, payment: 'Pago', origin: 'Site', site_order: orderId, site_shipping: frete,
        }, '', 'Aberto');
      } catch (e) {
        await db.prepare('UPDATE site_vendas SET baixado=0 WHERE order_id=?').bind(orderId).run();
        throw e;
      }
      await db.batch(linhas.map((l) => db.prepare(
        "UPDATE records SET payload=json_set(payload,'$.stock',COALESCE(json_extract(payload,'$.stock'),0)-?) WHERE id=? AND kind='products'")
        .bind(l.qty, l.id)));
      for (const l of linhas) baixas.push({ id: l.id, qty: l.qty });
    }
    await db.prepare('UPDATE site_vendas SET record_id=?, sem_vinculo=?, baixas=? WHERE order_id=?')
      .bind(recordId, semVinculo.join('; '), JSON.stringify(baixas), orderId).run();
    return { orderId, recordId };
  }

  // 2) Cancelado/reembolsado depois da baixa: devolve o estoque e cancela o pedido no ERP.
  if (CANCELADAS.has(status) && antes && antes.baixado) {
    const ok = await db.prepare('UPDATE site_vendas SET baixado=0 WHERE order_id=? AND baixado=1 RETURNING order_id').bind(orderId).first();
    if (!ok) return null;
    const stmts = JSON.parse(antes.baixas || '[]').map((b) => db.prepare(
      "UPDATE records SET payload=json_set(payload,'$.stock',COALESCE(json_extract(payload,'$.stock'),0)+?) WHERE id=? AND kind='products'")
      .bind(b.qty, b.id));
    if (antes.record_id) stmts.push(db.prepare("UPDATE records SET status='Cancelado' WHERE id=? AND kind='orders'").bind(antes.record_id));
    stmts.push(db.prepare("UPDATE site_vendas SET baixas='[]' WHERE order_id=?").bind(orderId));
    await db.batch(stmts);
    return { orderId, cancelada: true };
  }
  return null;
}

// Webhook do WooCommerce. O ping de criação vem como formulário (webhook_id=N) e só precisa de 200.
export async function receberWebhook(env, db, corpo, assinatura) {
  if (!corpo || !corpo.trim().startsWith('{')) return null;
  const cfg = await configuracao(env, db);
  if (!(await assinaturaValida(cfg.secret, corpo, assinatura))) return null;
  let o;
  try { o = JSON.parse(corpo); } catch { return null; }
  await gravar(db, 'site_auth', { ...(await ler(db, 'site_auth')), ultimo_webhook: new Date().toISOString() });
  return processarPedido(env, db, o);
}

// ---------- eventos do navegador (script do rodapé) ----------
const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse|pingdom|monitor|facebookexternalhit|whatsapp\/|curl|python|wget/i;
const TIPOS = new Set(['pagina', 'whatsapp', 'email', 'carrinho', 'pedido']);

export function origemDe(ref, siteHost) {
  let h;
  try { h = new URL(String(ref || '')).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
  if (!h || h === siteHost) return '';
  if (/(^|\.)google\./.test(h)) return 'Google';
  if (/instagram\.com$/.test(h)) return 'Instagram';
  if (/(facebook\.com|fb\.com|fb\.me)$/.test(h)) return 'Facebook';
  if (/(whatsapp\.com|wa\.me)$/.test(h)) return 'WhatsApp';
  if (/bing\.com$/.test(h)) return 'Bing';
  if (/mercadolivre\.com\.br$|mercadolibre\.com$/.test(h)) return 'Mercado Livre';
  if (/tiktok\.com$/.test(h)) return 'TikTok';
  if (/(youtube\.com|youtu\.be)$/.test(h)) return 'YouTube';
  if (/senembi\.com$/.test(h)) return '';
  return h.slice(0, 60);
}

const diaSP = (ms) => new Date(ms - 3 * 3600000).toISOString().slice(0, 10);

export async function receberEvento(env, db, request, corpo) {
  const origin = request.headers.get('Origin') || '';
  if (!hostsPermitidos(env).has(origin)) return false;
  const ua = request.headers.get('User-Agent') || '';
  if (!ua || BOT.test(ua) || corpo.length > 8000) return false;
  let d;
  try { d = JSON.parse(corpo); } catch { return false; }
  if (!d || !TIPOS.has(d.tipo)) return false;
  await garantirTabelas(db);
  const vid = String(d.vid || '').replace(/[^\w-]/g, '').slice(0, 64);
  const caminho = limpar(d.caminho, 200);
  const agora = Date.now();
  const siteHost = new URL(siteUrl(env)).hostname.replace(/^www\./, '');
  const disp = /Mobi|Android|iPhone|iPad/i.test(ua) ? 'celular' : 'computador';
  const pais = String(request.cf?.country || '').slice(0, 2);

  if (d.tipo === 'carrinho') {
    if (!vid) return false;
    const itens = (Array.isArray(d.itens) ? d.itens : []).slice(0, 30).map((i) => ({
      nome: limpar(i.nome, 160), sku: limpar(i.sku, 60), qtd: Math.max(1, Math.min(999, Number(i.qtd) || 1)), var: limpar(i.var, 80) }));
    const qtdTotal = itens.reduce((t, i) => t + i.qtd, 0);
    const resumo = itens.map((i) => `${i.qtd}× ${i.nome}${i.var && !i.nome.includes(i.var) ? ' · ' + i.var : ''}`).join(', ');
    const total = amount(Math.max(0, Number(d.total) || 0));
    const email = limpar(d.email, 120).toLowerCase();
    const nome = limpar(d.nome, 120);
    const checkout = d.checkout ? 1 : 0;
    if (!itens.length) {
      // Carrinho esvaziado sem compra: some da lista (quem comprou já foi marcado pelo evento "pedido").
      await db.prepare("DELETE FROM site_carrinhos WHERE vid=? AND status='aberto'").bind(vid).run();
      return true;
    }
    await db.prepare(`INSERT INTO site_carrinhos(vid,itens,resumo,total,qtd,email,nome,checkout,status,pedido,criado_em,atualizado_em)
      VALUES (?,?,?,?,?,?,?,?,'aberto','',?,?) ON CONFLICT(vid) DO UPDATE SET itens=excluded.itens, resumo=excluded.resumo,
      total=excluded.total, qtd=excluded.qtd, email=CASE WHEN excluded.email<>'' THEN excluded.email ELSE site_carrinhos.email END,
      nome=CASE WHEN excluded.nome<>'' THEN excluded.nome ELSE site_carrinhos.nome END,
      checkout=MAX(site_carrinhos.checkout, excluded.checkout),
      status=CASE WHEN site_carrinhos.status='comprou' AND site_carrinhos.resumo=excluded.resumo THEN 'comprou' ELSE 'aberto' END,
      criado_em=CASE WHEN site_carrinhos.status='comprou' AND site_carrinhos.resumo<>excluded.resumo THEN excluded.criado_em ELSE site_carrinhos.criado_em END,
      atualizado_em=excluded.atualizado_em`)
      .bind(vid, JSON.stringify(itens), resumo, total, qtdTotal, email, nome, checkout, agora, agora).run();
    await registrar(db, { ts: agora, vid, tipo: 'carrinho', caminho, disp, pais });
    return true;
  }
  if (d.tipo === 'pedido') {
    const pedido = String(d.pedido || '').replace(/\D/g, '').slice(0, 20);
    if (vid) {
      await db.prepare("UPDATE site_carrinhos SET status='comprou', pedido=? WHERE vid=?").bind(pedido, vid).run();
    }
    await registrar(db, { ts: agora, vid, tipo: 'pedido', caminho: pedido ? `#${pedido}` : '', disp, pais });
    return true;
  }
  if (d.tipo === 'whatsapp' || d.tipo === 'email') {
    // Clique em "Chamar no WhatsApp" / "Enviar e-mail": aparece em Mensagens como contato iniciado.
    await db.prepare('INSERT OR IGNORE INTO site_mensagens(id,tipo,autor,texto,referencia,criado_em) VALUES (?,?,?,?,?,?)')
      .bind(`${d.tipo}:${vid || agora}:${Math.floor(agora / 600000)}`, d.tipo, disp === 'celular' ? 'Visitante (celular)' : 'Visitante (computador)',
        d.tipo === 'whatsapp' ? 'Abriu uma conversa no WhatsApp pelo site.' : 'Clicou em enviar e-mail pelo site.', caminho,
        new Date(agora).toISOString()).run();
  }
  await registrar(db, { ts: agora, vid, tipo: d.tipo, caminho, titulo: limpar(d.titulo, 160), origem: origemDe(d.ref, siteHost), disp, pais });
  return true;
}

function registrar(db, e) {
  return db.prepare('INSERT INTO site_eventos(ts,dia,vid,tipo,caminho,titulo,origem,disp,pais) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(e.ts, diaSP(e.ts), e.vid || '', e.tipo, e.caminho || '', e.titulo || '', e.origem || '', e.disp || '', e.pais || '').run();
}

// ---------- avaliações (Store API pública) e limpeza — roda no cron ----------
export async function atualizar(env, db) {
  await garantirTabelas(db);
  let novas = 0;
  try {
    const res = await fetch(`${siteUrl(env)}/wp-json/wc/store/v1/products/reviews?per_page=20&orderby=date_gmt&order=desc`,
      { headers: { accept: 'application/json', 'user-agent': 'SenembiERP/1.0' } });
    if (res.ok) {
      for (const r of (await res.json()) || []) {
        const ok = await db.prepare(`INSERT OR IGNORE INTO site_mensagens(id,tipo,autor,texto,referencia,nota,criado_em)
          VALUES (?,?,?,?,?,?,?) RETURNING id`)
          .bind(`avaliacao:${r.id}`, 'avaliacao', limpar(r.reviewer, 120), limpar(r.review, 1000), limpar(r.product_name, 160),
            Number(r.rating) || null, r.date_created_gmt ? new Date(r.date_created_gmt + 'Z').toISOString() : new Date().toISOString()).first();
        if (ok) novas++;
      }
    }
  } catch (e) { console.error('Site avaliações', e); }
  await db.prepare('DELETE FROM site_eventos WHERE ts < ?').bind(Date.now() - RETENCAO_DIAS * DIA).run();
  await db.prepare("DELETE FROM site_carrinhos WHERE status<>'aberto' AND atualizado_em < ?").bind(Date.now() - 90 * DIA).run();
  return { novas };
}

// ---------- painel ----------
export async function visitas(db, agora = Date.now()) {
  const hoje = diaSP(agora);
  const de = (dias) => diaSP(agora - (dias - 1) * DIA);
  const um = (sql, ...a) => db.prepare(sql).bind(...a).first();
  const conta = async (dias) => um(`SELECT COUNT(DISTINCT CASE WHEN vid<>'' THEN vid END) AS visitantes,
    COUNT(*) AS paginas FROM site_eventos WHERE dia>=? AND tipo='pagina'`, de(dias));
  const [d1, d7, d30] = await Promise.all([conta(1), conta(7), conta(30)]);
  const { results: porDia } = await db.prepare(`SELECT dia, COUNT(DISTINCT vid) AS visitantes, COUNT(*) AS paginas
    FROM site_eventos WHERE tipo='pagina' AND dia>=? GROUP BY dia`).bind(de(14)).all();
  const mapa = Object.fromEntries(porDia.map((r) => [r.dia, r]));
  const dias = [];
  for (let i = 13; i >= 0; i--) { const d = diaSP(agora - i * DIA); dias.push({ dia: d, visitantes: mapa[d]?.visitantes || 0 }); }
  const lista = async (sql) => (await db.prepare(sql).bind(de(30)).all()).results;
  const [paginas, origens, funil, contatos] = await Promise.all([
    lista(`SELECT caminho, MAX(titulo) AS titulo, COUNT(*) AS vezes FROM site_eventos WHERE tipo='pagina' AND dia>=?
      GROUP BY caminho ORDER BY vezes DESC LIMIT 6`),
    lista(`SELECT CASE WHEN origem='' THEN 'Direto' ELSE origem END AS origem, COUNT(DISTINCT vid) AS visitantes FROM site_eventos
      WHERE tipo='pagina' AND dia>=? GROUP BY 1 ORDER BY visitantes DESC LIMIT 6`),
    lista(`SELECT COUNT(DISTINCT CASE WHEN tipo='pagina' THEN vid END) AS visitantes,
      COUNT(DISTINCT CASE WHEN tipo='pagina' AND caminho LIKE '/produto/%' THEN vid END) AS produto,
      COUNT(DISTINCT CASE WHEN tipo='carrinho' THEN vid END) AS carrinho,
      COUNT(DISTINCT CASE WHEN tipo='pagina' AND caminho LIKE '/finalizar-compra%' THEN vid END) AS checkout,
      COUNT(DISTINCT CASE WHEN tipo='pedido' THEN vid END) AS pedido FROM site_eventos WHERE dia>=? AND vid<>''`),
    lista(`SELECT tipo, COUNT(*) AS n FROM site_eventos WHERE tipo IN ('whatsapp','email') AND dia>=? GROUP BY tipo`),
  ]);
  const ult = await um('SELECT MAX(ts) AS ts FROM site_eventos');
  const n = (r) => ({ visitantes: Number(r?.visitantes) || 0, paginas: Number(r?.paginas) || 0 });
  return {
    hoje: { ...n(d1), dia: hoje }, semana: n(d7), mes: n(d30), dias,
    paginas: paginas.map((p) => ({ caminho: p.caminho, titulo: String(p.titulo || '').replace(/\s*[–|-]\s*Senembi.*$/i, ''), vezes: p.vezes })),
    origens, funil: funil[0] || {},
    contatos: Object.fromEntries(contatos.map((c) => [c.tipo, c.n])),
    ultimo_evento: ult?.ts ? new Date(ult.ts).toISOString() : null,
  };
}

export async function estado(env, db, origem) {
  const cfg = await configuracao(env, db);
  const [{ results: vendas }, { results: carrinhos }, { results: mensagens }] = await Promise.all([
    db.prepare(`SELECT v.order_id, v.status, v.comprador, v.resumo, v.total, v.tarifa, v.frete, v.liquido, v.pagamento, v.nota,
      v.sem_vinculo, v.criado_em, r.code AS pedido FROM site_vendas v LEFT JOIN records r ON r.id=v.record_id
      ORDER BY v.criado_em DESC LIMIT 30`).all(),
    // Sem checkout: parado há mais de 1 hora sem virar pedido (os últimos 30 dias).
    db.prepare(`SELECT vid, resumo, total, qtd, email, nome, checkout, criado_em, atualizado_em FROM site_carrinhos
      WHERE status='aberto' AND atualizado_em < ? AND atualizado_em > ? ORDER BY atualizado_em DESC LIMIT 30`)
      .bind(Date.now() - 3600000, Date.now() - 30 * DIA).all(),
    db.prepare('SELECT id, tipo, autor, texto, referencia, nota, criado_em, lida FROM site_mensagens ORDER BY criado_em DESC LIMIT 30').all(),
  ]);
  return {
    site: siteUrl(env), desde: cfg.desde, ultimo_webhook: cfg.ultimo_webhook || null,
    webhook: `${origem}/site/pedido`, segredo_definido: Boolean(cfg.secret),
    script: scriptRodape(origem),
    vendas, carrinhos, mensagens, nao_lidas: mensagens.filter((m) => !m.lida).length,
    visitas: await visitas(db),
    ...(await resumoVendas(db, 'site_vendas', ['cancelled', 'refunded', 'failed', 'pending', 'on-hold'], new Date(), 'COALESCE(liquido, total - frete)')),
  };
}

export async function marcarLidas(db) {
  await garantirTabelas(db);
  await db.prepare('UPDATE site_mensagens SET lida=1 WHERE lida=0').run();
}

// Script do rodapé do site (WPCode → HTML, Site Wide Footer). Não conta quem está logado com a barra
// de administração do WordPress (body.admin-bar), ou seja, o próprio Felipe.
export function scriptRodape(origem) {
  return `<script>
/* Senembi ERP: visitas, carrinho e contatos (sem cookies; id anônimo no navegador) */
(function(){
  if (navigator.webdriver || document.body.classList.contains('admin-bar')) return;
  var E = '${origem}/site/evento', v = '', ls = window.localStorage;
  try { v = ls.getItem('senembi_vid'); if (!v) { v = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2); ls.setItem('senembi_vid', v); } } catch (e) {}
  function env(d) {
    d.vid = v; d.caminho = location.pathname;
    var b = JSON.stringify(d);
    try { if (navigator.sendBeacon && navigator.sendBeacon(E, b)) return; } catch (e) {}
    try { fetch(E, { method: 'POST', body: b, keepalive: true, mode: 'cors' }); } catch (e) {}
  }
  var m = location.pathname.match(/order-received\\/(\\d+)/);
  if (m) { env({ tipo: 'pedido', pedido: m[1] }); try { ls.removeItem('senembi_cart'); } catch (e) {} }
  else env({ tipo: 'pagina', ref: document.referrer, titulo: document.title });
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null; if (!a) return;
    var h = a.getAttribute('href') || '';
    if (/wa\\.me|whatsapp\\.com/i.test(h)) env({ tipo: 'whatsapp' });
    else if (/^mailto:/i.test(h)) env({ tipo: 'email' });
  }, true);
  var checkout = /finalizar-compra|checkout/.test(location.pathname);
  function carrinho(emailDigitado) {
    if (m) return;
    var tem = /woocommerce_items_in_cart=1/.test(document.cookie);
    var antes = ''; try { antes = ls.getItem('senembi_cart') || ''; } catch (e) {}
    if (!tem) { if (antes) { env({ tipo: 'carrinho', itens: [] }); try { ls.removeItem('senembi_cart'); } catch (e) {} } return; }
    fetch('/wp-json/wc/store/v1/cart', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (c) {
      if (!c) return;
      var mu = Math.pow(10, (c.totals && c.totals.currency_minor_unit) || 2), b = c.billing_address || {};
      var itens = (c.items || []).map(function (i) { return { nome: i.name, sku: i.sku, qtd: i.quantity, var: (i.variation || []).map(function (x) { return x.value; }).join(' ') }; });
      var d = { tipo: 'carrinho', itens: itens, total: Number((c.totals || {}).total_price || 0) / mu, email: emailDigitado || b.email || '', nome: [b.first_name, b.last_name].filter(Boolean).join(' '), checkout: checkout };
      var chave = JSON.stringify([itens, d.email, d.nome, checkout]);
      if (chave === antes) return;
      try { ls.setItem('senembi_cart', chave); } catch (e) {}
      env(d);
    }).catch(function () {});
  }
  setTimeout(function () { carrinho(''); }, 1500);
  document.body.addEventListener('wc-blocks_added_to_cart', function () { setTimeout(function () { carrinho(''); }, 800); });
  document.body.addEventListener('wc-blocks_removed_from_cart', function () { setTimeout(function () { carrinho(''); }, 800); });
  if (window.jQuery) jQuery(document.body).on('added_to_cart removed_from_cart updated_cart_totals', function () { setTimeout(function () { carrinho(''); }, 800); });
  if (checkout) document.addEventListener('change', function (e) {
    var t = e.target; if (t && t.type === 'email' && /@.+\\./.test(t.value)) carrinho(t.value.trim());
  }, true);
})();
</script>`;
}
