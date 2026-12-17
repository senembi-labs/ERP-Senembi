// Resumo da página Vendas: faturamento por mês (mês atual e os dois anteriores) e itens mais vendidos.
// Vale para ml_vendas e shopee_vendas (mesmas colunas). Vendas canceladas não contam.
const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

// Mês da venda no horário de São Paulo (as datas vêm com fuso do marketplace ou em UTC).
function mesSP(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const sp = new Date(d.getTime() - 3 * 3600000);
  return `${sp.getUTCFullYear()}-${String(sp.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function mesesRecentes(agora = new Date(), n = 3) {
  const sp = new Date(agora.getTime() - 3 * 3600000);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(sp.getUTCFullYear(), sp.getUTCMonth() - i, 1));
    out.push({ chave: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`, nome: MESES[d.getUTCMonth()] });
  }
  return out;
}

// "2× Kit 2 Mini Prensa, 1× Suporte" → [[2,'Kit 2 Mini Prensa'],[1,'Suporte']]
export function itensDoResumo(resumo) {
  return String(resumo || '').split(/, (?=\d+× )/).map((p) => p.match(/^(\d+)× (.+)$/)).filter(Boolean)
    .map((m) => [Number(m[1]), m[2].trim()]);
}

export async function resumoVendas(db, tabela, canceladas, agora = new Date()) {
  const meses = mesesRecentes(agora);
  const inicio = new Date(Date.UTC(Number(meses[0].chave.slice(0, 4)), Number(meses[0].chave.slice(5)) - 1, 1) + 3 * 3600000 - 86400000).toISOString().slice(0, 10);
  const marcas = canceladas.map(() => '?').join(',');
  const { results } = await db.prepare(`SELECT criado_em, total, resumo FROM ${tabela} WHERE criado_em >= ? AND status NOT IN (${marcas})`)
    .bind(inicio, ...canceladas).all();
  const fat = Object.fromEntries(meses.map((m) => [m.chave, { mes: m.nome, total: 0, vendas: 0 }]));
  const itens = new Map();
  for (const r of results) {
    const f = fat[mesSP(r.criado_em)];
    if (!f) continue;
    f.total += Number(r.total) || 0;
    f.vendas++;
    for (const [q, nome] of itensDoResumo(r.resumo)) itens.set(nome, (itens.get(nome) || 0) + q);
  }
  return {
    faturamento: meses.map((m) => ({ ...fat[m.chave], total: Math.round(fat[m.chave].total * 100) / 100 })),
    mais_vendidos: [...itens].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nome, qtd]) => ({ nome, qtd })),
  };
}
