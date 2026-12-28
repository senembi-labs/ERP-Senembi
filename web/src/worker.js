// ERP Senembi — Cloudflare Worker
// 1) Pede usuário e senha (ERP_USUARIO / ERP_SENHA) para tudo: páginas e API.
// 2) /api/*: cadastros, orçamentos, Kanban, parâmetros, importação e exportação no D1 (binding DB).
// 3) /ml/* e /shopee/*: login e avisos de venda do Mercado Livre e da Shopee (src/mercadolivre.js, src/shopee.js).
//    /site/*: pedidos (webhook do WooCommerce) e visitas/carrinhos da loja virtual senembi.com.br (src/site.js).
//    /google/*: login do Google para os ganhos do AdMob, do YouTube e da Workana (página Digital Products, src/google.js).
// 4) O resto vem da pasta public/ (binding ASSETS).
import { DEFAULT_RATES, KINDS, Store, UserError } from './core.js';
import * as ML from './mercadolivre.js';
import * as SP from './shopee.js';
import * as SITE from './site.js';
import * as GOOGLE from './google.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

// ---------- login com formulário + cookie de sessão (30 dias) ----------
const COOKIE = 'erp_sessao';
const DIAS = 30;
const enc = new TextEncoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(env, texto) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.ERP_USUARIO + '\u0000' + env.ERP_SENHA),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(texto)));
}
async function iguais(a, b) {
  // comparação em tempo constante (compara os hashes)
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return crypto.subtle.timingSafeEqual ? crypto.subtle.timingSafeEqual(ha, hb) : b64url(ha) === b64url(hb);
}
function lerCookie(request, nome) {
  for (const parte of (request.headers.get('Cookie') || '').split(';')) {
    const [k, ...v] = parte.trim().split('=');
    if (k === nome) return v.join('=');
  }
  return null;
}
async function sessaoValida(request, env) {
  const v = lerCookie(request, COOKIE);
  if (!v) return false;
  const [exp, sig] = v.split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return iguais(sig, await hmac(env, exp));
}
async function novaSessao(env) {
  const exp = String(Date.now() + DIAS * 86400000);
  return `${COOKIE}=${exp}.${await hmac(env, exp)}; Path=/; Max-Age=${DIAS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}

const ARQUIVOS_PUBLICOS = new Set([
  '/logo.png', '/icon.png', '/favicon.ico', '/favicon-32.png', '/apple-touch-icon.png',
  '/apple-touch-icon-precomposed.png', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest',
]);

function paginaLogin(erro = '') {
  return new Response(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex"><title>Senembi T-Labs | ERP</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="apple-mobile-web-app-title" content="ERP Senembi">
<style>
:root{--bg:#edf5f1;--card:#fff;--text:#183831;--muted:#60776b;--line:#cddfd3;--accent:#228659;--bad:#963d35;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0e1a17;--card:#152521;--text:#e3efe9;--muted:#9bb5a8;--line:#29413a;--accent:#4cc38a;--bad:#f0a49a;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:16px}
form{width:100%;max-width:340px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px;display:grid;gap:14px}
.brand{background:#153b36;border-radius:10px;padding:10px;display:grid;place-items:center}
.brand img{max-width:100%;height:56px}
h1{margin:0;font-size:20px}
label{display:grid;gap:4px;font-size:13px;color:var(--muted)}
input{width:100%;min-height:44px;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:10px 12px;font:16px inherit}
input:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button{min-height:44px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:600 16px inherit;cursor:pointer}
.err{color:var(--bad);font-size:14px;margin:0}
</style></head><body>
<form method="post" action="/login">
  <div class="brand"><img src="/logo.png" alt="Senembi T-Labs"></div>
  <h1>ERP · Entrar</h1>
  ${erro ? `<p class="err" role="alert">${erro}</p>` : ''}
  <label>Usuário<input name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required></label>
  <label>Senha<input name="password" type="password" autocomplete="current-password" required></label>
  <button type="submit">Entrar</button>
</form>
</body></html>`, {
    status: erro ? 401 : 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
  });
}

