// ERP Senembi — interface web. Os cálculos são feitos no Worker (src/core.js); aqui só formulários e listas.

const PAGES = [
  ['filaments', 'Filamentos'], ['components', 'Materiais Eletrônicos'], ['products', 'Produtos'],
  ['orders', 'Pedidos'], ['projects', 'Projetos'], ['vendas', 'Vendas'], ['digital', 'Digital Products'], ['settings', 'Informações adicionais'],
  ['calendar', 'Calendário'], ['pending', 'Tarefas Pendentes'], ['processo', 'Processo de Produtos'],
];
const MATERIALS = ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PA-CF', 'Outro'];
const PRODUCT_TYPES = ['Impresso', 'Eletrônico', 'Mecatrônico'];
const ORDER_STATUS = ['Aberto', 'Em produção', 'Pronto', 'Entregue', 'Cancelado'];
const PAYMENT_STATUS = ['Pendente', 'Parcial', 'Pago'];
const PROJECT_STATUS = ['Planejamento', 'Em desenvolvimento', 'Validação', 'Concluído', 'Cancelado'];
const OPEN_STATUS = new Set(['A fazer', 'Em andamento', 'Aberto', 'Em produção', 'Pronto']);
const SETTINGS = [['kwh', 'Tarifa de energia (R$/kWh)'], ['printer_w', 'Potência média da impressora (W)'],
  ['profit', 'Lucro padrão (%)'], ['modeling_hour', 'Hora de modelagem padrão (R$/h)'],
  ['electronics_hour', 'Hora eletrônica padrão (R$/h)'], ['technical_hour', 'Hora técnica de projetos (R$/h)']];
const MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

let state = null;
// Endereços antigos (#mercadolivre) abrem a página Vendas.
const hashPage = () => { const k = location.hash.slice(1); return k === 'mercadolivre' ? 'vendas' : k; };
let page = PAGES.some(([k]) => k === hashPage()) ? hashPage() : 'vendas'; // página inicial: Vendas
let month = new Date(); month.setDate(1);
const filters = {};

// ---------- utilitários ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const money = (v) => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const br = (n) => (n === '' || n == null ? '' : String(n).replace('.', ','));
const showDate = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}

async function api(path, method = 'GET', body) {
  const res = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  if (res.status === 401) { location.href = '/login'; throw new Error('Sessão expirada.'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.erro || `Erro ${res.status}`);
  return data;
}
async function reload() { state = await api('/api/estado'); render(); }

// ---------- campos de formulário ----------
function field(label, input, full = false) {
  return h('label', { class: 'field' + (full ? ' full' : '') }, h('span', {}, label), input);
}
const input = (name, value = '', attrs = {}) => h('input', { name, value: value ?? '', autocomplete: 'off', ...attrs });
const numInput = (name, value) => input(name, br(value), { inputmode: 'decimal' });
const select = (name, options, value) => h('select', { name }, options.map((o) => h('option', { value: o, selected: o === value }, o)));
const section = (title) => h('div', { class: 'section' }, title);

function checklist(name, records, selected = [], withQty = null) {
  const box = h('div', { class: 'checks' });
  if (!records.length) box.append(h('div', { class: 'empty' }, 'Nenhum item cadastrado.'));
  for (const r of records) {
    const qty = withQty ? withQty.get(r.id) : null;
    const cb = h('input', { type: 'checkbox', name, value: r.id, checked: selected.includes(r.id) || qty != null });
    const row = h('div', { class: 'check' }, h('label', {}, cb, `${r.code} · ${r.name}`));
    if (withQty) {
      const q = h('input', { type: 'number', min: '1', step: 'any', 'data-qty': r.id, value: br(qty ?? 1), 'aria-label': `Quantidade de ${r.name}` });
      row.append(q);
    }
    box.append(row);
  }
  return box;
}
const checkedIds = (form, name) => [...form.querySelectorAll(`input[name="${name}"]:checked`)].map((x) => Number(x.value));
const checkedQty = (form, name) => checkedIds(form, name).map((id) => ({ id, qty: form.querySelector(`[data-qty="${id}"]`).value }));

// ---------- diálogo ----------
const dlg = document.getElementById('dlg');
const dlgForm = document.getElementById('dlg-form');
function openDialog(title, body, { onSave, onDelete, extra, saveLabel = 'Salvar cadastro' } = {}) {
  const err = h('p', { class: 'err', hidden: true, role: 'alert' });
  const save = onSave ? h('button', { class: 'btn primary', type: 'submit' }, saveLabel) : null;
  dlgForm.replaceChildren(...[
    h('h2', { class: 'dlg-title' }, title),
    onSave ? h('p', { class: 'dlg-sub' }, 'Preencha os dados abaixo para salvar o cadastro.') : null,
    err, body,
    h('div', { class: 'footer' },
      h('div', { class: 'left' },
        onDelete ? h('button', { class: 'btn danger', type: 'button', onclick: async () => {
          if (!confirm('Excluir este registro?')) return;
          try { await onDelete(); dlg.close(); await reload(); toast('Registro excluído.'); } catch (e) { showErr(e); }
        } }, 'Excluir') : null,
        extra || null),
      h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, onSave ? 'Cancelar' : 'Fechar'),
      save)].filter(Boolean));
  function showErr(e) { err.textContent = e.message; err.hidden = false; err.scrollIntoView({ block: 'nearest' }); }
  dlgForm.onsubmit = async (ev) => {
    ev.preventDefault();
    if (!onSave) return;
    save.disabled = true; err.hidden = true;
    try { await onSave(new FormData(dlgForm)); dlg.close(); await reload(); toast('Cadastro salvo.'); }
    catch (e) { showErr(e); }
    finally { save.disabled = false; }
  };
  dlg.showModal();
  dlgForm.scrollTop = 0;
  return { showErr };
}
const fd = (form) => Object.fromEntries(form.entries());

// ---------- cadastros ----------
function filament(old) {
  const g = (k, d = '') => (old ? old[k] ?? d : d);
  openDialog('Filamento' + (old ? ` · ${old.code}` : ''), h('div', { class: 'grid' },
    section('Identificação'),
    field('Material', select('material', MATERIALS, g('material', 'PLA'))),
    field('Descrição (cor, fabricante, acabamento)', input('name', g('name'), { required: true })),
    section('Estoque e custos'),
    field('Peso de filamento no carretel (g)', numInput('reel_g', g('reel_g', 1000))),
    field('Valor do carretel (R$)', numInput('value', g('value'))),
    field('Densidade (g/cm³)', numInput('density', g('density', 1.24))),
    field('Fornecedor', input('supplier', g('supplier')))),
  { onSave: (f) => saveRecord('filaments', old, fd(f)), onDelete: old && (() => api(`/api/registros/filaments/${old.id}`, 'DELETE')) });
}

function component(old) {
  const g = (k, d = '') => (old ? old[k] ?? d : d);
  openDialog('Material eletrônico' + (old ? ` · ${old.code}` : ''), h('div', { class: 'grid' },
    section('Identificação'),
    field('Nome (Arduino, ESP32, transistor...)', input('name', g('name'), { required: true })),
    field('Descrição', input('description', g('description'))),
    section('Compra e referência'),
    field('Quantidade no pacote', numInput('quantity', g('quantity', 1))),
    field('Valor do pacote (R$)', numInput('package_value', g('package_value'))),
    field('Fornecedor', input('supplier', g('supplier'))),
    field('Link do datasheet (https://...)', input('datasheet', g('datasheet'), { type: 'url' })),
    old?.datasheet ? h('p', { class: 'full' }, h('a', { href: old.datasheet, target: '_blank', rel: 'noopener noreferrer' }, 'Abrir datasheet')) : null),
  { onSave: (f) => saveRecord('components', old, fd(f)), onDelete: old && (() => api(`/api/registros/components/${old.id}`, 'DELETE')) });
}

