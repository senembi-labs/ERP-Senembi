// Ganhos da Workana na página Digital Products. A Workana não tem API pública: os números vêm dos e-mails
// automáticos que ela manda (proposta aceita, garantia depositada, valor liberado e saque), lidos pela Gmail API.
//
// Cada e-mail é lido uma vez só: o resultado fica em `eventos` (id do e-mail → dados), e apagar o e-mail não apaga o ganho.
// O texto do e-mail nunca é gravado. Ao mudar os padrões de `interpretar`, aumente VERSAO para reler tudo.
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const VERSAO = 1;
const POR_VEZ = 20; // o plano grátis da Cloudflare permite 50 chamadas externas por execução; o resto fica para a próxima
export const BUSCA = 'from:workana.com {"foi creditado em sua conta" "acabamos de enviar um pagamento" "garantiu o valor" "aceitou a sua proposta"'
  + ' subject:"Enviamos seu pagamento" subject:"sistema aceitou" subject:"foi garantida" subject:"Aceitaram a sua proposta"}';

const r2 = (x) => Math.round(x * 100) / 100;

// "1.250,00", "1,250.00" e "96,00": o último separador seguido de 1 ou 2 dígitos é o decimal.
export function numero(s) {
  const [, inteiro, dec] = String(s).replace(/[.,]+$/, '').match(/^([\d.,]*?)(?:[.,](\d{1,2}))?$/) || [];
  if (inteiro == null) return NaN;
  return Number(`${inteiro.replace(/[.,]/g, '') || '0'}.${dec || '0'}`);
}
const moeda = (s) => (/^(reais|brl|r\$)$/i.test(s.trim()) ? 'BRL' : s.trim());

