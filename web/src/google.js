// Página Digital Products: ganhos do AdMob, do canal do YouTube (os números do YT Studio) e da Workana (e-mails, src/workana.js).
//
// Variáveis no Cloudflare: GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET (um "ID do cliente OAuth" do tipo Aplicativo da Web).
// São conexões separadas (google_admob, google_youtube e google_workana), porque cada serviço pode estar em uma conta Google
// diferente, e no YouTube o Google pede para escolher o canal. O acesso é somente leitura.
// Tokens e números ficam na tabela `integracoes` do D1, fora da sincronização com o app desktop.
// Os relatórios são consultados no máximo a cada 3 h (cron) ou pelo botão Atualizar; a página lê a cópia gravada.
import { UserError } from './core.js';
import { mesesRecentes } from './vendas.js';
import * as WORKANA from './workana.js';

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const REVOGAR = 'https://oauth2.googleapis.com/revoke';
const ADMOB = 'https://admob.googleapis.com/v1';
const YT_ANALYTICS = 'https://youtubeanalytics.googleapis.com/v2/reports';
const YT_DATA = 'https://www.googleapis.com/youtube/v3';
const ESCOPO = 'https://www.googleapis.com/auth/';
const INTERVALO = 3 * 3600000;

const SERVICOS = {
  admob: { nome: 'AdMob', escopos: ['admob.readonly'], buscar: buscarAdmob },
  youtube: { nome: 'YouTube', escopos: ['youtube.readonly', 'yt-analytics.readonly', 'yt-analytics-monetary.readonly'], buscar: buscarYoutube },
  workana: { nome: 'Workana', escopos: ['gmail.readonly'], buscar: (token, p, antes) => WORKANA.buscar((url) => google(token, url), antes) },
};
export const servicoValido = (s) => Object.hasOwn(SERVICOS, s);
export const configurado = (env) => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