// Página pública exigida pelo Google para publicar o app OAuth (AdMob, YouTube e Gmail).
function paginaPrivacidade() {
  return new Response(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Política de Privacidade | ERP Senembi</title>
<style>:root{color-scheme:light dark}body{max-width:680px;margin:0 auto;padding:24px 16px;font:16px/1.55 system-ui,sans-serif}h1{font-size:24px}h2{font-size:18px;margin-top:24px}</style>
</head><body>
<h1>Política de Privacidade do ERP Senembi</h1>
<p>O ERP Senembi é um sistema interno da Senembi T-Labs, de uso restrito ao próprio titular. Não há cadastro aberto ao público.</p>
<h2>Dados do Google</h2>
<p>Quando o titular conecta a própria conta Google, o ERP lê, somente para consulta:</p>
<ul>
<li>do AdMob: identificação da conta, ganhos estimados, impressões, cliques e nomes dos apps;</li>
<li>do YouTube: nome do canal, número de inscritos, visualizações, tempo assistido, receita estimada e títulos dos vídeos;</li>
<li>do Gmail: os e-mails automáticos enviados pela Workana (workana.com) sobre propostas, garantias, pagamentos e saques, e o endereço da conta. O ERP não abre outros e-mails. Ele guarda só o projeto, o cliente, o valor e a data, nunca o texto da mensagem.</li>
</ul>
<p>Esses dados servem apenas para mostrar os relatórios ao titular dentro do ERP. Eles não são vendidos, compartilhados com terceiros nem usados para publicidade. O ERP não altera nada nas contas conectadas.</p>
<h2>Armazenamento e exclusão</h2>
<p>A autorização e os números ficam no banco de dados do ERP, hospedado na Cloudflare e protegido por login. O botão <strong>Desconectar</strong>, na página Digital Products, apaga esses dados e cancela a autorização. O acesso também pode ser removido em <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>.</p>
<p>O uso das informações recebidas das APIs do Google segue a <a href="https://developers.google.com/terms/api-services-user-data-policy">Política de Dados do Usuário dos Serviços de API do Google</a>, incluindo os requisitos de uso limitado.</p>
</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' } });
}

// ---------- API ----------
async function corpo(request) {
  try { return await request.json(); } catch { throw new UserError('JSON inválido.'); }
}
const SAVERS = { filaments: 'saveFilament', components: 'saveComponent', products: 'saveProduct',
  orders: 'saveOrder', projects: 'saveProject' };

async function api(request, env, path, ctx) {
  const store = new Store(env.DB);
  const m = request.method;
  let r;
  if (path === '/api/estado' && m === 'GET') {
    const data = { settings: await store.settings(), rates: Object.keys(DEFAULT_RATES), tasks: await store.tasks() };
    for (const k of KINDS) data[k] = await store.all(k);
    return json(data);
  }
  if ((r = path.match(/^\/api\/registros\/(\w+)(?:\/(\d+))?$/)) && KINDS.includes(r[1])) {
    const id = r[2] ? Number(r[2]) : null;
    if (m === 'POST' && id == null) return json({ id: await store[SAVERS[r[1]]](await corpo(request), null) }, 201);
    if (m === 'PUT' && id != null) return json({ id: await store[SAVERS[r[1]]](await corpo(request), id) });
    if (m === 'DELETE' && id != null) {
      const old = await store.get(id);
      if (!old || old.kind !== r[1]) return json({ erro: 'Registro não encontrado.' }, 404);
      await store.remove(id);
      return json({ ok: true });
    }
  }
  if (path === '/api/produtos/simular' && m === 'POST') {
    const b = await corpo(request);
    return json(await store.productQuote(b, b.id == null ? null : Number(b.id)));
  }
  if ((r = path.match(/^\/api\/projetos\/(\d+)\/tarefas$/)) && m === 'POST') {
    const b = await corpo(request);
    await store.addTask(Number(r[1]), b.title, b.due);
    return json({ ok: true }, 201);
  }
  if ((r = path.match(/^\/api\/tarefas\/(\d+)$/))) {
    if (m === 'PATCH') { await store.taskStatus(Number(r[1]), (await corpo(request)).status); return json({ ok: true }); }
    if (m === 'DELETE') { await store.deleteTask(Number(r[1])); return json({ ok: true }); }
  }
  if (path === '/api/parametros' && m === 'PUT') {
    await store.saveSettings(await corpo(request));
    return json(await store.settings());
  }
  if (path === '/api/exportar' && m === 'GET') {
    const res = json(await store.exportAll());
    res.headers.set('Content-Disposition', `attachment; filename="erp-senembi-${new Date().toISOString().slice(0, 10)}.json"`);
    return res;
  }
  if (path === '/api/importar' && m === 'POST') {
    const b = await corpo(request);
    if (b.confirmar !== 'SUBSTITUIR') throw new UserError('Confirme a substituição dos dados.');
    return json(await store.importAll(b.dados));
  }
  if (path.startsWith('/api/ml/')) return apiMercadoLivre(request, env, path, m);
  if (path.startsWith('/api/shopee/')) return apiShopee(request, env, path, m);
  if (path.startsWith('/api/digital/')) return apiDigital(request, env, path, m);
  if (path === '/api/site/estado' && m === 'GET') return json(await SITE.estado(env, env.DB, new URL(request.url).origin));
  if (path === '/api/site/buscar' && m === 'POST') return json(await SITE.atualizar(env, env.DB));
  if (path === '/api/site/lidas' && m === 'POST') { await SITE.marcarLidas(env.DB); return json({ ok: true }); }
  return json({ erro: 'Rota não encontrada.' }, 404);
}

async function apiMercadoLivre(request, env, path, m) {
  const db = env.DB;
  const origem = new URL(request.url).origin;
  if (path === '/api/ml/estado' && m === 'GET') return json(await ML.estado(env, db, origem));
  if (path === '/api/ml/buscar' && m === 'POST') return json(await ML.buscarVendasRecentes(env, db, 7));
  if (path === '/api/ml/anuncios' && m === 'GET') return json(await ML.anuncios(env, db));
  if (path === '/api/ml/vinculo' && m === 'PUT') {
    const b = await corpo(request);
    await ML.vincular(db, b.item_id, b.product_id == null || b.product_id === '' ? null : Number(b.product_id));
    return json({ ok: true });
  }
  if (path === '/api/ml/desconectar' && m === 'POST') {
    await ML.garantirTabelas(db);
    await db.prepare("DELETE FROM integracoes WHERE key='ml_auth'").run();
    return json({ ok: true });
  }
  return json({ erro: 'Rota não encontrada.' }, 404);
}

async function apiShopee(request, env, path, m) {
  const db = env.DB;
  if (path === '/api/shopee/estado' && m === 'GET') return json(await SP.estado(env, db, new URL(request.url).origin));
  if (path === '/api/shopee/buscar' && m === 'POST') return json(await SP.buscarVendasRecentes(env, db, 7));
  if (path === '/api/shopee/anuncios' && m === 'GET') return json(await SP.anuncios(env, db));
  if (path === '/api/shopee/vinculo' && m === 'PUT') {
    const b = await corpo(request);
    await SP.vincular(db, b.item_id, b.product_id == null || b.product_id === '' ? null : Number(b.product_id));
    return json({ ok: true });
  }
  if (path === '/api/shopee/desconectar' && m === 'POST') {
    await SP.garantirTabelas(db);
    await db.prepare("DELETE FROM integracoes WHERE key='shopee_auth'").run();
    return json({ ok: true });
  }
  return json({ erro: 'Rota não encontrada.' }, 404);
}

async function apiDigital(request, env, path, m) {
  const db = env.DB;
  if (path === '/api/digital/estado' && m === 'GET') return json(await GOOGLE.estado(env, db, new URL(request.url).origin));
  const r = path.match(/^\/api\/digital\/(\w+)\/(atualizar|desconectar)$/);
  if (r && m === 'POST' && GOOGLE.servicoValido(r[1])) {
    if (r[2] === 'atualizar') await GOOGLE.atualizar(env, db, r[1]);
    else await GOOGLE.desconectar(db, r[1]);
    return json({ ok: true });
  }
  return json({ erro: 'Rota não encontrada.' }, 404);
}

// Google (AdMob, YouTube e Gmail da Workana): as duas rotas exigem a sessão do ERP. O serviço vai no state assinado.
async function googleRotas(request, env, ctx, url) {
  if (!(await sessaoValida(request, env))) return new Response(null, { status: 303, headers: { Location: '/login' } });
  if (!GOOGLE.configurado(env)) return new Response('Crie GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no Cloudflare antes de conectar.', { status: 503 });
  const conectar = url.pathname.match(/^\/google\/conectar\/(\w+)$/);
  if (conectar && GOOGLE.servicoValido(conectar[1])) {
    const base = `${conectar[1]}.${Date.now() + 15 * 60000}`;
    const state = `${base}.${await hmac(env, 'google:' + base)}`;
    return new Response(null, { status: 303, headers: { Location: GOOGLE.urlAutorizacao(env, url.origin, conectar[1], state), 'Cache-Control': 'no-store' } });
  }
  if (url.pathname === '/google/retorno') {
    const [servico, exp, sig] = String(url.searchParams.get('state') || '').split('.');
    if (!sig || !(Number(exp) > Date.now()) || !GOOGLE.servicoValido(servico) || !(await iguais(sig, await hmac(env, `google:${servico}.${exp}`)))) {
      return new Response('Pedido de conexão expirado ou inválido. Volte ao ERP e clique em Conectar de novo.', { status: 400 });
    }
    const code = url.searchParams.get('code');
    if (!code) return new Response(`O Google não autorizou: ${url.searchParams.get('error') || 'sem código'}`, { status: 400 });
    try {
      await GOOGLE.concluirLogin(env, env.DB, servico, code, url.origin);
    } catch (e) {
      console.error(e);
      return new Response(`Não foi possível conectar: ${e.message}`, { status: 502 });
    }
    // Se a primeira busca falhar, a conta fica conectada e a página mostra o motivo.
    try { await GOOGLE.atualizar(env, env.DB, servico); } catch (e) { console.error('Google', servico, e); }
    return new Response(null, { status: 303, headers: { Location: '/#digital', 'Cache-Control': 'no-store' } });
  }
  return new Response('Não encontrado.', { status: 404 });
}

// Shopee: /shopee/notificacoes é pública (a Shopee chama sem login) e confere a assinatura do push
// (cabeçalho Authorization). A Shopee exige resposta 2xx com corpo vazio, rápida: processa depois.
async function shopeeRotas(request, env, ctx, url) {
  if (url.pathname === '/shopee/notificacoes') {
    if (request.method === 'POST' && env.DB && SP.configurado(env)) {
      const texto = await request.text();
      ctx.waitUntil(SP.receberPush(env, env.DB, request.url, texto, request.headers.get('Authorization'))
        .catch((e) => console.error('Shopee push', e)));
    }
    return new Response(null, { status: 200 });
  }
  if (!(await sessaoValida(request, env))) return new Response(null, { status: 303, headers: { Location: '/login' } });
  if (!SP.configurado(env)) return new Response('Crie SHOPEE_PARTNER_ID e SHOPEE_PARTNER_KEY no Cloudflare antes de conectar.', { status: 503 });
  if (url.pathname === '/shopee/conectar') {
    const exp = String(Date.now() + 15 * 60000);
    const state = `${exp}.${await hmac(env, 'shopee:' + exp)}`;
    const retorno = `${url.origin}/shopee/retorno?state=${encodeURIComponent(state)}`;
    return new Response(null, { status: 303, headers: { Location: await SP.urlAutorizacao(env, retorno), 'Cache-Control': 'no-store' } });
  }
  if (url.pathname === '/shopee/retorno') {
    const [exp, sig] = String(url.searchParams.get('state') || '').split('.');
    if (!exp || !sig || !(Number(exp) > Date.now()) || !(await iguais(sig, await hmac(env, 'shopee:' + exp)))) {
      return new Response('Pedido de conexão expirado ou inválido. Volte ao ERP e clique em Conectar de novo.', { status: 400 });
    }
    const code = url.searchParams.get('code');
    if (!code) return new Response('A Shopee não autorizou (sem código).', { status: 400 });
    try {
      await SP.garantirTabelas(env.DB);
      await SP.concluirLogin(env, env.DB, code, url.searchParams.get('shop_id'));
    } catch (e) {
      console.error(e);
      return new Response(`Não foi possível conectar: ${e.message}`, { status: 502 });
    }
    return new Response(null, { status: 303, headers: { Location: '/#vendas', 'Cache-Control': 'no-store' } });
  }
  return new Response('Não encontrado.', { status: 404 });
}

// Loja virtual: as duas rotas são públicas. /site/evento recebe o script do rodapé do site (só da origem
// senembi.com.br) e /site/pedido recebe os webhooks do WooCommerce (assinatura HMAC conferida em site.js).
// Respondem sempre rápido; o processamento continua depois da resposta.
async function siteRotas(request, env, ctx, url) {
  const origin = request.headers.get('Origin') || '';
  const cors = { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
  if (url.pathname === '/site/evento') {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method === 'POST' && env.DB) {
      const texto = await request.text();
      ctx.waitUntil(SITE.receberEvento(env, env.DB, request, texto).catch((e) => console.error('Site evento', e)));
    }
    return new Response(null, { status: 204, headers: cors });
  }
  if (url.pathname === '/site/pedido') {
    if (request.method === 'POST' && env.DB) {
      const texto = await request.text();
      const assinatura = request.headers.get('X-WC-Webhook-Signature');
      ctx.waitUntil(SITE.receberWebhook(env, env.DB, texto, assinatura).catch((e) => console.error('Site pedido', e)));
    }
    return json({ ok: true });
  }
  return new Response('Não encontrado.', { status: 404 });
}

// Mercado Livre: /ml/notificacoes é pública (o ML chama sem login); o resto exige a sessão do ERP.
// A notificação só traz o id da venda; os dados vêm sempre da API com o nosso token, então uma
// notificação falsa no máximo faz o Worker consultar uma venda que não é da conta (e é ignorada).
async function mercadoLivre(request, env, ctx, url) {
  if (url.pathname === '/ml/notificacoes') {
    if (request.method !== 'POST') return json({ ok: true });
    const n = await request.json().catch(() => ({}));
    const pedido = String(n.resource || '').match(/^\/orders\/(\d+)$/);
    if (env.DB && ML.configurado(env) && n.topic === 'orders_v2' && String(n.application_id) === String(env.ML_APP_ID) && pedido) {
      // O ML exige resposta em até 500 ms: processa depois de responder.
      ctx.waitUntil(ML.processarVenda(env, env.DB, pedido[1]).catch((e) => console.error('ML notificação', e)));
    }
    return json({ ok: true });
  }
  if (!(await sessaoValida(request, env))) return new Response(null, { status: 303, headers: { Location: '/login' } });
  if (!ML.configurado(env)) return new Response('Crie ML_APP_ID e ML_CLIENT_SECRET no Cloudflare antes de conectar.', { status: 503 });
  if (url.pathname === '/ml/conectar') {
    const exp = String(Date.now() + 15 * 60000);
    const state = `${exp}.${await hmac(env, 'ml:' + exp)}`;
    // PKCE sem guardar nada: o code_verifier é derivado do state assinado e refeito no retorno.
    const desafio = b64url(await crypto.subtle.digest('SHA-256', enc.encode(await hmac(env, 'mlpkce:' + state))));
    return new Response(null, { status: 303, headers: { Location: ML.urlAutorizacao(env, url.origin, state, desafio), 'Cache-Control': 'no-store' } });
  }
  if (url.pathname === '/ml/retorno') {
    const state = String(url.searchParams.get('state') || '');
    const [exp, sig] = state.split('.');
    if (!exp || !sig || !(Number(exp) > Date.now()) || !(await iguais(sig, await hmac(env, 'ml:' + exp)))) {
      return new Response('Pedido de conexão expirado ou inválido. Volte ao ERP e clique em Conectar de novo.', { status: 400 });
    }
    const code = url.searchParams.get('code');
    if (!code) return new Response(`O Mercado Livre não autorizou: ${url.searchParams.get('error') || 'sem código'}`, { status: 400 });
    try {
      await ML.garantirTabelas(env.DB);
      await ML.concluirLogin(env, env.DB, code, url.origin, await hmac(env, 'mlpkce:' + state));
    } catch (e) {
      console.error(e);
      return new Response(`Não foi possível conectar: ${e.message}`, { status: 502 });
    }
    return new Response(null, { status: 303, headers: { Location: '/#vendas', 'Cache-Control': 'no-store' } });
  }
  return new Response('Não encontrado.', { status: 404 });
}

// Sincronização do app desktop: autenticada por token (ERP_SYNC_TOKEN), não pelo login do navegador.
async function sincronizar(request, env) {
  if (!env.ERP_SYNC_TOKEN || env.ERP_SYNC_TOKEN.length < 24) {
    return json({ erro: 'Sincronização desligada: crie o segredo ERP_SYNC_TOKEN (mínimo 24 caracteres) no Cloudflare.' }, 503);
  }
  const auth = request.headers.get('Authorization') || '';
  if (!(await iguais(auth, `Bearer ${env.ERP_SYNC_TOKEN}`))) {
    await new Promise((r) => setTimeout(r, 800));
    return json({ erro: 'Token de sincronização inválido.' }, 401);
  }
  if (request.method !== 'POST') return json({ erro: 'Método não permitido.' }, 405);
  if (!env.DB) return json({ erro: 'Banco D1 ainda não ligado (binding DB).' }, 503);
  try {
    return json(await new Store(env.DB).sync(await corpo(request)));
  } catch (e) {
    if (e instanceof UserError || e instanceof SyntaxError) return json({ erro: e.message }, 400);
    console.error(e);
    return json({ erro: 'Erro interno ao sincronizar.' }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    // Sem usuário/senha configurados, nada é servido (falha fechada).
    if (!env.ERP_USUARIO || !env.ERP_SENHA) {
      return new Response('ERP bloqueado: configure ERP_USUARIO e ERP_SENHA no Cloudflare.', { status: 503 });
    }
    const url = new URL(request.url);
    // Navegador no endereço *.workers.dev vai para o domínio oficial: o login do ML/Shopee só aceita
    // o retorno cadastrado (erp.senembi.com). API, sincronização e avisos dos marketplaces continuam aqui.
    const oficial = env.ERP_DOMINIO || 'erp.senembi.com';
    if (url.hostname.endsWith('.workers.dev') && request.method === 'GET' && !url.pathname.startsWith('/api/')
      && !url.pathname.endsWith('/notificacoes')) {
      return new Response(null, { status: 301, headers: { Location: `https://${oficial}${url.pathname}${url.search}` } });
    }

    if (url.pathname === '/login') {
      if (request.method === 'POST') {
        const f = await request.formData();
        const okU = await iguais(String(f.get('username') || '').trim(), env.ERP_USUARIO);
        const okS = await iguais(String(f.get('password') || ''), env.ERP_SENHA);
        if (okU && okS) {
          return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': await novaSessao(env), 'Cache-Control': 'no-store' } });
        }
        await new Promise((r) => setTimeout(r, 800)); // freia tentativas
        return paginaLogin('Usuário ou senha incorretos.');
      }
      return (await sessaoValida(request, env))
        ? new Response(null, { status: 303, headers: { Location: '/' } })
        : paginaLogin();
    }
    if (url.pathname === '/privacidade') return paginaPrivacidade();
    if (url.pathname === '/api/sync') return sincronizar(request, env);
    if (url.pathname.startsWith('/ml/')) return mercadoLivre(request, env, ctx, url);
    if (url.pathname.startsWith('/google/')) return googleRotas(request, env, ctx, url);
    if (url.pathname.startsWith('/shopee/')) return shopeeRotas(request, env, ctx, url);
    if (url.pathname.startsWith('/site/')) return siteRotas(request, env, ctx, url);
    // Ícones e manifest ficam sem login: o iOS busca o apple-touch-icon sem cookie.
    if (ARQUIVOS_PUBLICOS.has(url.pathname)) return env.ASSETS.fetch(request);
    if (url.pathname === '/sair') {
      return new Response(null, { status: 303, headers: { Location: '/login', 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` } });
    }
    if (!(await sessaoValida(request, env))) {
      if (url.pathname.startsWith('/api/')) return json({ erro: 'Sessão expirada. Entre novamente.' }, 401);
      return new Response(null, { status: 303, headers: { Location: '/login', 'Cache-Control': 'no-store' } });
    }
    let res;
    if (url.pathname.startsWith('/api/')) {
      // Alterações só a partir do próprio site (o cookie SameSite=Lax já barra a maioria dos casos).
      const origin = request.headers.get('Origin');
      if (request.method !== 'GET' && origin && origin !== url.origin) return json({ erro: 'Origem não permitida.' }, 403);
      if (!env.DB) return json({ erro: 'Banco D1 ainda não ligado (binding DB).' }, 503);
      try {
        res = await api(request, env, url.pathname, ctx);
      } catch (e) {
        if (e instanceof UserError) res = json({ erro: e.message }, 400);
        else { console.error(e); res = json({ erro: 'Erro interno ao acessar o banco.' }, 500); }
      }
    } else {
      res = await env.ASSETS.fetch(request);
    }
    const out = new Response(res.body, res);
    out.headers.set('Cache-Control', 'no-store');
    out.headers.set('X-Robots-Tag', 'noindex');
    return out;
  },

  // A cada 30 min: revisa as vendas recentes (caso algum aviso se perca) e mantém os tokens renovados.
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    if (ML.configurado(env)) ctx.waitUntil(ML.buscarVendasRecentes(env, env.DB, 2).catch((e) => console.error('ML cron', e)));
    if (SP.configurado(env)) ctx.waitUntil(SP.buscarVendasRecentes(env, env.DB, 2).catch((e) => console.error('Shopee cron', e)));
    if (GOOGLE.configurado(env)) ctx.waitUntil(GOOGLE.atualizarVencidos(env, env.DB).catch((e) => console.error('Google cron', e)));
    ctx.waitUntil(SITE.atualizar(env, env.DB).catch((e) => console.error('Site cron', e)));
  },
};