function product(old) {
  const s = state.settings;
  const g = (k, d = '') => (old ? old[k] ?? d : d);
  const detail = h('div', { class: 'grid full' });
  const quote = h('div', { class: 'quote' });
  const type = select('type', PRODUCT_TYPES, g('type', 'Impresso'));
  let currentType = type.value;
  const sameType = () => old && old.type === currentType;

  function draw() {
    currentType = type.value;
    const keep = (k, d) => (sameType() ? g(k, d) : d);
    if (currentType === 'Impresso') {
      detail.replaceChildren(
        field('Filamentos possíveis', checklist('filament_ids', state.filaments, keep('filament_ids', [])), true),
        field('Peso de filamento por unidade (g)', numInput('weight_g', keep('weight_g', 0))),
        field('Tempo de impressão por unidade (min)', numInput('print_minutes',
          sameType() ? Math.round((old.print_minutes ?? (Number(old.print_hours) || 0) * 60) * 100) / 100 : 0)),
        field('Horas de modelagem por unidade', numInput('labor_hours', keep('labor_hours', 0))),
        field('Hora de modelagem (R$/h)', numInput('hour_rate', keep('hour_rate', s.modeling_hour))));
    } else if (currentType === 'Eletrônico') {
      const qty = new Map((keep('parts', [])).map((p) => [p.id, p.qty]));
      detail.replaceChildren(
        field('Componentes e quantidades por unidade', checklist('parts', state.components, [], qty), true),
        field('Tempo de preparo (h)', numInput('prep_hours', keep('prep_hours', 0))),
        field('Hora técnica (R$/h)', numInput('hour_rate', keep('hour_rate', s.electronics_hour))));
    } else {
      const options = state.products.filter((p) => ['Impresso', 'Eletrônico'].includes(p.type) && p.id !== old?.id);
      detail.replaceChildren(
        field('Produtos impressos e eletrônicos do conjunto', checklist('product_ids', options, keep('product_ids', [])), true),
        field('Horas de montagem/integração', numInput('assembly_hours', keep('assembly_hours', 0))),
        field('Hora técnica (R$/h)', numInput('hour_rate', keep('hour_rate', s.technical_hour))));
    }
    detail.append(h('div', { class: 'note' }, 'O orçamento é recalculado ao salvar. Materiais = filamento (peso × valor do carretel ÷ peso do carretel, usando o filamento mais caro por grama entre os marcados) + itens adicionais (quantidade × custo de cada). Custo = materiais + energia + trabalho; preço = custo × (1 + lucro/100).'));
    simulate();
  }
  const collect = () => {
    const f = new FormData(dlgForm);
    const b = fd(f);
    b.filament_ids = checkedIds(dlgForm, 'filament_ids');
    b.product_ids = checkedIds(dlgForm, 'product_ids');
    b.parts = currentType === 'Eletrônico' ? checkedQty(dlgForm, 'parts') : [];
    b.id = old?.id ?? null;
    return b;
  };
  async function simulate() {
    clearTimeout(simulate.t);
    simulate.t = setTimeout(async () => {
      try {
        const q = await api('/api/produtos/simular', 'POST', collect());
        // Materiais = filamento (ou componentes/produtos) + custo adicional (embalagem, parafuso...).
        const qtd = Number(q.additional_qty ?? 1) || 0;
        const extra = Math.round(qtd * (Number(q.additional_cost) || 0) * 100) / 100;
        const base = Math.round((q.material - extra) * 100) / 100;
        const adic = qtd === 1 ? money(extra) : `${br(qtd)} × ${money(q.additional_cost)}`;
        const detalhe = extra ? `${currentType === 'Impresso' ? 'filamento' : 'itens'} ${money(base)} + adicional ${adic}` : '';
        quote.replaceChildren(...[['Materiais', q.material, detalhe], ['Energia', q.energy], ['Trabalho', q.labor], ['Custo', q.cost], ['Preço sugerido', q.sale]]
          .map(([l, v, d]) => h('div', {}, h('small', {}, l), h('b', {}, money(v)), d ? h('small', {}, d) : null)));
      } catch (e) { quote.replaceChildren(h('div', { class: 'full' }, h('small', {}, 'Prévia do orçamento'), h('span', {}, e.message))); }
    }, 350);
  }
  type.addEventListener('change', draw);
  const body = h('div', { class: 'grid', oninput: simulate, onchange: simulate },
    section('Dados do produto'),
    field('Nome do produto', input('name', g('name'), { required: true })),
    field('Tipo de produto', type),
    field('Lucro sobre o custo (%)', numInput('profit', g('profit', s.profit)), true),
    section('Composição e produção'), detail,
    section('Itens adicionais'),
    field('Quantidade por unidade do produto', numInput('additional_qty', g('additional_qty', 1))),
    field('Descrição (bucha, parafuso...)', input('additional_items', g('additional_items'))),
    field('Custo de cada item adicional (R$)', numInput('additional_cost', g('additional_cost', 0))),
    section('Estoque e vendas online'),
    field('Estoque (unidades prontas)', input('stock', g('stock', 0), { inputmode: 'numeric' })),
    field('Anúncios do Mercado Livre (MLB…, separados por vírgula)', input('ml_items', (g('ml_items', []) || []).join(', '), { placeholder: 'MLB1234567890' })),
    field('Anúncios da Shopee (número ou link, separados por vírgula)', input('shopee_items', (g('shopee_items', []) || []).join(', '), { placeholder: '23456789012' })),
    h('p', { class: 'note full' }, 'Cada venda paga de um anúncio vinculado cria um pedido e baixa o estoque. Também vincula sozinho quando o SKU do anúncio é o código do produto (ex.: ' + (old?.code || 'PRD-00001') + ').'),
    section('Prévia do orçamento'), quote);
  openDialog('Produto' + (old ? ` · ${old.code}` : ''), body, {
    onSave: () => saveRecord('products', old, collect()),
    onDelete: old && (() => api(`/api/registros/products/${old.id}`, 'DELETE')) });
  draw();
}

function order(old) {
  const g = (k, d = '') => (old ? old[k] ?? d : d);
  const qty = new Map((g('items', [])).map((x) => [x.id, x.qty]));
  const total = h('p', { class: 'note' });
  const update = () => {
    const prices = new Map(state.products.map((p) => [p.id, p.sale]));
    const frozen = new Map((g('items', [])).map((x) => [x.id, x.unit_sale]));
    const sum = checkedQty(dlgForm, 'items').reduce((t, x) => t + (frozen.get(x.id) ?? prices.get(x.id) ?? 0) * (Number(String(x.qty).replace(',', '.')) || 0), 0);
    total.textContent = `Valor sugerido: ${money(sum)}. Itens já existentes no pedido mantêm o preço unitário da criação.`;
  };
  openDialog('Pedido' + (old ? ` · ${old.code}` : ''), h('div', { class: 'grid', oninput: update, onchange: update },
    section('Cliente e entrega'),
    field('Cliente', input('name', g('name'), { required: true })),
    field('Entrega', input('due', g('due'), { type: 'date' })),
    section('Produtos do pedido'),
    field('Produtos e quantidades', checklist('items', state.products, [], qty), true),
    total,
    section('Acompanhamento e cobrança'),
    field('Status', select('status', ORDER_STATUS, g('status', 'Aberto'))),
    field('Pagamento', select('payment', PAYMENT_STATUS, g('payment', 'Pendente'))),
    field('Cobrança manual (R$) · opcional', input('manual_charge', g('manual_charge'), { inputmode: 'decimal' }), true)),
  { onSave: (f) => saveRecord('orders', old, { ...fd(f), items: checkedQty(dlgForm, 'items') }),
    onDelete: old && (() => api(`/api/registros/orders/${old.id}`, 'DELETE')) });
  update();
}

function project(old) {
  const s = state.settings;
  const g = (k, d = '') => (old ? old[k] ?? d : d);
  const spec = select('specialization', ['Hora técnica geral', ...state.rates], g('specialization', 'Hora técnica geral'));
  const rate = numInput('rate', g('rate', s.technical_hour));
  if (!old) spec.addEventListener('change', () => { rate.value = br(spec.value in s ? s[spec.value] : s.technical_hour); });
  openDialog('Projeto de mecatrônica' + (old ? ` · ${old.code}` : ''), h('div', { class: 'grid' },
    section('Dados do projeto'),
    field('Nome do projeto', input('name', g('name'), { required: true })),
    field('Cliente', input('client', g('client'))),
    field('Prazo', input('due', g('due'), { type: 'date' })),
    field('Status', select('status', PROJECT_STATUS, g('status', 'Planejamento'))),
    section('Escopo e qualidade'),
    field('Oportunidade ou problema', h('textarea', { name: 'scope' }, g('scope'))),
    field('Objetivo e entregáveis', h('textarea', { name: 'objective' }, g('objective'))),
    field('Restrições e premissas', h('textarea', { name: 'constraints' }, g('constraints'))),
    field('Critérios de qualidade e aceitação', h('textarea', { name: 'quality' }, g('quality'))),
    field('Riscos e testes previstos', h('textarea', { name: 'risks' }, g('risks')), true),
    section('Estimativa e preço'),
    field('Especialidade para estimativa de hora', spec),
    field('Horas técnicas previstas', numInput('hours', g('hours', 0))),
    field('Valor da hora técnica (R$/h)', rate),
    field('Materiais e serviços externos (R$)', numInput('materials', g('materials', 0))),
    field('Lucro (%)', numInput('profit', g('profit', s.profit)), true),
    old ? h('p', { class: 'note' }, `Custo: ${money(old.cost)} · Orçamento: ${money(old.sale)}`) : null),
  { onSave: (f) => saveRecord('projects', old, fd(f)),
    onDelete: old && (() => api(`/api/registros/projects/${old.id}`, 'DELETE')),
    extra: old ? h('button', { class: 'btn', type: 'button', onclick: () => kanban(old) }, 'Abrir Kanban') : null });
}

async function saveRecord(kind, old, body) {
  return old ? api(`/api/registros/${kind}/${old.id}`, 'PUT', body) : api(`/api/registros/${kind}`, 'POST', body);
}

function kanban(project) {
  const board = h('div', { class: 'kanban' });
  const title = input('task_title', '', { placeholder: 'Nova subtarefa' });
  const due = input('task_due', '', { type: 'date', 'aria-label': 'Prazo da subtarefa' });
  const ui = openDialog('Kanban · ' + project.name, h('div', {},
    h('div', { class: 'addtask' }, field('Subtarefa', title), field('Prazo', due),
      h('button', { class: 'btn primary', type: 'button', style: 'margin-bottom:14px', onclick: add }, 'Adicionar subtarefa')),
    board));
  const act = async (fn) => { try { await fn(); await reload(); draw(); } catch (e) { ui.showErr(e); } };
  async function add() {
    await act(() => api(`/api/projetos/${project.id}/tarefas`, 'POST', { title: title.value, due: due.value }));
    title.value = ''; due.value = '';
  }
  function draw() {
    const tasks = state.tasks.filter((t) => t.project_id === project.id);
    board.replaceChildren(...['A fazer', 'Em andamento', 'Concluído'].map((status) => h('div', { class: 'col' },
      h('h3', {}, status),
      tasks.filter((t) => t.status === status).map((t) => {
        const back = status === 'Em andamento' ? 'A fazer' : 'Em andamento';
        const fwd = status === 'A fazer' ? 'Em andamento' : 'Concluído';
        return h('div', { class: 'card' },
          h('p', {}, t.title, t.due ? h('br') : null, t.due ? h('small', {}, showDate(t.due)) : null),
          h('div', { class: 'acts' },
            status !== 'A fazer' ? h('button', { class: 'btn small', type: 'button', 'aria-label': `Mover para ${back}`, onclick: () => act(() => api(`/api/tarefas/${t.id}`, 'PATCH', { status: back })) }, '←') : null,
            status !== 'Concluído' ? h('button', { class: 'btn small', type: 'button', 'aria-label': `Mover para ${fwd}`, onclick: () => act(() => api(`/api/tarefas/${t.id}`, 'PATCH', { status: fwd })) }, '→') : null,
            h('button', { class: 'btn small danger', type: 'button', onclick: () => confirm('Excluir subtarefa?') && act(() => api(`/api/tarefas/${t.id}`, 'DELETE')) }, 'Excluir')));
      }))));
  }
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  draw();
}

