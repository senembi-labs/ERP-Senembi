// Leitura dos e-mails da Workana. Os textos seguem o formato real, com projeto, cliente e valores fictícios.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as G from '../src/google.js';
import * as W from '../src/workana.js';

const RODAPE = '\n\nAbraços,\n\nEquipe Workana\n\nCentro de ajuda ( http://ayuda.workana.com )';
const liberado = (v, final) => `Workana\n( http://www.workana.com )\n\nOlá Fulano,\n\nO sistema liberou ${final ? 'integralmente os fundos do' : 'parte de seus fundos no'} projeto Suporte de\nParede - Modelo 2.0\n\nO valor de $${v} (Reais) foi creditado em sua conta.${RODAPE}`;
const garantia = `O trabalho pode começar! ͏ ͏\n\nWorkana ( http://www.workana.com )\n\nOlá Fulano,\n\nBeltrano da Silva garantiu o valor integral ($1.150,00 (Reais)) de sua proposta no projeto Suporte de Parede - Modelo 2.0!\n\nVocê pode agora começar.${RODAPE}`;
const proposta = `Olá Fulano\n\nParabéns! Cliente Dois aceitou a sua proposta de $250,00 (Reais) para\no projecto Caixa para Placa. Lembre-se que para começar${RODAPE}`;
const saque = `Olá Fulano\n\nNós acabamos de enviar um pagamento através do MercadoPago pelo valor de\nBRL 800,00.\n\nLembre-se que os pagamentos enviados através de Mercado Pago serão convertidos`;

const b64 = (s) => Buffer.from(s).toString('base64url');
const msg = (id, data, corpo, de = 'Equipe Workana <ola@workana.com>', html = false) => ({ id, internalDate: String(Date.parse(data)),
  payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: de }], parts: [{ mimeType: html ? 'text/html' : 'text/plain', body: { data: b64(corpo) } }] } });

const AGORA = new Date('2026-12-28T15:00:00Z');
const env = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs' };
function d1() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('CREATE TABLE integracoes (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), first: async () => raw.prepare(sql).get(...args) ?? null, run: async () => raw.prepare(sql).run(...args) });
  return { prepare: (sql) => stmt(sql) };
}
function mock(mensagens) {
  const lidas = [];
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    const res = (b) => new Response(JSON.stringify(b));
    if (u.host === 'oauth2.googleapis.com') return res({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.readonly' });
    if (u.pathname.endsWith('/profile')) return res({ emailAddress: 'conta@example.com' });
    if (u.pathname.endsWith('/messages')) { assert.match(u.searchParams.get('q'), /^from:workana\.com /); return res(mensagens.length ? { messages: mensagens.map(({ id }) => ({ id })) } : {}); }
    lidas.push(u.pathname.split('/').pop());
    return res(mensagens.find((m) => m.id === lidas.at(-1)));
  };
  return lidas;
}
async function conectar(db) { await G.concluirLogin(env, db, 'workana', 'c', 'https://erp.senembi.com'); }
const ver = async (db) => { const st = await G.estado(env, db, 'https://erp.senembi.com', AGORA); return { st, w: st.servicos.workana }; };

const CONTRATO = [
  msg('g', '2026-11-19T19:23:00Z', garantia), msg('p', '2026-12-10T17:07:00Z', proposta, 'Equipe Workana <noreply-pt@workana.com>'),
  msg('l1', '2026-12-01T02:50:00Z', liberado('800,00')), // 30/11 às 23:50 em São Paulo
  msg('l2', '2026-12-11T02:50:00Z', liberado('60,00')), msg('l3', '2026-12-22T02:50:00Z', liberado('60,00', true)), msg('s', '2026-12-23T14:45:00Z', saque),
];

test('números nos formatos brasileiro e americano', () => {
  assert.deepEqual(['96,00', '1.250,00', '1,250.00', '1.250', '120,00.', '7'].map(W.numero), [96, 1250, 1250, 1250, 120, 7]);
});

test('contrato completo: liberado por mês de São Paulo, saldo e projetos', async () => {
  const db = d1();
  mock(CONTRATO);
  await conectar(db);
  await G.atualizar(env, db, 'workana', AGORA);
  const { st, w } = await ver(db);
  assert.equal(w.mes.valor, 120);
  assert.equal(w.anterior.valor, 800);
  assert.equal(w.saldo, 120);
  assert.equal(w.ultimoSaque.dia, '2026-12-23');
  assert.deepEqual(w.projetos.map((p) => [p.nome, p.cliente, p.situacao, p.proposta, p.garantido, p.recebido]), [
    ['Suporte de Parede - Modelo 2.0', 'Beltrano da Silva', 'concluido', null, 1150, 920], ['Caixa para Placa', 'Cliente Dois', 'aguardando', 250, 0, 0]]);
  assert.deepEqual(st.meses.slice(-2).map((m) => m.workana), [800, 120]);
  assert.equal(w.naoLidos, 0);
  const gravado = (await db.prepare("SELECT value FROM integracoes WHERE key='digital_workana'").first()).value;
  assert.ok(!gravado.includes('Abraços')); // o texto do e-mail não é gravado
});

test('cada e-mail é lido uma vez, aviso repetido não soma em dobro e e-mail apagado continua valendo', async () => {
  const db = d1();
  mock([...CONTRATO, msg('l3b', '2026-12-22T02:50:20Z', liberado('60,00', true))]);
  await conectar(db);
  await G.atualizar(env, db, 'workana', AGORA);
  const lidas = mock([]);
  await G.atualizar(env, db, 'workana', AGORA);
  assert.equal(lidas.length, 0);
  assert.equal((await ver(db)).w.mes.valor, 120);
});

test('HTML sem texto simples, remetente falso, formato novo e outra moeda', async () => {
  const db = d1();
  mock([
    msg('h', '2026-12-05T12:00:00Z', `<head><style>p{}</style></head><p>O sistema liberou parte de seus fundos no projeto <strong>Peça &amp; Base</strong></p><p>O valor de $10,00 (Reais) foi creditado em sua conta.</p>`, undefined, true),
    msg('f', '2026-12-05T12:00:00Z', liberado('999,00'), 'Workana <ola@workana.com.golpe.net>'),
    msg('n', '2026-12-06T12:00:00Z', 'Texto novo que ninguém conhece'),
    msg('u', '2026-12-07T12:00:00Z', liberado('50,00').replace('(Reais)', '(USD)')),
  ]);
  await conectar(db);
  await G.atualizar(env, db, 'workana', AGORA);
  const { w } = await ver(db);
  assert.equal(w.mes.valor, 10);
  assert.equal(w.projetos[0].nome, 'Peça & Base');
  assert.equal(w.naoLidos, 2);
  assert.equal(w.outraMoeda, 1);
});

test('muitos e-mails: lê 20 por vez e o cron continua sem esperar 3 horas', async () => {
  const db = d1();
  const dia = (i) => `2026-12-${String((i % 25) + 1).padStart(2, '0')}T${10 + Math.floor(i / 25)}:00:00Z`;
  mock(Array.from({ length: 30 }, (_, i) => msg('m' + i, dia(i), liberado('10,00'))));
  await conectar(db);
  await G.atualizar(env, db, 'workana', AGORA);
  assert.equal((await ver(db)).w.pendentes, 10);
  await G.atualizarVencidos(env, db, new Date(AGORA.getTime() + 30 * 60000));
  const { w } = await ver(db);
  assert.equal(w.pendentes, 0);
  assert.equal(w.mes.valor, 300);
});