let esquemaPronto = false;
export async function garantirTabelas(db) {
  if (esquemaPronto) return;
  await db.prepare('CREATE TABLE IF NOT EXISTS integracoes (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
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

// ---------- OAuth ----------
export function urlAutorizacao(env, origem, servico, state) {
  const q = new URLSearchParams({ response_type: 'code', client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${origem}/google/retorno`,
    scope: SERVICOS[servico].escopos.map((e) => ESCOPO + e).join(' '), state,
    access_type: 'offline', prompt: 'consent select_account' }); // consent: garante o refresh_token também ao reconectar
  return `${AUTH}?${q}`;
}

async function pedirToken(env, campos) {
  const res = await fetch(TOKEN, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...campos }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const e = new UserError(`Google recusou o acesso: ${data.error_description || data.error || res.status}`);
    e.revogada = data.error === 'invalid_grant';
    throw e;
  }
  return data;
}

export async function concluirLogin(env, db, servico, code, origem) {
  const s = SERVICOS[servico];
  const t = await pedirToken(env, { grant_type: 'authorization_code', code, redirect_uri: `${origem}/google/retorno` });
  // Na tela do Google dá para desmarcar permissões uma a uma: sem todas, os relatórios falhariam depois.
  const dados = new Set(String(t.scope || '').split(' '));
  if (s.escopos.some((e) => !dados.has(ESCOPO + e))) {
    throw new UserError(`faltou marcar todas as permissões do ${s.nome} na tela do Google. Conecte de novo e marque todas.`);
  }
  if (!t.refresh_token) throw new UserError('o Google não enviou a autorização permanente. Conecte de novo.');
  await garantirTabelas(db);
  await gravar(db, `google_${servico}`, { access_token: t.access_token, refresh_token: t.refresh_token,
    expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000, desde: new Date().toISOString() });
  // Pode ser outra conta: descarta os números da anterior.
  await db.prepare('DELETE FROM integracoes WHERE key=?').bind(`digital_${servico}`).run();
}

export async function desconectar(db, servico) {
  await garantirTabelas(db);
  const auth = await ler(db, `google_${servico}`);
  await db.prepare('DELETE FROM integracoes WHERE key IN (?,?)').bind(`google_${servico}`, `digital_${servico}`).run();
  if (auth) await fetch(REVOGAR, { method: 'POST', body: new URLSearchParams({ token: auth.refresh_token }) }).catch(() => {});
}

async function tokenValido(env, db, servico) {
  const auth = await ler(db, `google_${servico}`);
  if (!auth) throw new UserError(`Conta do ${SERVICOS[servico].nome} não conectada.`);
  if (auth.expires_at - Date.now() > 5 * 60000) return auth.access_token;
  try {
    const t = await pedirToken(env, { grant_type: 'refresh_token', refresh_token: auth.refresh_token });
    await gravar(db, `google_${servico}`, { ...auth, access_token: t.access_token, refresh_token: t.refresh_token || auth.refresh_token,
      expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000, revogada: false });
    return t.access_token;
  } catch (e) {
    if (e.revogada) await gravar(db, `google_${servico}`, { ...auth, revogada: true });
    throw e;
  }
}

async function google(token, url, corpo) {
  const res = await fetch(url, { method: corpo ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(corpo ? { 'content-type': 'application/json' } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // O AdMob responde em lista (stream), inclusive nos erros.
    const erro = (Array.isArray(data) ? data[0] : data)?.error || {};
    const e = new UserError(`Google (${res.status}): ${erro.message || 'erro'}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

// ---------- datas ----------
// AdMob e YouTube fecham o dia no horário do Pacífico: usa a data de lá para não pedir um dia que ainda não começou.
export function periodo(agora = new Date()) {
  const fim = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(agora);
  const meses = mesesRecentes(new Date(`${fim}T12:00:00Z`), 12);
  return { inicio: `${meses[0].chave}-01`, fim, meses };
}
const menosDias = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
const r2 = (x) => Math.round(x * 100) / 100;

// ---------- AdMob ----------
const dataAdmob = (iso) => { const [year, month, day] = iso.split('-').map(Number); return { year, month, day }; };
const inteiro = (m, k) => Number(m[k]?.integerValue) || 0;
const micros = (m) => (Number(m.ESTIMATED_EARNINGS?.microsValue) || 0) / 1e6;

async function relatorioAdmob(token, conta, p, dimensions) {
  const data = await google(token, `${ADMOB}/${conta}/networkReport:generate`, { reportSpec: {
    dateRange: { startDate: dataAdmob(p.inicio), endDate: dataAdmob(p.fim) },
    dimensions, metrics: ['ESTIMATED_EARNINGS', 'IMPRESSIONS', 'CLICKS'],
    localizationSettings: { currencyCode: 'BRL', languageCode: 'pt-BR' } } });
  return (Array.isArray(data) ? data : [data]).filter((x) => x.row).map((x) => x.row);
}

async function buscarAdmob(token, p) {
  const { account = [] } = await google(token, `${ADMOB}/accounts`);
  if (!account.length) throw new UserError('Esta conta Google não tem AdMob. Conecte com o e-mail que você usa no AdMob.');
  const conta = account[0];
  const [porDia, porApp] = await Promise.all([relatorioAdmob(token, conta.name, p, ['DATE']), relatorioAdmob(token, conta.name, p, ['MONTH', 'APP'])]);
  return {
    conta: { nome: conta.publisherId || conta.name, moeda: conta.currencyCode || '' },
    dias: porDia.map(({ dimensionValues: d, metricValues: m = {} }) => ({
      dia: d.DATE.value.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3'), valor: micros(m), impressoes: inteiro(m, 'IMPRESSIONS'), cliques: inteiro(m, 'CLICKS') })),
    apps: porApp.map(({ dimensionValues: d, metricValues: m = {} }) => ({
      mes: d.MONTH.value.replace(/^(\d{4})(\d\d)$/, '$1-$2'), id: d.APP.value, nome: d.APP.displayLabel || d.APP.value,
      valor: micros(m), impressoes: inteiro(m, 'IMPRESSIONS') })),
  };
}

// ---------- YouTube ----------
async function relatorioYoutube(token, params) {
  const { rows = [], columnHeaders = [] } = await google(token, `${YT_ANALYTICS}?${new URLSearchParams({ ids: 'channel==MINE', currency: 'BRL', ...params })}`);
  return rows.map((r) => Object.fromEntries(columnHeaders.map((c, i) => [c.name, r[i]])));
}

async function buscarYoutube(token, p) {
  const { items = [] } = await google(token, `${YT_DATA}/channels?part=snippet,statistics&mine=true`);
  if (!items.length) throw new UserError('Esta conta Google não tem canal no YouTube. Conecte de novo e escolha o canal.');
  const canal = items[0];
  const faixa = { startDate: p.inicio, endDate: p.fim };
  const uso = await relatorioYoutube(token, { ...faixa, dimensions: 'day', sort: 'day', metrics: 'views,estimatedMinutesWatched,subscribersGained,subscribersLost' });
  // Canal fora do Programa de Parcerias: o relatório de receita é recusado (401/403), mas as visualizações continuam valendo.
  let receita = null;
  try { receita = await relatorioYoutube(token, { ...faixa, dimensions: 'day', sort: 'day', metrics: 'estimatedRevenue' }); }
  catch (e) { if (![400, 401, 403].includes(e.status)) throw e; console.error('YouTube receita', e.message); }
  const valor = new Map((receita || []).map((r) => [r.day, Number(r.estimatedRevenue) || 0]));
  const videos = await relatorioYoutube(token, { startDate: menosDias(p.fim, 27), endDate: p.fim, dimensions: 'video', sort: '-views',
    maxResults: '10', metrics: receita ? 'views,estimatedMinutesWatched,estimatedRevenue' : 'views,estimatedMinutesWatched' });
  const titulos = new Map();
  if (videos.length) {
    const r = await google(token, `${YT_DATA}/videos?part=snippet&id=${videos.map((v) => encodeURIComponent(v.video)).join(',')}`);
    for (const v of r.items || []) titulos.set(v.id, v.snippet?.title);
  }
  return {
    conta: { nome: canal.snippet?.title || canal.id, id: canal.id, inscritos: canal.statistics?.hiddenSubscriberCount ? null : Number(canal.statistics?.subscriberCount) || 0 },
    monetizado: receita !== null,
    dias: uso.map((r) => ({ dia: r.day, valor: valor.get(r.day) || 0, views: Number(r.views) || 0, minutos: Number(r.estimatedMinutesWatched) || 0,
      inscritos: (Number(r.subscribersGained) || 0) - (Number(r.subscribersLost) || 0) })),
    videos: videos.map((v) => ({ id: v.video, titulo: titulos.get(v.video) || 'Vídeo removido ou privado', views: Number(v.views) || 0,
      minutos: Number(v.estimatedMinutesWatched) || 0, valor: receita ? r2(Number(v.estimatedRevenue) || 0) : null })),
  };
}

// ---------- atualização ----------
export async function atualizar(env, db, servico, agora = new Date()) {
  await garantirTabelas(db);
  const chave = `digital_${servico}`;
  try {
    const token = await tokenValido(env, db, servico);
    const p = periodo(agora);
    const dados = await SERVICOS[servico].buscar(token, p, await ler(db, chave));
    await gravar(db, chave, { ...dados, em: agora.getTime(), tentativa: agora.getTime(), erro: null });
  } catch (e) {
    // Mantém os últimos números bons e mostra o motivo na página.
    if (await ler(db, `google_${servico}`)) {
      await gravar(db, chave, { ...(await ler(db, chave)), tentativa: agora.getTime(), erro: e instanceof UserError ? e.message : 'Falha ao consultar o Google.' });
    }
    throw e;
  }
}

export async function atualizarVencidos(env, db, agora = new Date()) {
  await garantirTabelas(db);
  for (const s of Object.keys(SERVICOS)) {
    const auth = await ler(db, `google_${s}`);
    if (!auth || auth.revogada) continue;
    const d = await ler(db, `digital_${s}`);
    // Workana: na primeira leitura pode sobrar e-mail para as próximas execuções, sem esperar as 3 h.
    if (d && !(d.pendentes && !d.erro) && agora.getTime() - d.tentativa < INTERVALO) continue;
    try { await atualizar(env, db, s, agora); } catch (e) { console.error('Google', s, e); }
  }
}

// ---------- painel ----------
function somar(linhas, campos) {
  const t = Object.fromEntries(campos.map((c) => [c, 0]));
  for (const l of linhas) for (const c of campos) t[c] += l[c] || 0;
  if ('valor' in t) t.valor = r2(t.valor);
  return t;
}

const CAMPOS = { admob: ['valor', 'impressoes', 'cliques'], youtube: ['valor', 'views', 'minutos', 'inscritos'], workana: ['valor'] };

export async function estado(env, db, origem, agora = new Date()) {
  await garantirTabelas(db);
  const p = periodo(agora);
  const mes = p.fim.slice(0, 7);
  const anterior = p.meses[10].chave;
  const out = { configurado: configurado(env), retorno: `${origem}/google/retorno`, servicos: {} };
  const porMes = {};
  for (const s of Object.keys(SERVICOS)) {
    const auth = await ler(db, `google_${s}`);
    const d = (auth && await ler(db, `digital_${s}`)) || {};
    const workana = s === 'workana' ? WORKANA.resumo(d) : null;
    const dias = workana?.dias || d.dias || [];
    const campos = CAMPOS[s];
    const do_ = (chave) => somar(dias.filter((x) => x.dia.startsWith(chave)), campos);
    porMes[s] = Object.fromEntries(p.meses.map((m) => [m.chave, do_(m.chave).valor]));
    const desde28 = menosDias(p.fim, 27);
    out.servicos[s] = {
      conectado: Boolean(auth), revogada: Boolean(auth?.revogada), conta: d.conta || null, em: d.em || null, erro: d.erro || null,
      mes: do_(mes), anterior: do_(anterior), dias28: somar(dias.filter((x) => x.dia >= desde28), campos),
      doze: somar(dias.filter((x) => x.dia >= p.inicio), campos),
      ...(s === 'youtube' ? { monetizado: d.monetizado ?? null, videos: d.videos || [] } : {}),
      ...(s === 'admob' ? { apps: resumoApps(d.apps || [], mes, p.meses) } : {}),
      ...(workana ? { ...workana, dias: undefined } : {}),
    };
  }
  out.meses = p.meses.map((m) => ({ chave: m.chave, nome: m.nome, ...Object.fromEntries(Object.keys(SERVICOS).map((s) => [s, porMes[s][m.chave]])) }));
  return out;
}

function resumoApps(linhas, mes, meses) {
  const validos = new Set(meses.map((m) => m.chave));
  const apps = new Map();
  for (const l of linhas) {
    if (!validos.has(l.mes)) continue;
    const a = apps.get(l.id) || { id: l.id, nome: l.nome, mes: 0, impressoes: 0, doze: 0 };
    a.doze += l.valor;
    if (l.mes === mes) { a.mes += l.valor; a.impressoes += l.impressoes; }
    apps.set(l.id, a);
  }
  return [...apps.values()].map((a) => ({ ...a, mes: r2(a.mes), doze: r2(a.doze), ecpm: a.impressoes ? r2((a.mes / a.impressoes) * 1000) : 0 }))
    .sort((a, b) => b.mes - a.mes || b.doze - a.doze);
}