// ---------- páginas ----------
const COLUMNS = {
  filaments: [['Código', (r) => r.code], ['Material', (r) => r.material], ['Descrição', (r) => r.name],
    ['Carretel (g)', (r) => br(r.reel_g), 'num'], ['Valor', (r) => money(r.value), 'num'], ['Fornecedor', (r) => r.supplier]],
  components: [['Código', (r) => r.code], ['Nome', (r) => r.name], ['Descrição', (r) => r.description],
    ['Qtd/pacote', (r) => r.quantity, 'num'], ['Valor/pacote', (r) => money(r.package_value), 'num'], ['Fornecedor', (r) => r.supplier]],
  products: [['Código', (r) => r.code], ['Produto', (r) => r.name], ['Tipo', (r) => r.type],
    ['Custo', (r) => money(r.cost), 'num'], ['Preço sugerido', (r) => money(r.sale), 'num'], ['Estoque', (r) => r.stock ?? 0, 'num'], ['', (r) => rowMenu(r, [['Duplicar', () => duplicateProduct(r)]]), 'acts-col']],
  orders: [['OP', (r) => r.code], ['Cliente', (r) => r.name], ['Produtos', (r) => r.summary], ['Entrega', (r) => showDate(r.due)],
    ['Cobrança', (r) => money(r.charge), 'num'], ['Status', (r) => r.status], ['Pagamento', (r) => r.payment]],
  projects: [['Código', (r) => r.code], ['Projeto', (r) => r.name], ['Cliente', (r) => r.client], ['Prazo', (r) => showDate(r.due)],
    ['Orçamento', (r) => money(r.sale), 'num'], ['Status', (r) => r.status]],
};
const EDITORS = { filaments: filament, components: component, products: product, orders: order, projects: project };

// Menu "⋮" de uma linha da tabela: não abre o editor ao clicar.
function rowMenu(row, actions) {
  const menu = h('div', { class: 'rowmenu-list', hidden: true, role: 'menu' });
  const btn = h('button', { class: 'rowmenu-btn', type: 'button', 'aria-label': 'Mais ações', 'aria-haspopup': 'menu' }, '⋮');
  const close = () => { menu.hidden = true; document.removeEventListener('click', close); };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = menu.hidden;
    document.querySelectorAll('.rowmenu-list').forEach((m) => { m.hidden = true; });
    menu.hidden = !open;
    if (open) {
      // Posição fixa: a tabela rola na horizontal e cortaria um menu absoluto.
      const b = btn.getBoundingClientRect();
      menu.style.top = `${Math.min(b.bottom + 4, innerHeight - menu.offsetHeight - 8)}px`;
      menu.style.right = `${Math.max(8, innerWidth - b.right)}px`;
      setTimeout(() => {
        document.addEventListener('click', close);
        addEventListener('scroll', close, { once: true, capture: true });
      }, 250);
    }
  });
  menu.append(...actions.map(([label, fn]) => h('button', { type: 'button', role: 'menuitem',
    onclick: (e) => { e.stopPropagation(); close(); fn(); } }, label)));
  return h('div', { class: 'rowmenu', onclick: (e) => e.stopPropagation(), onkeydown: (e) => e.stopPropagation() }, btn, menu);
}

// Duplicar produto: mesma composição, código seguinte, sem estoque nem anúncios vinculados.
async function duplicateProduct(r) {
  const body = { ...r, name: `${r.name} (cópia)`, stock: 0, ml_items: '', shopee_items: '' };
  delete body.id; delete body.code;
  try {
    const { id } = await api('/api/registros/products', 'POST', body);
    await reload();
    const novo = state.products.find((p) => p.id === id);
    toast(`Produto duplicado${novo ? ' como ' + novo.code : ''}.`);
  } catch (e) { toast(e.message); }
}

function table(columns, rows, onClick) {
  return h('div', { class: 'tablewrap' }, h('table', {},
    h('thead', {}, h('tr', {}, columns.map(([t, , c]) => h('th', { class: c || null, scope: 'col' }, t)))),
    h('tbody', {}, rows.length ? rows.map((r) => h('tr', onClick ? { tabindex: '0', onclick: () => onClick(r),
      onkeydown: (e) => { if (e.key === 'Enter') onClick(r); } } : {}, columns.map(([, f, c]) => h('td', { class: c || null }, f(r) ?? ''))))
      : h('tr', {}, h('td', { colspan: columns.length, class: 'empty' }, 'Nenhum registro.')))));
}

function listPage(main, kind) {
  const rows = state[kind];
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Buscar…', value: filters[kind] || '', 'aria-label': 'Buscar' });
  const wrap = h('div');
  const draw = () => {
    const q = norm(search.value); filters[kind] = search.value;
    const list = q ? rows.filter((r) => COLUMNS[kind].some(([, f]) => norm(f(r)).includes(q))) : rows;
    wrap.replaceChildren(table(COLUMNS[kind], list, EDITORS[kind]));
  };
  search.addEventListener('input', draw);
  main.append(h('div', { class: 'bar' }, h('h1', {}, title(kind)), search,
    h('button', { class: 'btn primary', onclick: () => EDITORS[kind]() }, '+ Adicionar')),
  h('p', { class: 'muted' }, kind === 'projects' ? 'Clique em um projeto para editar ou abrir o Kanban.' : 'Clique em um registro para editar ou excluir.'), wrap);
  draw();
}

function settingsPage(main) {
  const s = state.settings;
  const form = h('form', { class: 'grid', onsubmit: async (e) => {
    e.preventDefault();
    try { state.settings = await api('/api/parametros', 'PUT', fd(new FormData(form))); toast('Valores salvos. Reabra um produto para recalcular seu orçamento.'); }
    catch (err) { toast(err.message); }
  } },
  h('h2', { class: 'full' }, 'Energia e precificação'),
  SETTINGS.map(([k, l]) => field(l, numInput(k, s[k]))),
  h('h2', { class: 'full' }, 'Horas sugeridas por especialidade'),
  h('p', { class: 'full muted' }, 'Estimativas iniciais editáveis em R$/h; não são tabela oficial.'),
  state.rates.map((k) => field(k.replace('|', ' · '), numInput(k, s[k]))),
  h('div', { class: 'full' }, h('button', { class: 'btn primary', type: 'submit' }, 'Salvar parâmetros')));

  const num = (v) => { const t = String(v).trim().replace(/\s/g, ''); const n = Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t); if (!Number.isFinite(n) || n < 0) throw new Error('Informe números válidos.'); return n; };
  const cw = numInput('cw', s.printer_w), ch = numInput('ch', 8), cd = numInput('cd', 22), eres = h('p', { class: 'result' });
  const calc = () => { try { const hours = num(ch.value) * num(cd.value); const kwh = num(cw.value) * hours / 1000;
    eres.textContent = `Consumo: ${kwh.toFixed(2).replace('.', ',')} kWh/mês · Custo: ${money(kwh * num(form.elements.kwh.value))}/mês`; } catch (e) { eres.textContent = e.message; } };
  const svc = select('svc', state.rates, state.rates[0]), sh = numInput('sh', 1), sres = h('p', { class: 'result' });
  const squote = () => { try { const base = num(form.elements[svc.value].value) * num(sh.value);
    sres.textContent = `Base: ${money(base)} · Com lucro: ${money(base * (1 + num(form.elements.profit.value) / 100))}`; } catch (e) { sres.textContent = e.message; } };

  const fileIn = h('input', { type: 'file', accept: '.db,.sqlite,.json', 'aria-label': 'Arquivo para importar' });
  const ires = h('p', { class: 'result' });
  main.append(h('div', { class: 'bar' }, h('h1', {}, 'Informações adicionais')),
    h('div', { class: 'panel' }, form),
    h('div', { class: 'panel' }, h('h2', {}, 'Calculadora de energia'),
      h('p', { class: 'muted' }, 'Consumo (kWh) = potência (W) × horas / 1000.'),
      h('div', { class: 'grid' }, field('Potência do equipamento (W)', cw), field('Horas de uso por dia', ch), field('Dias de uso por mês', cd)),
      h('button', { class: 'btn', onclick: calc }, 'Calcular energia'), eres),
    h('div', { class: 'panel' }, h('h2', {}, 'Simular preço de serviço'),
      h('div', { class: 'grid' }, field('Tipo de trabalho', svc), field('Horas estimadas', sh)),
      h('button', { class: 'btn', onclick: squote }, 'Calcular serviço'), sres),
    h('div', { class: 'panel' }, h('h2', {}, 'Importar e exportar dados'),
      h('p', {}, 'Para trazer os dados do app desktop, escolha o arquivo ', h('code', {}, 'senembi.db'),
        ' (no Windows: ', h('code', {}, '%LOCALAPPDATA%\\Senembi\\ERP'), ', ou uma cópia da pasta de backups). Também aceita um arquivo .json exportado por este site. ',
        h('strong', {}, 'A importação substitui todos os dados da versão web.')),
      h('div', { class: 'bar' }, fileIn, h('button', { class: 'btn primary', onclick: () => importFile(fileIn.files[0], ires) }, 'Importar'),
        h('a', { class: 'btn', href: '/api/exportar', download: '' }, 'Baixar cópia (.json)')), ires),
    h('p', { class: 'muted' }, 'Referências: adrianoaoli.com/eletronica/calculadora-consumo-eletrico.html · workana.com/pt/freelancers/brasil/modelacao-3d · sebrae.com.br (precificação).'));
}

