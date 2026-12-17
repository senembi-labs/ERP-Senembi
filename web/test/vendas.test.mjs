import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { itensDoResumo, mesesRecentes, resumoVendas } from '../src/vendas.js';

test('meses recentes no horário de São Paulo', () => {
  assert.deepEqual(mesesRecentes(new Date('2026-12-17T04:00:00Z')).map((m) => m.nome), ['Outubro', 'Novembro', 'Dezembro']);
  assert.deepEqual(mesesRecentes(new Date('2027-01-01T02:00:00Z')).map((m) => m.chave), ['2026-10', '2026-11', '2026-12']);
});

test('itens do resumo', () => {
  assert.deepEqual(itensDoResumo('2× Kit 2 Mini Prensa, 1× Suporte, com vírgula'), [[2, 'Kit 2 Mini Prensa'], [1, 'Suporte, com vírgula']]);
});

test('faturamento por mês e mais vendidos, sem canceladas', async () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('CREATE TABLE ml_vendas (criado_em TEXT, total REAL, resumo TEXT, status TEXT)');
  const ins = raw.prepare('INSERT INTO ml_vendas VALUES (?,?,?,?)');
  ins.run('2026-10-18T15:35:00.000-04:00', 41.9, '1× Kit 4 Suporte', 'paid');
  ins.run('2026-11-08T18:46:00.000-04:00', 19.9, '1× Kit 2 Mini Prensa', 'paid');
  ins.run('2026-11-10T18:46:00.000-04:00', 59.7, '3× Kit 2 Mini Prensa', 'paid');
  ins.run('2026-11-11T18:46:00.000-04:00', 19.9, '1× Kit 2 Mini Prensa', 'cancelled');
  ins.run('2026-12-11T12:37:47.000-04:00', 24.9, '1× Suporte', 'paid');
  ins.run('2026-09-30T12:00:00.000-04:00', 99, '1× Velho', 'paid');
  const db = { prepare: (sql) => ({ bind: (...a) => ({ all: async () => ({ results: raw.prepare(sql).all(...a) }) }) }) };
  const r = await resumoVendas(db, 'ml_vendas', ['cancelled'], new Date('2026-12-17T04:00:00Z'));
  assert.deepEqual(r.faturamento, [{ mes: 'Outubro', total: 41.9, vendas: 1 }, { mes: 'Novembro', total: 79.6, vendas: 2 }, { mes: 'Dezembro', total: 24.9, vendas: 1 }]);
  assert.deepEqual(r.mais_vendidos[0], { nome: 'Kit 2 Mini Prensa', qtd: 4 });
});