// ---------- texto do e-mail ----------
function decodificar(data) {
  const bin = atob(String(data).replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
function parte(p, tipo) {
  if (!p) return null;
  if (p.mimeType === tipo && p.body?.data) return decodificar(p.body.data);
  for (const f of p.parts || []) { const t = parte(f, tipo); if (t) return t; }
  return null;
}
const ENTIDADES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const semTags = (html) => html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(style|head|script)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<(p|div|br|td|tr|h\d)\b[^>]*>/gi, ' ').replace(/<[^>]+>/g, '')
  .replace(/&(?:#(\d+)|(\w+));/g, (m, n, nome) => (n ? String.fromCodePoint(Number(n)) : ENTIDADES[nome] ?? m));
export function texto(payload) {
  const t = parte(payload, 'text/plain') || semTags(parte(payload, 'text/html') || '');
  return t.replace(/[\u034f\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}

// Devolve null quando o e-mail não está em nenhum dos formatos conhecidos.
export function interpretar(t) {
  let m = t.match(/liberou (parte de seus fundos no|integralmente os fundos do) projeto (.+?) O valor de (?:R?\$|[A-Z]{3}) ?([\d.,]+) \(([^)]+)\) foi creditado/);
  if (m) return { tipo: 'liberado', projeto: m[2], valor: numero(m[3]), moeda: moeda(m[4]), final: m[1].startsWith('integralmente') };
  m = t.match(/enviar um pagamento através do? (.+?) pelo valor de ([A-Z]{3}|R\$) ?([\d.,]+)/);
  if (m) return { tipo: 'saque', via: m[1], valor: numero(m[3]), moeda: moeda(m[2]) };
  m = t.match(/(?:^|, )([^,]+?) garantiu o valor (?:\S+ )?\((?:R?\$|[A-Z]{3}) ?([\d.,]+) \(([^)]+)\)\) de sua proposta no projeto (.+?)! /);
  if (m) return { tipo: 'garantia', cliente: m[1], projeto: m[4], valor: numero(m[2]), moeda: moeda(m[3]) };
  m = t.match(/Parabéns! ([^!]+?) aceitou a sua proposta de (?:R?\$|[A-Z]{3}) ?([\d.,]+) \(([^)]+)\) para o projec?to (.+?)\. Lembre-se/);
  if (m) return { tipo: 'proposta', cliente: m[1], projeto: m[4], valor: numero(m[2]), moeda: moeda(m[3]) };
  return null;
}

const diaSP = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
function lerMensagem(msg) {
  const de = msg.payload?.headers?.find((x) => x.name.toLowerCase() === 'from')?.value || '';
  if (!/@(?:[\w-]+\.)*workana\.com>?\s*$/i.test(de)) return null;
  const e = interpretar(texto(msg.payload));
  if (!e || !Number.isFinite(e.valor)) return null;
  const ts = Number(msg.internalDate);
  return { ...e, ts, dia: diaSP(ts) };
}

// `pedir(url)` é a chamada autenticada ao Google; `antes` é o que já estava gravado.
export async function buscar(pedir, antes) {
  const eventos = antes?.versao === VERSAO ? { ...antes.eventos } : {};
  const { emailAddress } = await pedir(`${GMAIL}/profile`);
  const { messages = [] } = await pedir(`${GMAIL}/messages?${new URLSearchParams({ q: BUSCA, maxResults: '500' })}`);
  const novos = messages.filter((m) => !Object.hasOwn(eventos, m.id));
  const lidos = await Promise.all(novos.slice(0, POR_VEZ).map((m) => pedir(`${GMAIL}/messages/${encodeURIComponent(m.id)}?format=full`)));
  for (const m of lidos) eventos[m.id] = lerMensagem(m);
  return { conta: { nome: emailAddress }, versao: VERSAO, eventos, pendentes: Math.max(0, novos.length - POR_VEZ) };
}

// ---------- números da página ----------
export function resumo(d) {
  const todos = Object.values(d.eventos || {});
  const lista = [];
  for (const e of todos.filter(Boolean).sort((a, b) => a.ts - b.ts)) {
    // A Workana às vezes manda o mesmo aviso duas vezes, no mesmo minuto.
    if (lista.some((x) => x.tipo === e.tipo && x.projeto === e.projeto && x.valor === e.valor && e.ts - x.ts < 5 * 60000)) continue;
    lista.push(e);
  }
  const reais = lista.filter((e) => e.moeda === 'BRL');
  const soma = (tipo) => r2(reais.filter((e) => e.tipo === tipo).reduce((t, e) => t + e.valor, 0));
  const projetos = new Map();
  for (const e of reais) {
    if (e.tipo === 'saque') continue;
    const p = projetos.get(e.projeto) || { nome: e.projeto, cliente: '', proposta: null, garantido: 0, recebido: 0, situacao: 'aguardando', ts: 0 };
    p.ts = e.ts;
    if (e.cliente) p.cliente = e.cliente;
    if (e.tipo === 'proposta') p.proposta = e.valor;
    if (e.tipo === 'garantia') { p.garantido = r2(p.garantido + e.valor); p.situacao = 'andamento'; }
    if (e.tipo === 'liberado') { p.recebido = r2(p.recebido + e.valor); p.situacao = e.final ? 'concluido' : 'andamento'; }
    projetos.set(e.projeto, p);
  }
  const saques = lista.filter((e) => e.tipo === 'saque');
  return {
    dias: reais.filter((e) => e.tipo === 'liberado').map((e) => ({ dia: e.dia, valor: e.valor })),
    // Saque em outra moeda (PayPal, Payoneer): não dá para descontar do saldo em reais.
    saldo: saques.every((e) => e.moeda === 'BRL') ? r2(soma('liberado') - soma('saque')) : null,
    sacado: soma('saque'), ultimoSaque: saques.at(-1) || null,
    projetos: [...projetos.values()].sort((a, b) => b.ts - a.ts),
    outraMoeda: lista.length - reais.length, naoLidos: todos.filter((e) => !e).length, pendentes: d.pendentes || 0,
  };
}