async function importFile(file, out) {
  if (!file) { out.textContent = 'Escolha um arquivo.'; return; }
  try {
    out.textContent = 'Lendo arquivo…';
    let dados;
    if (/\.json$/i.test(file.name)) {
      dados = JSON.parse(await file.text());
    } else {
      if (!window.initSqlJs) {
        await new Promise((ok, fail) => document.head.append(h('script', { src: '/vendor/sql-wasm.js', onload: ok,
          onerror: () => fail(new Error('leitor de SQLite indisponível')) })));
      }
      const SQL = await window.initSqlJs({ locateFile: () => '/vendor/sql-wasm.wasm' });
      const db = new SQL.Database(new Uint8Array(await file.arrayBuffer()));
      const rows = (sql) => { const r = db.exec(sql)[0]; return r ? r.values.map((v) => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))) : []; };
      dados = { records: rows('SELECT id,kind,code,name,due,status,payload FROM records ORDER BY id'), counters: rows('SELECT kind,last_value FROM counters'),
        settings: rows('SELECT key,value FROM settings'), tasks: rows('SELECT id,project_id,title,due,status FROM tasks ORDER BY id') };
      db.close();
    }
    const n = (dados.records || []).length;
    if (!confirm(`Substituir todos os dados da versão web por ${n} registros e ${(dados.tasks || []).length} subtarefas deste arquivo?`)) { out.textContent = 'Importação cancelada.'; return; }
    const r = await api('/api/importar', 'POST', { confirmar: 'SUBSTITUIR', dados });
    out.textContent = `Importados ${r.records} registros e ${r.tasks} subtarefas.`;
    await reload();
  } catch (e) { out.textContent = 'Não foi possível importar: ' + e.message; }
}

function agenda() {
  const orders = state.orders.filter((r) => r.due).map((r) => ({ date: r.due, source: r.code, description: 'Entrega: ' + r.name, status: r.status }));
  const tasks = state.tasks.filter((t) => t.due).map((t) => ({ date: t.due, source: 'Projeto', description: `${t.project} · ${t.title}`, status: t.status }));
  return [...orders, ...tasks].sort((a, b) => a.date.localeCompare(b.date));
}

function calendarPage(main) {
  const y = month.getFullYear(), m = month.getMonth();
  const key = `${y}-${String(m + 1).padStart(2, '0')}`;
  const events = agenda().filter((e) => e.date.startsWith(key));
  const first = (new Date(y, m, 1).getDay() + 6) % 7; // segunda-feira primeiro
  const days = new Date(y, m + 1, 0).getDate();
  const today = todayIso();
  const cells = [];
  for (let i = 0; i < first; i++) cells.push(h('div', { class: 'day out' }));
  for (let d = 1; d <= days; d++) {
    const iso = `${key}-${String(d).padStart(2, '0')}`;
    cells.push(h('div', { class: 'day' + (iso === today ? ' today' : '') }, h('div', { class: 'n' }, d),
      events.filter((e) => e.date === iso).map((e) => h('div', { class: 'ev', title: `${e.source} ${e.description} (${e.status})` }, `${e.source} ${e.description}`))));
  }
  const move = (delta) => { month = new Date(y, m + delta, 1); render(); };
  main.append(h('div', { class: 'bar' }, h('h1', {}, 'Calendário')),
    h('div', { class: 'cal-head' }, h('button', { class: 'btn', onclick: () => move(-1), 'aria-label': 'Mês anterior' }, '◀'),
      h('strong', {}, `${MONTHS[m]} ${y}`), h('button', { class: 'btn', onclick: () => move(1), 'aria-label': 'Próximo mês' }, '▶')),
    h('div', { class: 'cal' }, ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'].map((d) => h('div', { class: 'wd' }, d)), cells));
}

function pendingPage(main) {
  const rows = agenda().filter((e) => OPEN_STATUS.has(e.status));
  main.append(h('div', { class: 'bar' }, h('h1', {}, 'Tarefas Pendentes')),
    table([['Prazo', (e) => showDate(e.date)], ['Origem', (e) => e.source], ['Tarefa ou entrega', (e) => e.description], ['Status', (e) => e.status]], rows));
}

// ---------- Processo de Produtos (esteira de 2 produtos por semana; cadência alterada em 20/12/2026) ----------
// Referência fixa, definida por Felipe em 18/12/2026. Doc completo: https://claude.ai/artifact/QSKjT7GySuK77vQEfmSjXm
const PROCESSO = [
  ['D0', 'Escolher o produto ou a ideia e enviar a foto', 'Felipe'],
  ['D0', 'Pesquisar concorrentes e estimar o preço de venda', 'Claude'],
  ['D0', 'Ficha curta, pasta 1001NN em 10 Senembi › 1001 Produtos e 3 cores (cadastradas no ERP)', 'Claude'],
  ['D0', 'Modelar', 'Felipe'],
  ['D0', 'Fatiar e colocar para imprimir', 'Felipe'],
  ['D0', 'Cadastrar no ERP', 'Felipe'],
  ['D0', 'Criar os próximos passos do produto no OrganicBrain', 'Claude'],
  ['D+1', 'Verificar e ajustar a peça', 'Felipe'],
  ['D+1', 'Definir o preço final: um pouco abaixo do preço de mercado, desde que acima do preço sugerido do ERP', 'Claude'],
  ['D+1', 'Aprovar a peça', 'Felipe'],
  ['D+1', 'Tirar as fotos e gravar os vídeos', 'Felipe'],
  ['D+1', 'Criar o vídeo de marketing (Dark Claude, outro projeto)', 'Felipe'],
  ['D+1', 'Medir e pesar a embalagem', 'Felipe'],
  ['D+1', 'Enviar fotos e vídeos no chat', 'Felipe'],
  ['D+1', 'Salvar tudo em Marketing e criar o anuncio.txt', 'Claude'],
  ['D+2', 'Publicar no Mercado Livre, na Shopee e no site', 'Claude'],
  ['Semanal', 'Pedir 3 ideias ao DUO (Claude Duet) antes de cada produto (domingo e quarta)', 'Claude'],
];
const PROCESSO_DIAS = [
  ['D0', 'Pensar e desenvolver', 'Seg (A) e qui (B). Imprime à noite.'],
  ['D+1', 'Validar e fotografar', 'Ter (A) e sex (B).'],
  ['D+2', 'Publicar', 'Qua (A) e sáb (B). ML, Shopee e site.'],
];

function processoPage(main) {
  const quem = (r) => h('span', { class: 'resp ' + (r === 'Felipe' ? 'resp-f' : 'resp-c') }, r);
  main.append(h('div', { class: 'bar' }, h('h1', {}, 'Processo de Produtos')),
    h('p', { class: 'muted' }, 'Dois produtos novos por semana. Cada produto passa 3 dias na esteira: Produto A de segunda a quarta, Produto B de quinta a sábado. Domingo e quarta: escolher a ideia do próximo produto.'),
    h('div', { class: 'proc-dias' }, PROCESSO_DIAS.map(([d, t, n]) => h('div', { class: 'proc-dia' }, h('strong', {}, d), h('span', {}, t), h('small', {}, n)))),
    ...['D0', 'D+1', 'D+2', 'Semanal'].map((d) => h('div', { class: 'panel' }, h('h2', {}, d === 'Semanal' ? 'Toda semana' : `${d} · ${PROCESSO_DIAS.find(([k]) => k === d)[1]}`),
      h('ol', { class: 'proc-lista' }, PROCESSO.filter(([dia]) => dia === d).map(([, t, r]) =>
        h('li', { value: String(PROCESSO.findIndex((x) => x[1] === t) + 1) }, h('span', {}, t), quem(r)))))),
    h('div', { class: 'panel' }, h('h2', {}, 'Regras'),
      h('ul', { class: 'proc-regras' },
        h('li', {}, 'Máximo de 3 cores por produto, escolhidas entre as cores cadastradas no ERP.'),
        h('li', {}, 'Fotos: a principal em fundo branco, 1200×1200 px; até 9 fotos (limite da Shopee). O mesmo kit serve aos 3 canais.'),
        h('li', {}, 'Preço do site = preço do Mercado Livre menos o frete do Mercado Livre.'),
        h('li', {}, 'A esteira começa quando Felipe envia a ideia ou a foto no chat do projeto Senembi T-Store.'),
        h('li', {}, 'Peça reprovada é reimpressa à noite; a publicação dela atrasa 1 dia.'))));
}

// ---------- Vendas (Mercado Livre e Shopee) ----------
const CANAIS = {
  ml: {
    nome: 'Mercado Livre', de: 'do Mercado Livre', api: '/api/ml', conectar: '/ml/conectar', campo: 'ml_items', venda: (v) => '#' + v.order_id,
    status: { paid: 'Paga', cancelled: 'Cancelada', invalid: 'Inválida', confirmed: 'Confirmada',
      payment_required: 'Aguardando pagamento', payment_in_process: 'Pagamento em análise', partially_paid: 'Paga em parte',
      partially_refunded: 'Reembolso parcial', pending_cancel: 'Cancelando' },
    app: (st) => [h('strong', {}, 'App no Mercado Livre'),
      st.configurado ? h('p', { class: 'muted' }, 'ML_APP_ID e ML_CLIENT_SECRET configurados.')
        : h('p', { class: 'muted' }, 'Crie o app em developers.mercadolivre.com.br e grave ML_APP_ID e ML_CLIENT_SECRET no Cloudflare.'),
      h('p', { class: 'muted' }, 'URI de redirect do app:'), copiar(st.retorno),
      h('p', { class: 'muted' }, 'URL de notificações (tópico Orders → orders_v2):'), copiar(st.notificacoes)],
    envio: (v) => v.envio || '',
    conta: (c) => `Conectada: ${c.apelido || c.user_id}.`,
    entrar: 'Entre com a conta do Mercado Livre e autorize o app.',
  },
  shopee: {
    nome: 'Shopee', de: 'da Shopee', api: '/api/shopee', conectar: '/shopee/conectar', campo: 'shopee_items', venda: (v) => v.order_id,
    status: { UNPAID: 'Aguardando pagamento', READY_TO_SHIP: 'A enviar', PROCESSED: 'Processada', RETRY_SHIP: 'Reenviar',
      SHIPPED: 'Enviada', TO_CONFIRM_RECEIVE: 'Entregue (a confirmar)', COMPLETED: 'Concluída', IN_CANCEL: 'Cancelando',
      CANCELLED: 'Cancelada', TO_RETURN: 'Devolução', INVOICE_PENDING: 'Aguardando NF-e', PENDING_INVOICE: 'Aguardando NF-e' },
    app: (st) => [h('strong', {}, 'App na Shopee Open Platform'),
      st.configurado ? h('p', { class: 'muted' }, 'SHOPEE_PARTNER_ID e SHOPEE_PARTNER_KEY configurados.')
        : h('p', { class: 'muted' }, 'Crie o app "Seller In-House System" em open.shopee.com (exige loja em CNPJ) e grave SHOPEE_PARTNER_ID e SHOPEE_PARTNER_KEY no Cloudflare.'),
      h('p', { class: 'muted' }, 'Domínio de redirect (Live Redirect URL Domain):'), copiar(st.dominio),
      h('p', { class: 'muted' }, 'Callback do Push Mechanism (ligue Order Status Push):'), copiar(st.notificacoes)],
    envio: (v) => ({ UNPAID: '', READY_TO_SHIP: 'pendente', PROCESSED: 'pendente', RETRY_SHIP: 'pendente', INVOICE_PENDING: 'pendente',
      PENDING_INVOICE: 'pendente', SHIPPED: 'enviado', TO_CONFIRM_RECEIVE: 'entregue', COMPLETED: 'entregue', TO_RETURN: 'nao_entregue',
      IN_CANCEL: 'pendente', CANCELLED: 'cancelado' })[v.status] || '',
    conta: (c) => `Conectada: ${c.loja || 'loja ' + c.shop_id}.${c.revogada ? ' A loja cancelou a autorização: conecte de novo.' : ''}${c.expira ? ` Autorização vale até ${new Date(c.expira).toLocaleDateString('pt-BR')}.` : ''}`,
    entrar: 'Entre com a conta de vendedor da Shopee e autorize o app.',
  },
};
CANAIS.site = {
  nome: 'Site', de: 'do site', api: '/api/site', venda: (v) => '#' + v.order_id,
  status: { pending: 'Aguardando pagamento', 'on-hold': 'Aguardando pagamento', processing: 'Paga', completed: 'Concluída',
    cancelled: 'Cancelada', refunded: 'Reembolsada', failed: 'Pagamento recusado' },
  envio: (v) => ({ processing: 'pendente', completed: 'enviado', refunded: 'cancelado' })[v.status] || '',
};
const copiar = (txt) => h('div', { class: 'ml-url' }, h('code', {}, txt),
  h('button', { class: 'btn small', type: 'button', onclick: () => navigator.clipboard.writeText(txt).then(() => toast('Copiado.')) }, 'Copiar'));
let canalAtual = CANAIS[localStorage.getItem('vendas_canal')] ? localStorage.getItem('vendas_canal') : 'ml';
// Coluna Status: situação do envio; venda ainda não paga mostra o pagamento (ex.: Aguardando pagamento).
const NAO_PAGAS = new Set(['payment_required', 'payment_in_process', 'partially_paid', 'UNPAID', 'pending', 'on-hold']);
const CANCELADAS = new Set(['cancelled', 'invalid', 'pending_cancel', 'CANCELLED', 'IN_CANCEL', 'refunded', 'failed']);
function statusVenda(c, v) {
  if (CANCELADAS.has(v.status)) return h('span', { class: 'envio cancelado' }, c.status[v.status] || 'Cancelada');
  if (NAO_PAGAS.has(v.status)) return h('span', { class: 'envio pagamento' }, c.status[v.status] || v.status);
  const e = c.envio(v);
  return e ? h('span', { class: 'envio ' + e }, ENVIO_TXT[e] || e) : '—';
}
const ENVIO_TXT = { pendente: 'Pendente', enviado: 'Enviado', entregue: 'Entregue', nao_entregue: 'Não entregue', cancelado: 'Cancelado', sem_envio: 'Sem envio' };
let ligacaoAberta = null; // null = automático (abre só se faltar algo na ligação)
const GEAR = '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>';

function vendasPage(main) {
  const corpo = h('div', {});
  const gear = h('button', { class: 'gear', type: 'button', title: 'Ligação', 'aria-label': 'Ligação (configuração)',
    'aria-expanded': 'false', onclick: () => { ligacaoAberta = !(gear.getAttribute('aria-expanded') === 'true'); render(); } });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.innerHTML = GEAR;
  gear.append(svg);
  const abas = h('div', { class: 'seg', role: 'tablist' }, Object.entries(CANAIS).map(([k, c]) => h('button', {
    type: 'button', role: 'tab', class: 'seg-btn', 'aria-selected': String(k === canalAtual),
    onclick: () => { canalAtual = k; localStorage.setItem('vendas_canal', k); render(); } }, c.nome)));
  main.append(h('div', { class: 'bar vendas-topo' }, h('h1', {}, 'Vendas'), gear), abas, corpo);
  if (canalAtual === 'site') sitePage(corpo, gear); else canalPage(corpo, canalAtual, gear);
}

async function canalPage(body, k, gear) {
  const c = CANAIS[k];
  body.replaceChildren(h('p', { class: 'muted' }, 'Carregando…'));
  let st;
  try { st = await api(`${c.api}/estado`); } catch (e) { body.replaceChildren(h('p', { class: 'err' }, e.message)); return; }
  if (page !== 'vendas' || canalAtual !== k) return;
  const act = (label, fn, cls = 'btn') => h('button', { class: cls, type: 'button', onclick: async (ev) => {
    ev.target.disabled = true;
    try { const msg = await fn(); if (msg) toast(msg); } catch (e) { toast(e.message); } finally { ev.target.disabled = false; }
  } }, label);
  const ok = (cond) => h('span', { class: 'ml-ok' + (cond ? ' sim' : '') }, cond ? '✓' : '○');

  const passos = h('div', { class: 'panel' }, h('h2', {}, 'Ligação'),
    h('div', { class: 'ml-step' }, ok(st.configurado), h('div', {}, c.app(st))),
    h('div', { class: 'ml-step' }, ok(st.conta && !st.conta.revogada), h('div', {},
      h('strong', {}, 'Conta de vendedor'),
      st.conta ? h('p', {}, `${c.conta(st.conta)} Vendas a partir de ${new Date(st.conta.desde).toLocaleString('pt-BR')} viram pedido no ERP.`)
        : h('p', { class: 'muted' }, c.entrar),
      h('div', { class: 'bar' },
        st.configurado ? h('a', { class: 'btn' + (st.conta ? '' : ' primary'), href: c.conectar }, st.conta ? 'Conectar de novo' : 'Conectar conta') : null,
        st.conta ? act('Desconectar', async () => { if (!confirm(`Desconectar a conta ${c.de}?`)) return; await api(`${c.api}/desconectar`, 'POST'); render(); return 'Conta desconectada.'; }, 'btn danger') : null))));

  const completo = st.configurado && st.conta && !st.conta.revogada;
  const aberta = ligacaoAberta ?? !completo;
  gear.setAttribute('aria-expanded', String(aberta));
  gear.classList.toggle('alerta', !completo);
  passos.hidden = !aberta;

  const vendas = painelVendas(c, st, 'Últimas vendas',
    st.conta ? act('Buscar vendas agora', async () => { const r = await api(`${c.api}/buscar`, 'POST'); render(); return `${r.revisadas} vendas revisadas, ${r.novas} novas.`; }) : null);
  const resumo = painelFaturamento(st, 'Valor recebido: venda menos tarifa e frete do marketplace.');
  body.replaceChildren(passos, vendas, resumo);
}

const botaoAcao = (label, fn, cls = 'btn') => h('button', { class: cls, type: 'button', onclick: async (ev) => {
  ev.target.disabled = true;
  try { const msg = await fn(); if (msg) toast(msg); } catch (e) { toast(e.message); } finally { ev.target.disabled = false; }
} }, label);
const dataHora = (iso) => { if (!iso) return ''; const d = new Date(iso);
  return h('span', {}, d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }),
    h('small', { class: 'hora' }, d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }))); };
const fmtBRL = (n) => Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function painelVendas(c, st, titulo, botao, vazio) {
  return h('div', { class: 'panel vendas-panel' }, h('div', { class: 'bar' }, h('h2', {}, titulo), botao),
  !st.vendas.length && vazio ? h('p', { class: 'muted' }, vazio) :
  h('div', { class: 'vendas-tab' }, table([
    ['Data', (v) => dataHora(v.criado_em), 'data'],
    ['Item', (v) => h('span', { class: 'item', title: v.resumo + (v.nota ? `\nObservação: ${v.nota}` : '') }, String(v.resumo || '').replace(/(^|, )1× /g, '$1'),
      v.sem_vinculo ? h('span', { class: 'aviso', title: 'Item sem produto vinculado: não baixou estoque' }, ' ⚠️') : null,
      v.nota ? h('span', { class: 'aviso', title: `Observação: ${v.nota}` }, ' 💬') : null), 'col-item'],
    ['Comprador', (v) => h('span', { class: 'item', title: v.comprador }, v.comprador), 'col-comp'],
    ['Status', (v) => statusVenda(c, v), 'col-status'],
    ['R$', (v) => { const n = (x) => Number(x || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return h('span', { title: `Venda R$ ${n(v.total)} · recebido R$ ${n(recebido(v))}` }, n(recebido(v))); }, 'num']], st.vendas)));
}

function painelFaturamento(st, nota) {
  const ano = st.faturamento_12m;
  return h('div', { class: 'panel vendas-panel' }, h('h2', {}, 'Faturamento'),
    h('p', { class: 'fat-nota' }, nota),
    h('div', { class: 'fat-meses' }, (st.faturamento || []).map((m, i, l) => h('div', { class: 'fat-mes' + (i === l.length - 1 ? ' atual' : '') },
      h('span', { class: 'fat-nome' }, m.mes), h('strong', {}, fmtBRL(m.total)),
      h('span', { class: 'fat-qtd' }, `${m.vendas} ${m.vendas === 1 ? 'venda' : 'vendas'}`)))),
    ano ? h('div', { class: 'fat-ano' }, h('span', {}, 'Últimos 12 meses'),
      h('strong', {}, fmtBRL(ano.total)), h('span', { class: 'fat-qtd' }, `${ano.vendas} ${ano.vendas === 1 ? 'venda' : 'vendas'}`)) : null,
    h('h3', { class: 'fat-sub' }, 'Mais vendidos'),
    (st.mais_vendidos || []).length
      ? h('div', { class: 'top-itens' }, st.mais_vendidos.map((x) => h('span', { class: 'top-item', title: x.nome }, h('b', {}, `${x.qtd}×`), ' ', x.nome)))
      : h('p', { class: 'muted' }, 'Sem vendas nos últimos 3 meses.'));
}

// ---------- Vendas → Site (loja virtual WooCommerce) ----------
const quando = (ms) => { const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'agora mesmo'; // inclui o relógio do PC atrasado em relação ao servidor
  if (m < 60) return `há ${m} min`; if (m < 1440) return `há ${Math.round(m / 60)} h`; return `há ${Math.round(m / 1440)} d`; };
const MSG_TIPO = { pedido: ['💬', 'Observação no pedido'], whatsapp: ['🟢', 'WhatsApp'], email: ['✉️', 'E-mail'], avaliacao: ['⭐', 'Avaliação'] };

async function sitePage(body, gear) {
  const c = CANAIS.site;
  body.replaceChildren(h('p', { class: 'muted' }, 'Carregando…'));
  let st;
  try { st = await api('/api/site/estado'); } catch (e) { body.replaceChildren(h('p', { class: 'err' }, e.message)); return; }
  if (page !== 'vendas' || canalAtual !== 'site') return;
  const ok = (cond) => h('span', { class: 'ml-ok' + (cond ? ' sim' : '') }, cond ? '✓' : '○');
  const vis = st.visitas;
  const rastreando = Boolean(vis.ultimo_evento);
  const pedidosOk = Boolean(st.ultimo_webhook) || st.vendas.length > 0;

  const passos = h('div', { class: 'panel' }, h('h2', {}, 'Ligação'),
    h('div', { class: 'ml-step' }, ok(pedidosOk), h('div', {}, h('strong', {}, 'Pedidos (webhooks do WooCommerce)'),
      h('p', { class: 'muted' }, pedidosOk ? `Recebendo pedidos${st.ultimo_webhook ? ` (último aviso ${new Date(st.ultimo_webhook).toLocaleString('pt-BR')})` : ''}. Pedido pago vira pedido no ERP e baixa o estoque pelo SKU (ex.: PRD-00004-BRA → PRD-00004).`
        : 'WooCommerce → Configurações → Avançado → Webhooks: "Pedido criado" e "Pedido atualizado", API v3, com este endereço e o segredo guardado no ERP.'),
      copiar(st.webhook))),
    h('div', { class: 'ml-step' }, ok(rastreando), h('div', {}, h('strong', {}, 'Visitas, carrinhos e contatos (script no rodapé)'),
      h('p', { class: 'muted' }, rastreando ? `Último sinal do site ${quando(Date.parse(vis.ultimo_evento))}.`
        : 'No WordPress: WPCode → novo snippet HTML, local "Site Wide Footer", com o código abaixo, e ative.'),
      h('details', {}, h('summary', {}, 'Código do rodapé'), copiar(st.script)))));
  const completo = pedidosOk && rastreando;
  const aberta = ligacaoAberta ?? !completo;
  gear.setAttribute('aria-expanded', String(aberta));
  gear.classList.toggle('alerta', !completo);
  passos.hidden = !aberta;

  const vendas = painelVendas(c, st, 'Últimos pedidos', null, 'Nenhum pedido no site ainda.');

  const carrinhos = h('div', { class: 'panel vendas-panel' }, h('h2', {}, 'Carrinhos sem checkout'),
    h('p', { class: 'fat-nota' }, 'Itens no carrinho há mais de 1 hora sem virar pedido (últimos 30 dias). O contato aparece se a pessoa digitou o e-mail no checkout.'),
    st.carrinhos.length ? h('div', { class: 'vendas-tab' }, table([
      ['Quando', (x) => h('span', {}, quando(x.atualizado_em)), 'data'],
      ['Itens', (x) => h('span', { class: 'item', title: x.resumo }, String(x.resumo || '').replace(/(^|, )1× /g, '$1')), 'col-item'],
      ['Contato', (x) => x.email ? h('a', { class: 'item', href: `mailto:${x.email}`, title: x.email }, x.nome || x.email)
        : h('span', { class: 'muted' }, x.checkout ? 'chegou ao checkout' : 'anônimo'), 'col-comp'],
      ['R$', (x) => Number(x.total || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 'num']], st.carrinhos))
      : h('p', { class: 'muted' }, 'Nenhum carrinho parado.'));

  const mensagens = h('div', { class: 'panel vendas-panel' }, h('div', { class: 'bar' }, h('h2', {}, 'Mensagens'),
    st.nao_lidas ? h('span', { class: 'pill-nova' }, `${st.nao_lidas} ${st.nao_lidas === 1 ? 'nova' : 'novas'}`) : null,
    botaoAcao('Atualizar', async () => { const r = await api('/api/site/buscar', 'POST'); render(); return r.novas ? `${r.novas} avaliações novas.` : 'Nada novo.'; })),
    st.mensagens.length ? h('ul', { class: 'msg-lista' }, st.mensagens.map((m) => {
      const [ic, tipo] = MSG_TIPO[m.tipo] || ['•', m.tipo];
      return h('li', { class: 'msg' + (m.lida ? '' : ' nova') }, h('span', { class: 'msg-ic', 'aria-hidden': 'true' }, ic),
        h('div', {}, h('div', { class: 'msg-topo' }, h('strong', {}, m.autor || tipo), h('small', {}, `${tipo} · ${new Date(m.criado_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`)),
          h('p', {}, m.nota ? '★'.repeat(m.nota) + ' ' : '', m.texto),
          m.referencia ? h('small', { class: 'muted' }, m.referencia) : null));
    })) : h('p', { class: 'muted' }, 'Nenhuma mensagem ainda. Aparecem aqui as observações dos pedidos, as avaliações dos produtos e os cliques em "Chamar no WhatsApp" e "Enviar e-mail".'));
  if (st.nao_lidas) api('/api/site/lidas', 'POST').catch(() => {});

  const maxDia = Math.max(1, ...vis.dias.map((d) => d.visitantes));
  const f = vis.funil || {};
  const etapa = (rot, n) => h('div', { class: 'funil-et' }, h('strong', {}, String(n || 0)), h('span', {}, rot));
  const visitas = h('div', { class: 'panel vendas-panel' }, h('h2', {}, 'Visitas'),
    h('div', { class: 'fat-meses' }, [['Hoje', vis.hoje], ['7 dias', vis.semana], ['30 dias', vis.mes]].map(([rot, x], i) =>
      h('div', { class: 'fat-mes' + (i === 0 ? ' atual' : '') }, h('span', { class: 'fat-nome' }, rot), h('strong', {}, String(x.visitantes)),
        h('span', { class: 'fat-qtd' }, `${x.visitantes === 1 ? 'visitante' : 'visitantes'} · ${x.paginas} ${x.paginas === 1 ? 'página' : 'páginas'}`)))),
    h('div', { class: 'vis-graf', role: 'img', 'aria-label': 'Visitantes por dia nos últimos 14 dias' }, vis.dias.map((d) =>
      h('div', { class: 'vis-col', title: `${d.dia.split('-').reverse().slice(0, 2).join('/')}: ${d.visitantes}` },
        h('span', { class: 'vis-bar', style: `height:${Math.round((d.visitantes / maxDia) * 100)}%` }),
        h('small', {}, d.dia.slice(8))))),
    h('h3', { class: 'fat-sub' }, 'Funil (30 dias)'),
    h('div', { class: 'funil' }, etapa('visitaram', f.visitantes), etapa('viram produto', f.produto), etapa('carrinho', f.carrinho),
      etapa('checkout', f.checkout), etapa('compraram', f.pedido)),
    h('div', { class: 'vis-listas' },
      h('div', {}, h('h3', { class: 'fat-sub' }, 'Páginas mais vistas'), vis.paginas.length
        ? h('ol', { class: 'vis-ol' }, vis.paginas.map((p) => h('li', { title: p.caminho }, h('span', {}, p.titulo || p.caminho), h('b', {}, String(p.vezes)))))
        : h('p', { class: 'muted' }, 'Sem visitas ainda.')),
      h('div', {}, h('h3', { class: 'fat-sub' }, 'De onde vieram'), vis.origens.length
        ? h('ol', { class: 'vis-ol' }, vis.origens.map((o) => h('li', {}, h('span', {}, o.origem), h('b', {}, String(o.visitantes)))))
        : h('p', { class: 'muted' }, '—'))),
    h('p', { class: 'fat-nota' }, `Contatos iniciados em 30 dias: ${vis.contatos.whatsapp || 0} WhatsApp, ${vis.contatos.email || 0} e-mail. Visitante = navegador único; não conta robôs nem você logado no WordPress.`));

  const resumo = painelFaturamento(st, 'Valor recebido: total do pedido menos o frete cobrado do cliente (tarifa do Mercado Pago não descontada).');
  body.replaceChildren(passos, vendas, carrinhos, mensagens, visitas, resumo);
}

// ---------- Digital Products (AdMob, YouTube e Workana) ----------
const DIGITAL = {
  admob: { nome: 'AdMob', entrar: 'Entre com a conta Google que você usa no AdMob.' },
  youtube: { nome: 'YouTube', entrar: 'Entre com a conta Google do canal. Se ela tiver mais de um canal, o Google pergunta qual.' },
  workana: { nome: 'Workana', entrar: 'Entre com a conta Google que recebe os e-mails da Workana. O Google chama a permissão de "ver suas mensagens de e-mail", mas o ERP só busca as da Workana e não guarda o texto.' },
};
const num = (n) => Number(n || 0).toLocaleString('pt-BR');
const bloco = (rotulo, valor, detalhe, atual) => h('div', { class: 'fat-mes' + (atual ? ' atual' : '') },
  h('span', { class: 'fat-nome' }, rotulo), h('strong', { title: valor }, valor), h('span', { class: 'fat-qtd' }, detalhe));
let digitalAberta = null; // null = automático (abre só se faltar algo na ligação)

async function digitalPage(main) {
  const gear = h('button', { class: 'gear', type: 'button', title: 'Ligação', 'aria-label': 'Ligação (configuração)', 'aria-expanded': 'false',
    onclick: () => { digitalAberta = gear.getAttribute('aria-expanded') !== 'true'; render(); } });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.innerHTML = GEAR;
  gear.append(svg);
  const body = h('div', {}, h('p', { class: 'muted' }, 'Carregando…'));
  main.append(h('div', { class: 'bar vendas-topo' }, h('h1', {}, 'Digital Products'), gear), body);
  let st;
  try { st = await api('/api/digital/estado'); } catch (e) { body.replaceChildren(h('p', { class: 'err' }, e.message)); return; }
  if (!body.isConnected) return;

  const servicos = Object.keys(DIGITAL);
  const ligado = (s) => st.servicos[s].conectado && !st.servicos[s].revogada;
  const completo = st.configurado && servicos.every(ligado);
  const algum = servicos.some((s) => st.servicos[s].conectado);
  const aberta = digitalAberta ?? !(st.configurado && servicos.some(ligado));
  gear.setAttribute('aria-expanded', String(aberta));
  gear.classList.toggle('alerta', !completo);

  const ok = (cond) => h('span', { class: 'ml-ok' + (cond ? ' sim' : '') }, cond ? '✓' : '○');
  const passos = h('div', { class: 'panel', hidden: !aberta }, h('h2', {}, 'Ligação'),
    h('div', { class: 'ml-step' }, ok(st.configurado), h('div', {}, h('strong', {}, 'App no Google Cloud'),
      h('p', { class: 'muted' }, st.configurado ? 'Chaves gravadas no Cloudflare.'
        : 'Crie um ID do cliente OAuth (Aplicativo da Web) em console.cloud.google.com e grave GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no Cloudflare.'),
      h('p', { class: 'muted' }, 'URI de redirecionamento autorizado:'), copiar(st.retorno))),
    servicos.map((s) => { const d = DIGITAL[s], c = st.servicos[s];
      return h('div', { class: 'ml-step' }, ok(ligado(s)), h('div', {}, h('strong', {}, d.nome),
        h('p', { class: 'muted' }, c.revogada ? 'O Google cancelou a autorização: conecte de novo.' : c.conectado ? `Conectado${c.conta ? `: ${c.conta.nome}` : ''}. Acesso somente leitura.` : d.entrar),
        h('div', { class: 'bar' },
          st.configurado ? h('a', { class: 'btn' + (ligado(s) ? '' : ' primary'), href: `/google/conectar/${s}` }, c.conectado ? 'Conectar de novo' : `Conectar ${d.nome}`) : null,
          c.conectado ? botaoAcao('Desconectar', async () => { if (!confirm(`Desconectar o ${d.nome}?`)) return; await api(`/api/digital/${s}/desconectar`, 'POST'); render(); return 'Conta desconectada.'; }, 'btn danger') : null)));
    }));

  body.replaceChildren(...[passos, algum ? digitalTotal(st) : null, ...servicos.filter((s) => st.servicos[s].conectado).map((s) => digitalServico(s, st.servicos[s]))].filter(Boolean));
}

function digitalTotal(st) {
  const servicos = Object.keys(DIGITAL);
  const somar = (valor) => servicos.reduce((t, s) => t + valor(s), 0);
  const listar = (m) => servicos.map((s) => `${DIGITAL[s].nome} ${fmtBRL(m[s])}`).join(', ');
  const soma = (k) => somar((s) => st.servicos[s][k].valor);
  const parte = (k) => servicos.map((s) => h('span', { class: 'dig-parte' }, `${DIGITAL[s].nome} ${fmtBRL(st.servicos[s][k].valor)}`));
  const totalMes = (m) => somar((s) => m[s]);
  const atual = st.meses[11], anterior = st.meses[10];
  const max = Math.max(0.01, ...st.meses.map(totalMes));
  const barra = (s, v) => (v > 0 ? h('span', { class: `dig-seg dig-${s}`, style: `flex-grow:${v}` }) : null);
  const colunas = st.meses.map((m) => { const total = totalMes(m);
    const texto = `${m.nome} de ${m.chave.slice(0, 4)}: ${fmtBRL(total)} (${listar(m)})`;
    return h('div', { class: 'dig-col', tabindex: '0', 'aria-label': texto },
      h('div', { class: 'dig-area' }, h('div', { class: 'dig-pilha', style: `height:${(total / max) * 100}%` }, [...servicos].reverse().map((s) => barra(s, m[s])))),
      h('small', {}, m.nome.slice(0, 3)),
      h('div', { class: 'dig-dica', 'aria-hidden': 'true' }, h('b', {}, `${m.nome} ${m.chave.slice(0, 4)}`),
        [...servicos].reverse().map((s) => h('span', {}, h('i', { class: `dig-${s}` }), `${DIGITAL[s].nome} ${fmtBRL(m[s])}`)),
        h('span', {}, `Total ${fmtBRL(total)}`)));
  });
  return h('div', { class: 'panel vendas-panel' }, h('h2', {}, 'Ganhos'),
    h('p', { class: 'fat-nota' }, 'Em reais. AdMob e YouTube são estimativas do Google, que podem mudar com ajustes, impostos e câmbio. Workana é o valor já liberado, sem a comissão dela.'),
    h('div', { class: 'fat-meses' },
      bloco(`${atual.nome} (até agora)`, fmtBRL(soma('mes')), parte('mes'), true),
      bloco(anterior.nome, fmtBRL(soma('anterior')), parte('anterior')),
      bloco('Últimos 12 meses', fmtBRL(soma('doze')), parte('doze'))),
    h('h3', { class: 'fat-sub' }, 'Por mês'),
    h('div', { class: 'dig-legenda' }, servicos.map((s) => h('span', {}, h('i', { class: `dig-${s}` }), DIGITAL[s].nome)),
      h('span', { class: 'dig-max' }, `Maior mês: ${fmtBRL(max > 0.01 ? max : 0)}`)),
    h('div', { class: 'dig-graf', role: 'group', 'aria-label': 'Ganhos por mês, AdMob, YouTube e Workana' }, colunas),
    h('details', { class: 'dig-tabela' }, h('summary', {}, 'Ver em tabela'), h('div', { class: 'vendas-tab' }, table([
      ['Mês', (m) => `${m.nome} ${m.chave.slice(0, 4)}`], ...servicos.map((s) => [DIGITAL[s].nome, (m) => fmtBRL(m[s]), 'num']),
      ['Total', (m) => fmtBRL(totalMes(m)), 'num']], [...st.meses].reverse()))));
}

function digitalServico(s, d) {
  const cabeca = h('div', { class: 'bar' }, h('h2', {}, DIGITAL[s].nome),
    botaoAcao('Atualizar', async () => { try { await api(`/api/digital/${s}/atualizar`, 'POST'); } finally { render(); } return 'Números atualizados.'; }));
  const nota = h('p', { class: 'fat-nota' }, [d.conta?.nome, d.em ? `atualizado ${quando(d.em)}` : 'ainda sem números'].filter(Boolean).join(' · '));
  const erro = d.erro ? h('p', { class: 'err' }, d.erro) : null;
  if (!d.em) return h('div', { class: 'panel vendas-panel' }, cabeca, nota, erro);
  if (s === 'admob') {
    const ecpm = (x) => (x.impressoes ? (x.valor / x.impressoes) * 1000 : 0);
    return h('div', { class: 'panel vendas-panel' }, cabeca, nota, erro,
      h('div', { class: 'fat-meses' },
        bloco('Ganhos no mês', fmtBRL(d.mes.valor), `mês anterior ${fmtBRL(d.anterior.valor)}`, true),
        bloco('Impressões no mês', num(d.mes.impressoes), `${num(d.mes.cliques)} cliques`),
        bloco('eCPM no mês', fmtBRL(ecpm(d.mes)), `mês anterior ${fmtBRL(ecpm(d.anterior))}`)),
      h('h3', { class: 'fat-sub' }, 'Por app'),
      h('div', { class: 'vendas-tab' }, table([
        ['App', (a) => h('span', { class: 'item', title: a.nome }, a.nome), 'col-item'], ['Impressões', (a) => num(a.impressoes), 'num'],
        ['eCPM', (a) => fmtBRL(a.ecpm), 'num'], ['No mês', (a) => fmtBRL(a.mes), 'num'], ['12 meses', (a) => fmtBRL(a.doze), 'num']], d.apps)));
  }
  if (s === 'workana') return digitalWorkana(d, cabeca, nota, erro);
  const m = d.dias28;
  return h('div', { class: 'panel vendas-panel' }, cabeca, nota, erro,
    d.monetizado ? null : h('p', { class: 'note' }, 'O YouTube não liberou a receita deste canal. Isso é o normal quando o canal ainda não está no Programa de Parcerias. As visualizações e os inscritos aparecem mesmo assim.'),
    h('div', { class: 'fat-meses' },
      bloco('Receita no mês', d.monetizado ? fmtBRL(d.mes.valor) : '—', d.monetizado ? `mês anterior ${fmtBRL(d.anterior.valor)}` : 'sem monetização', true),
      bloco('Visualizações em 28 dias', num(m.views), `${num(Math.round(m.minutos / 60))} horas assistidas`),
      bloco('Inscritos', d.conta?.inscritos == null ? 'oculto' : num(d.conta.inscritos), `${m.inscritos >= 0 ? '+' : ''}${num(m.inscritos)} em 28 dias`)),
    h('h3', { class: 'fat-sub' }, 'Vídeos mais vistos (28 dias)'),
    h('div', { class: 'vendas-tab' }, table([
      ['Vídeo', (v) => h('a', { class: 'item', href: `https://studio.youtube.com/video/${encodeURIComponent(v.id)}/analytics`, target: '_blank', rel: 'noopener noreferrer', title: v.titulo }, v.titulo), 'col-item'],
      ['Views', (v) => num(v.views), 'num'], ['Horas', (v) => (v.minutos / 60).toLocaleString('pt-BR', { maximumFractionDigits: 1 }), 'num'],
      ...(d.monetizado ? [['Receita', (v) => fmtBRL(v.valor), 'num']] : [])], d.videos)),
    h('p', { class: 'fat-nota dig-pe' }, 'O YouTube leva cerca de 2 a 3 dias para fechar os números, então os últimos dias ainda sobem.'));
}

const SITUACAO = { aguardando: 'Aguardando garantia', andamento: 'Em andamento', concluido: 'Concluído' };
function digitalWorkana(d, cabeca, nota, erro) {
  const abertos = d.projetos.filter((p) => p.situacao === 'andamento');
  const u = d.ultimoSaque;
  const avisos = [
    d.pendentes ? `Ainda faltam ${num(d.pendentes)} e-mails para ler. O ERP continua sozinho a cada 30 minutos, ou toque em Atualizar.` : null,
    d.outraMoeda ? `${num(d.outraMoeda)} aviso(s) em outra moeda ficaram fora da soma em reais.` : null,
    d.naoLidos ? `${num(d.naoLidos)} e-mail(s) da Workana vieram em um formato que o ERP não reconhece e ficaram fora da conta.` : null,
  ].filter(Boolean);
  return h('div', { class: 'panel vendas-panel' }, cabeca, nota, erro, avisos.map((a) => h('p', { class: 'note' }, a)),
    h('div', { class: 'fat-meses' },
      bloco('Liberado no mês', fmtBRL(d.mes.valor), `mês anterior ${fmtBRL(d.anterior.valor)}`, true),
      bloco('Saldo a sacar', d.saldo == null ? '—' : fmtBRL(d.saldo), u ? `último saque ${showDate(u.dia)}` : 'nenhum saque ainda'),
      bloco('Em andamento', num(abertos.length), `${fmtBRL(abertos.reduce((t, p) => t + p.garantido, 0))} em garantia`)),
    h('h3', { class: 'fat-sub' }, 'Projetos'),
    h('div', { class: 'vendas-tab' }, table([
      ['Projeto', (p) => [h('span', { class: 'item', title: p.nome }, p.nome), p.cliente ? h('small', { class: 'muted' }, p.cliente) : null], 'col-item'], ['Situação', (p) => SITUACAO[p.situacao]],
      ['Contratado', (p) => (p.garantido || p.proposta ? fmtBRL(p.garantido || p.proposta) : '—'), 'num'], ['Recebido', (p) => fmtBRL(p.recebido), 'num']], d.projetos)),
    h('p', { class: 'fat-nota dig-pe' }, 'Números tirados dos e-mails da Workana. Contratado é o valor cheio da proposta, e Recebido já vem sem a comissão.'));
}

// Valor recebido da venda (sem custo de produção): calculado no servidor; enquanto não vem, venda − tarifa.
function recebido(v) {
  if (v.liquido != null) return Number(v.liquido);
  return Math.max(0, Number(v.total || 0) - Number(v.tarifa || 0));
}

const title = (k) => PAGES.find(([key]) => key === k)[1];

function render() {
  const nav = document.getElementById('nav');
  nav.replaceChildren(...PAGES.map(([k, t]) => h('a', { href: '#' + k, 'aria-current': k === page ? 'page' : null }, t)));
  renderTabbar();
  const main = document.getElementById('main');
  main.replaceChildren();
  if (!state) return;
  if (EDITORS[page]) listPage(main, page);
  else if (page === 'settings') settingsPage(main);
  else if (page === 'calendar') calendarPage(main);
  else if (page === 'vendas') vendasPage(main);
  else if (page === 'digital') digitalPage(main);
  else if (page === 'processo') processoPage(main);
  else pendingPage(main);
  document.title = `${title(page)} · Senembi T-Labs | ERP`;
}

// ---------- barra inferior (celular) ----------
const ICONS = {
  filaments: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.5"/><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3"/>',
  products: '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
  orders: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
  pending: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8 12 3 3 5-6"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  components: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"/>',
  projects: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  settings: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5"/><circle cx="12" cy="7.8" r=".9"/>',
  processo: '<path d="M4 6h10M4 12h7M4 18h10"/><path d="m15 11 2 2 4-4"/><circle cx="18" cy="18" r="2.5"/>',
  digital: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/>',
  vendas: '<path d="M5 8h14l-1.2 11.2a1.5 1.5 0 0 1-1.5 1.3H7.7a1.5 1.5 0 0 1-1.5-1.3z"/><path d="M9 10V7a3 3 0 0 1 6 0v3"/>',
};
const TAB_MAIN = [['filaments', 'Filamentos'], ['products', 'Produtos'], ['orders', 'Pedidos'], ['vendas', 'Vendas']];
const TAB_MORE = ['digital', 'pending', 'processo', 'components', 'projects', 'calendar', 'settings'];
const icon = (k) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.innerHTML = ICONS[k]; return s; };

function renderTabbar() {
  const inMore = TAB_MORE.includes(page);
  const item = (k, label, extra = {}) => h(extra.button ? 'button' : 'a', { class: 'tab', ...(extra.button ? { type: 'button', onclick: toggleSheet, 'aria-expanded': String(!document.getElementById('sheet').hidden), 'aria-current': inMore ? 'page' : null } : { href: '#' + k, 'aria-current': k === page ? 'page' : null }) },
    h('span', { class: 'pill' }, icon(k)), h('span', { class: 'lbl' }, label));
  document.getElementById('tabbar').replaceChildren(...TAB_MAIN.map(([k, t]) => item(k, t)), item('more', 'Mais', { button: true }));
  document.getElementById('sheet').replaceChildren(...TAB_MORE.map((k) => h('a', { href: '#' + k, 'aria-current': k === page ? 'page' : null }, h('span', { class: 'pill' }, icon(k)), title(k))));
}
function toggleSheet(open) {
  const sheet = document.getElementById('sheet');
  const show = typeof open === 'boolean' ? open : sheet.hidden;
  sheet.hidden = !show; document.getElementById('sheet-bg').hidden = !show;
  document.querySelector('.tabbar button.tab')?.setAttribute('aria-expanded', String(show));
}
document.getElementById('sheet-bg').addEventListener('click', () => toggleSheet(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleSheet(false); });

window.addEventListener('hashchange', () => {
  const k = hashPage();
  toggleSheet(false);
  if (PAGES.some(([key]) => key === k)) { page = k; render(); window.scrollTo(0, 0); }
});

render();
reload().catch((e) => { document.getElementById('main').replaceChildren(h('p', { class: 'err' }, 'Não foi possível carregar os dados: ' + e.message)); });
