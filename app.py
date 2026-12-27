"""ERP Senembi T-Labs: catálogo, orçamentos, pedidos e projetos."""
from __future__ import annotations

import calendar
import json
import queue
import sys
import threading
import tkinter as tk
from datetime import date
from pathlib import Path
from tkinter import filedialog, messagebox, ttk
from tkinter import font as tkfont

from backup import Backup
from core import (DEFAULT_RATES, Store, add_product_cost, amount, data_dir, display_date,
                  electronic_quote, energy_cost, iso_date, ml_items, money, number, print_quote, shopee_items, tiktok_items)
from sync import SyncConfig, synchronize
from updater import check_and_stage, launch_cached, read_config

BG, PANEL, DARK, GREEN, MINT, INK = '#edf5f1', '#ffffff', '#153b36', '#228659', '#d9f3dc', '#183831'
FIELD = '#f3f8f5'
BORDER = '#cddfd3'
PAGES = [('Filamentos', 'filaments'), ('Materiais Eletrônicos', 'components'),
         ('Produtos', 'products'), ('Pedidos', 'orders'), ('Projetos', 'projects'),
         ('Informações adicionais', 'settings'), ('Calendário', 'calendar'),
         ('Tarefas Pendentes', 'pending')]
KINDS = {'Impresso': 'printed', 'Eletrônico': 'electronic', 'Mecatrônico': 'mechatronic'}


def resource(filename):
    root = Path(getattr(sys, '_MEIPASS', Path(__file__).resolve().parent))
    return root / 'assets' / filename


class ActionButton(tk.Canvas):
    """Botão de ação com cantos arredondados, estados de foco e hover."""
    COLORS = {
        'primary': (GREEN, '#1a704c', '#14583d', '#ffffff'),
        'secondary': ('#deeee6', '#c7e4d4', '#afd6c1', DARK),
        'danger': ('#fce9e5', '#f6d2cc', '#ebbbb3', '#963d35'),
    }

    def __init__(self, parent, text, command, variant='secondary', background=BG):
        self.face, self.hover, self.pressed, self.ink = self.COLORS[variant]
        self.command = command
        self.label = text
        self.text_font = tkfont.Font(family='Segoe UI', size=10, weight='bold')
        width = max(48, self.text_font.measure(text) + 34)
        super().__init__(parent, width=width, height=38, bg=background,
                         highlightthickness=0, bd=0, cursor='hand2', takefocus=1)
        self._state = 'normal'
        self.bind('<Enter>', lambda e: self._set_state('hover'))
        self.bind('<Leave>', lambda e: self._set_state('normal'))
        self.bind('<ButtonPress-1>', lambda e: (self.focus_set(), self._set_state('pressed')))
        self.bind('<ButtonRelease-1>', self._release)
        self.bind('<Return>', lambda e: self.command())
        self.bind('<space>', lambda e: self.command())
        self.bind('<FocusIn>', lambda e: self._draw())
        self.bind('<FocusOut>', lambda e: self._draw())
        self._draw()

    def _set_state(self, state):
        self._state = state
        self._draw()

    def _release(self, event):
        inside = 0 <= event.x < self.winfo_width() and 0 <= event.y < self.winfo_height()
        self._set_state('hover' if inside else 'normal')
        if inside:
            self.command()

    def _draw(self):
        self.delete('all')
        w, h, r = int(self['width']), int(self['height']), 11
        fill = {'normal': self.face, 'hover': self.hover, 'pressed': self.pressed}[self._state]
        self.create_rectangle(r, 1, w-r, h-1, fill=fill, outline='')
        self.create_rectangle(1, r, w-1, h-r, fill=fill, outline='')
        for x in (1, w-2*r-1):
            for y in (1, h-2*r-1):
                self.create_oval(x, y, x+2*r, y+2*r, fill=fill, outline='')
        self.create_text(w/2, h/2, text=self.label, font=self.text_font, fill=self.ink)
        if self.focus_get() == self:
            self.create_rectangle(3, 3, w-3, h-3, outline=self.ink, dash=(2, 3))


def form_place(parent, widget, span=1):
    """Place a field in a two-column dialog or in a regular stacked panel."""
    if getattr(parent, '_form_columns', False):
        slot = parent._form_next
        if span == 2 and slot % 2:
            slot += 1
        row, col = divmod(slot, 2)
        widget.grid(row=row, column=col, columnspan=span, sticky='ew',
                    padx=(0, 9) if col == 0 and span == 1 else (9, 0) if col else 0,
                    pady=(0, 14))
        parent._form_next = slot + span
    else:
        widget.pack(fill='x', padx=8, pady=(0, 14))


def form_columns(parent):
    parent._form_columns = True
    parent._form_next = 0
    for col in range(2):
        parent.grid_columnconfigure(col, weight=1, uniform='form_fields')


def form_section(parent, title):
    label = tk.Label(parent, text=title.upper(), bg=PANEL, fg=GREEN,
                     font=('Segoe UI', 9, 'bold'), anchor='w')
    form_place(parent, label, span=2)


def form_note(parent, text):
    box = tk.Frame(parent, bg='#e8f5ed', padx=14, pady=12)
    tk.Label(box, text=text, bg='#e8f5ed', fg=DARK, justify='left',
             wraplength=660, font=('Segoe UI', 9)).pack(anchor='w')
    form_place(parent, box, span=2)


def field_box(parent, label):
    box = tk.Frame(parent, bg=PANEL)
    tk.Label(box, text=label, bg=PANEL, fg=DARK, anchor='w',
             font=('Segoe UI', 10, 'bold')).pack(fill='x', pady=(0, 6))
    return box


def entry(parent, label, value='', width=26, span=1):
    box = field_box(parent, label)
    var = tk.StringVar(value=str(value if value is not None else ''))
    tk.Entry(box, textvariable=var, width=width, font=('Segoe UI', 10),
             bg=FIELD, fg=INK, insertbackground=INK, relief='flat', bd=0,
             highlightthickness=1, highlightbackground=BORDER,
             highlightcolor=GREEN).pack(fill='x', ipady=9, ipadx=10)
    form_place(parent, box, span=span)
    return var


def choice(parent, label, options, value=''):
    box = field_box(parent, label)
    var = tk.StringVar(value=value or (options[0] if options else ''))
    ttk.Combobox(box, values=options, textvariable=var, state='readonly',
                 style='Form.TCombobox').pack(fill='x', ipady=3)
    form_place(parent, box)
    return var


class Dialog(tk.Toplevel):
    def __init__(self, app, title, width=850, height=680):
        super().__init__(app.root)
        self.app = app
        self.title(title)
        self.geometry(f'{width}x{height}')
        self.minsize(680, 480)
        self.transient(app.root)
        self.configure(bg=BG)
        self.body = tk.Canvas(self, bg=PANEL, highlightthickness=0)
        scroll = ttk.Scrollbar(self, orient='vertical', command=self.body.yview)
        self.body.configure(yscrollcommand=scroll.set)
        self.body.pack(side='left', fill='both', expand=True)
        scroll.pack(side='right', fill='y')
        self.page = tk.Frame(self.body, bg=PANEL, padx=28, pady=24)
        tk.Label(self.page, text=title, bg=PANEL, fg=DARK,
                 font=('Segoe UI', 19, 'bold'), anchor='w').pack(fill='x', pady=(0, 5))
        tk.Label(self.page, text='Preencha os dados abaixo para salvar o cadastro.',
                 bg=PANEL, fg='#60776b', font=('Segoe UI', 10),
                 anchor='w').pack(fill='x', pady=(0, 24))
        self.content = tk.Frame(self.page, bg=PANEL)
        self.content.pack(fill='x')
        form_columns(self.content)
        self.footer = tk.Frame(self.page, bg=PANEL)
        self.footer.pack(fill='x', pady=(8, 4))
        window = self.body.create_window((0, 0), window=self.page, anchor='nw')
        self.page.bind('<Configure>', lambda e: self.body.configure(scrollregion=self.body.bbox('all')))
        self.body.bind('<Configure>', lambda e: self.body.itemconfigure(window, width=e.width))
        self.grab_set()

    def save_button(self, action):
        ActionButton(self.footer, 'Salvar cadastro', lambda: self.safe(action),
                     'primary', PANEL).pack(side='right')

    def safe(self, action):
        try:
            action()
            self.app.render()
            self.destroy()
        except (ValueError, KeyError) as exc:
            messagebox.showerror('Verifique os dados', str(exc), parent=self)


class ERP:
    def __init__(self, root):
        self.root = root
        self.folder = data_dir()
        self.sync_config = SyncConfig.load(self.folder)
        self.syncing = False
        self.store = Store(self.folder / 'senembi.db', self.sync_config.device)
        self.backup = Backup(self.folder)
        self.current = 'filaments'
        self.month = date.today().replace(day=1)
        self.events = queue.Queue()
        self.closing = False
        self.config = read_config(resource('update_config.json'))
        root.title('Senembi T-Labs | ERP')
        root.geometry('1330x820')
        root.minsize(1080, 640)
        root.configure(bg=BG)
        style = ttk.Style(root)
        style.theme_use('clam')
        style.configure('TFrame', background=PANEL)
        style.configure('TLabel', background=PANEL, foreground=INK, font=('Segoe UI', 10))
        style.configure('TButton', font=('Segoe UI', 10, 'bold'), padding=(15, 9),
                        background='#deeee6', foreground=DARK, borderwidth=0, relief='flat')
        style.map('TButton', background=[('pressed', '#afd6c1'), ('active', '#c7e4d4')])
        style.configure('Accent.TButton', background=GREEN, foreground='white')
        style.map('Accent.TButton', background=[('pressed', '#14583d'), ('active', '#1a704c')],
                  foreground=[('active', 'white')])
        style.configure('Form.TCombobox', font=('Segoe UI', 10), padding=(10, 7),
                        fieldbackground=FIELD, background='#e4f1e9', foreground=INK,
                        arrowcolor=GREEN, borderwidth=1, relief='flat')
        style.map('Form.TCombobox', fieldbackground=[('readonly', FIELD)],
                  foreground=[('readonly', INK)],
                  background=[('active', '#d7ebdf'), ('readonly', '#e4f1e9')])
        style.configure('Treeview', font=('Segoe UI', 10), rowheight=30, background=PANEL)
        style.configure('Treeview.Heading', font=('Segoe UI', 10, 'bold'), background=MINT, foreground=DARK)
        try:
            self.window_icon = tk.PhotoImage(file=str(resource('icon.png')))
            root.iconphoto(True, self.window_icon)
            if sys.platform == 'win32':
                root.iconbitmap(str(resource('senembi.ico')))
        except (tk.TclError, OSError):
            pass
        self.shell()
        self.render()
        root.protocol('WM_DELETE_WINDOW', self.close)
        root.after(1200, self.start_update)
        root.after(120000, self.daily_backup)
        root.after(3000, self.auto_sync)

    def shell(self):
        header = tk.Frame(self.root, bg=DARK, height=110)
        header.pack(fill='x')
        header.pack_propagate(False)
        try:
            self.logo = tk.PhotoImage(file=str(resource('logo.png')))
            tk.Label(header, image=self.logo, bg=DARK).pack(side='left', padx=22)
        except tk.TclError:
            tk.Label(header, text='SENEMBI T-LABS', fg='white', bg=DARK,
                     font=('Segoe UI', 18, 'bold')).pack(side='left', padx=20)
        tk.Label(header, text='ERP · Laboratório de projetos mecatrônicos', bg=DARK,
                 fg=MINT, font=('Segoe UI', 15)).pack(side='left')
        ActionButton(header, 'Pasta de backup', self.select_backup, 'secondary', DARK).pack(
            side='right', padx=18)
        ActionButton(header, 'Configurar web', self.sync_settings, 'secondary', DARK).pack(side='right')
        ActionButton(header, 'Sincronizar', self.sync_now, 'primary', DARK).pack(side='right', padx=(0, 9))
        self.sidebar = tk.Frame(self.root, bg=DARK, width=230)
        self.sidebar.pack(side='left', fill='y')
        self.sidebar.pack_propagate(False)
        self.nav = {}
        for title, key in PAGES:
            b = tk.Button(self.sidebar, text=title, command=lambda k=key: self.go(k),
                          font=('Segoe UI', 11), anchor='w', padx=19, pady=12,
                          relief='flat', bd=0, bg=DARK, fg='white', cursor='hand2')
            b.pack(fill='x')
            self.nav[key] = b
        self.status = tk.StringVar(value='Dados salvos neste computador')
        tk.Label(self.sidebar, textvariable=self.status, wraplength=205,
                 bg=DARK, fg=MINT, padx=10, pady=20).pack(side='bottom')
        self.main = tk.Frame(self.root, bg=BG)
        self.main.pack(side='left', fill='both', expand=True)

    def go(self, key):
        self.current = key
        self.render()

    def render(self):
        for w in self.main.winfo_children():
            w.destroy()
        for k, button in self.nav.items():
            button.configure(bg=GREEN if k == self.current else DARK)
        title = dict((k, t) for t, k in PAGES)[self.current]
        bar = tk.Frame(self.main, bg=BG)
        bar.pack(fill='x', padx=24, pady=(23, 10))
        tk.Label(bar, text=title, bg=BG, fg=DARK, font=('Segoe UI', 22, 'bold')).pack(side='left')
        if self.current in ('filaments', 'components', 'products', 'orders', 'projects'):
            ActionButton(bar, '+ Adicionar', self.add, 'primary').pack(side='right')
            self.list_page()
        elif self.current == 'settings':
            self.settings_page()
        elif self.current == 'calendar':
            self.calendar_page()
        else:
            self.pending_page()

    def table(self, columns):
        wrap = tk.Frame(self.main, bg=PANEL)
        wrap.pack(fill='both', expand=True, padx=24, pady=(5, 24))
        tree = ttk.Treeview(wrap, columns=columns, show='headings', selectmode='browse')
        for col in columns:
            tree.heading(col, text=col)
            tree.column(col, width=145, minwidth=90)
        y = ttk.Scrollbar(wrap, orient='vertical', command=tree.yview)
        x = ttk.Scrollbar(wrap, orient='horizontal', command=tree.xview)
        tree.configure(yscrollcommand=y.set, xscrollcommand=x.set)
        tree.pack(side='left', fill='both', expand=True)
        y.pack(side='right', fill='y')
        x.pack(side='bottom', fill='x')
        return tree

    def list_page(self):
        kind = self.current
        columns = {
            'filaments': ('Código', 'Material', 'Descrição', 'Carretel (g)', 'Valor', 'Fornecedor'),
            'components': ('Código', 'Nome', 'Descrição', 'Qtd/pacote', 'Valor/pacote', 'Fornecedor'),
            'products': ('Código', 'Produto', 'Tipo', 'Custo', 'Preço sugerido', 'Estoque'),
            'orders': ('OP', 'Cliente', 'Produtos', 'Entrega', 'Cobrança', 'Status', 'Pagamento'),
            'projects': ('Código', 'Projeto', 'Cliente', 'Prazo', 'Orçamento', 'Status'),
        }[kind]
        tools = tk.Frame(self.main, bg=BG)
        tools.pack(fill='x', padx=24, pady=4)
        ActionButton(tools, 'Editar selecionado', self.edit).pack(side='left', padx=(0, 9))
        ActionButton(tools, 'Excluir selecionado', self.delete, 'danger').pack(side='left')
        if kind == 'projects':
            ActionButton(tools, 'Abrir Kanban', self.kanban, 'primary').pack(side='left', padx=9)
        self.rows = {str(r['id']): r for r in self.store.all(kind)}
        self.tree = self.table(columns)
        for r in self.rows.values():
            if kind == 'filaments':
                values = (r['code'], r['material'], r['name'], r['reel_g'], money(r['value']), r['supplier'])
            elif kind == 'components':
                values = (r['code'], r['name'], r['description'], r['quantity'], money(r['package_value']), r['supplier'])
            elif kind == 'products':
                values = (r['code'], r['name'], r['type'], money(r['cost']), money(r['sale']), r.get('stock', 0))
            elif kind == 'orders':
                values = (r['code'], r['name'], r['summary'], display_date(r['due']),
                          money(r['charge']), r['status'], r['payment'])
            else:
                values = (r['code'], r['name'], r['client'], display_date(r['due']),
                          money(r['sale']), r['status'])
            self.tree.insert('', 'end', iid=str(r['id']), values=values)
        self.tree.bind('<Double-1>', lambda e: self.edit())

    def selected(self):
        ids = self.tree.selection()
        return self.rows.get(ids[0]) if ids else None

    def add(self):
        {'filaments': self.filament, 'components': self.component,
         'products': self.product, 'orders': self.order, 'projects': self.project}[self.current]()

    def edit(self):
        old = self.selected()
        if not old:
            messagebox.showinfo('Seleção', 'Selecione um registro.', parent=self.root)
            return
        {'filaments': self.filament, 'components': self.component,
         'products': self.product, 'orders': self.order, 'projects': self.project}[self.current](old)

    def delete(self):
        old = self.selected()
        if old and messagebox.askyesno('Excluir', f'Excluir {old["code"]}?', parent=self.root):
            self.store.remove(old['id'])
            self.render()

    def filament(self, old=None):
        d = Dialog(self, 'Filamento' + (f' · {old["code"]}' if old else ''))
        get = lambda k, default='': old.get(k, default) if old else default
        form_section(d.content, 'Identificação')
        material = choice(d.content, 'Material', ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PA-CF', 'Outro'], get('material', 'PLA'))
        name = entry(d.content, 'Descrição (cor, fabricante, acabamento)', get('name'))
        form_section(d.content, 'Estoque e custos')
        reel = entry(d.content, 'Peso de filamento no carretel (g)', get('reel_g', '1000'))
        value = entry(d.content, 'Valor do carretel (R$)', get('value'))
        density = entry(d.content, 'Densidade (g/cm³)', get('density', '1,24'))
        supplier = entry(d.content, 'Fornecedor', get('supplier'))
        def save():
            self.store.save('filaments', name.get(), {'material': material.get(),
                'reel_g': float(number(reel.get(), 'Peso', minimum=0.001)),
                'value': float(number(value.get(), 'Valor')),
                'density': float(number(density.get(), 'Densidade', minimum=0.001)),
                'supplier': supplier.get()}, id_=get('id') or None)
        d.save_button(save)

    def component(self, old=None):
        d = Dialog(self, 'Material eletrônico' + (f' · {old["code"]}' if old else ''))
        get = lambda k, default='': old.get(k, default) if old else default
        form_section(d.content, 'Identificação')
        name = entry(d.content, 'Nome (Arduino, ESP32, transistor...)', get('name'))
        description = entry(d.content, 'Descrição', get('description'))
        form_section(d.content, 'Compra e referência')
        quantity = entry(d.content, 'Quantidade no pacote', get('quantity', '1'))
        value = entry(d.content, 'Valor do pacote (R$)', get('package_value'))
        supplier = entry(d.content, 'Fornecedor', get('supplier'))
        datasheet = entry(d.content, 'Link do datasheet (https://...)', get('datasheet'))
        def save():
            qty = number(quantity.get(), 'Quantidade', minimum=1)
            if qty != int(qty): raise ValueError('Quantidade deve ser inteira.')
            url = datasheet.get().strip()
            if url and not url.startswith(('https://', 'http://')):
                raise ValueError('O datasheet deve ser um endereço HTTP ou HTTPS.')
            self.store.save('components', name.get(), {'description': description.get(),
                'quantity': int(qty), 'package_value': float(number(value.get(), 'Valor')),
                'supplier': supplier.get(), 'datasheet': url}, id_=get('id') or None)
        d.save_button(save)

    def multi_select(self, parent, label, records, selected=None):
        box = field_box(parent, label)
        panel = tk.Frame(box, bg=FIELD, highlightthickness=1, highlightbackground=BORDER)
        panel.pack(fill='x')
        viewport = tk.Canvas(panel, bg=FIELD, highlightthickness=0,
                             height=min(7, max(1, len(records))) * 33 + 6)
        viewport.pack(side='left', fill='both', expand=True)
        if len(records) > 7:
            scrollbar = ttk.Scrollbar(panel, orient='vertical', command=viewport.yview)
            scrollbar.pack(side='right', fill='y')
            viewport.configure(yscrollcommand=scrollbar.set)
        rows = tk.Frame(viewport, bg=FIELD)
        window = viewport.create_window((0, 0), window=rows, anchor='nw')
        rows.bind('<Configure>', lambda e: viewport.configure(scrollregion=viewport.bbox('all')))
        viewport.bind('<Configure>', lambda e: viewport.itemconfigure(window, width=e.width))
        form_place(parent, box, span=2)
        selected = set(selected or [])
        checks = []
        for record in records:
            checked = tk.BooleanVar(value=record['id'] in selected)
            tk.Checkbutton(rows, text=f'{record["code"]} · {record["name"]}',
                           variable=checked, bg=FIELD, fg=INK, selectcolor=FIELD,
                           activebackground=FIELD, activeforeground=DARK,
                           anchor='w', relief='flat', bd=0, padx=10, pady=5,
                           cursor='hand2', font=('Segoe UI', 10)).pack(fill='x')
            checks.append(checked)
        if not records:
            tk.Label(rows, text='Nenhum item cadastrado.', bg=FIELD, fg='#60776b',
                     anchor='w', padx=12, pady=8).pack(fill='x')
        return lambda: [record for record, checked in zip(records, checks) if checked.get()]

    def product(self, old=None):
        d = Dialog(self, 'Produto' + (f' · {old["code"]}' if old else ''), height=780)
        get = lambda k, default='': old.get(k, default) if old else default
        form_section(d.content, 'Dados do produto')
        name = entry(d.content, 'Nome do produto', get('name'))
        kind = choice(d.content, 'Tipo de produto', list(KINDS), get('type', 'Impresso'))
        margin = entry(d.content, 'Lucro sobre o custo (%)',
                       get('profit', self.store.setting('profit')), span=2)
        form_section(d.content, 'Composição e produção')
        detail = tk.Frame(d.content, bg=PANEL)
        form_place(d.content, detail, span=2)
        form_columns(detail)
        state = {}
        def draw(*_):
            for w in detail.winfo_children(): w.destroy()
            detail._form_next = 0
            state.clear()
            mode = kind.get()
            if mode == 'Impresso':
                filaments = self.store.all('filaments')
                state['selected'] = self.multi_select(detail, 'Filamentos possíveis', filaments, get('filament_ids', []))
                state['weight'] = entry(detail, 'Peso de filamento por unidade (g)', get('weight_g', '0'))
                minutes = get('print_minutes', None)
                if minutes is None:  # registro antigo, só em horas
                    minutes = round(float(get('print_hours', 0) or 0) * 60, 2)
                state['minutes'] = entry(detail, 'Tempo de impressão por unidade (min)', f'{float(minutes):g}')
                state['labor_hours'] = entry(detail, 'Horas de modelagem por unidade', get('labor_hours', '0'))
                state['hour_rate'] = entry(detail, 'Hora de modelagem (R$/h)', get('hour_rate', self.store.setting('modeling_hour')))
            elif mode == 'Eletrônico':
                parts = self.store.all('components')
                state['parts'] = self.multi_select(detail, 'Componentes', parts, [x['id'] for x in get('parts', [])])
                state['quantities'] = entry(detail, 'Quantidades na ordem acima (ex.: 2,1,4)',
                                            ','.join(str(x['qty']) for x in get('parts', [])))
                state['hours'] = entry(detail, 'Tempo de preparo (h)', get('prep_hours', '0'))
                state['hour_rate'] = entry(detail, 'Hora técnica (R$/h)', get('hour_rate', self.store.setting('electronics_hour')))
            else:
                products = [r for r in self.store.all('products') if r['type'] in ('Impresso', 'Eletrônico') and r['id'] != get('id')]
                state['selected'] = self.multi_select(detail, 'Produtos impressos e eletrônicos do conjunto',
                                                       products, get('product_ids', []))
                state['hours'] = entry(detail, 'Horas de montagem/integração', get('assembly_hours', '0'))
                state['hour_rate'] = entry(detail, 'Hora técnica (R$/h)', get('hour_rate', self.store.setting('technical_hour')))
            form_note(detail, 'O orçamento é recalculado ao salvar. '
                      'Materiais = filamento (peso × valor do carretel ÷ peso do carretel) + custo adicional. '
                      'Custo = materiais + energia + trabalho; '
                      'preço = custo × (1 + lucro/100).')
        kind.trace_add('write', draw)
        draw()
        form_section(d.content, 'Itens adicionais')
        additional_qty = entry(d.content, 'Quantidade por unidade do produto', f"{float(get('additional_qty', 1) or 0):g}")
        additional_items = entry(d.content, 'Descrição (bucha, parafuso...)', get('additional_items'))
        additional_cost = entry(d.content, 'Custo de cada item adicional (R$)',
                                get('additional_cost', '0'))
        form_section(d.content, 'Estoque e vendas online')
        stock = entry(d.content, 'Estoque (unidades prontas)', get('stock', 0))
        listings = entry(d.content, 'Anúncios do Mercado Livre (MLB...)', ', '.join(get('ml_items', []) or []))
        shopee = entry(d.content, 'Anúncios da Shopee (número ou link)', ', '.join(get('shopee_items', []) or []))
        tiktok = entry(d.content, 'Anúncios do TikTok Shop (número ou link)', ', '.join(get('tiktok_items', []) or []))
        form_note(d.content, 'As vendas pagas no Mercado Livre, na Shopee e no TikTok Shop baixam este estoque e viram pedido (pela versão web). '
                  'Também vincula sozinho quando o SKU do anúncio é o código do produto.')
        def save():
            units = number(stock.get(), 'Estoque', minimum=-1e9)
            if units != int(units): raise ValueError('O estoque deve ser um número inteiro.')
            linked = ml_items(listings.get())
            linked_shopee = shopee_items(shopee.get())
            linked_tiktok = tiktok_items(tiktok.get())
            m = number(margin.get(), 'Lucro')
            mode = kind.get()
            payload = {'type': mode, 'profit': float(m)}
            if mode == 'Impresso':
                items = state['selected']()
                minutes = number(state['minutes'].get(), 'Tempo de impressão (min)')
                quote = print_quote(items, state['weight'].get(), minutes / 60,
                    self.store.setting('kwh'), self.store.setting('printer_w'), m,
                    state['labor_hours'].get(), state['hour_rate'].get())
                payload.update(filament_ids=[i['id'] for i in items], weight_g=float(number(state['weight'].get())),
                    print_minutes=float(minutes), print_hours=float(minutes / 60), labor_hours=float(number(state['labor_hours'].get())),
                    hour_rate=float(number(state['hour_rate'].get())), worst_code=quote['worst_code'])
            elif mode == 'Eletrônico':
                items = state['parts']()
                amounts = [s.strip() for s in state['quantities'].get().split(',') if s.strip()]
                if len(items) != len(amounts) or not items: raise ValueError('Selecione componentes e informe uma quantidade para cada um.')
                parts = [(item, float(number(q, 'Quantidade', minimum=1))) for item, q in zip(items, amounts)]
                quote = electronic_quote(parts, state['hours'].get(), state['hour_rate'].get(), m)
                payload.update(parts=[{'id': i['id'], 'qty': q} for i, q in parts],
                    prep_hours=float(number(state['hours'].get())), hour_rate=float(number(state['hour_rate'].get())))
            else:
                items = state['selected']()
                if not items: raise ValueError('Selecione pelo menos um produto do conjunto.')
                labor = number(state['hours'].get()) * number(state['hour_rate'].get())
                cost = sum((number(i['cost']) for i in items), labor)
                quote = {'material': amount(cost-labor), 'labor': amount(labor), 'energy': 0,
                         'cost': amount(cost), 'sale': amount(cost * (1+m/100))}
                payload.update(product_ids=[i['id'] for i in items], assembly_hours=float(number(state['hours'].get())),
                               hour_rate=float(number(state['hour_rate'].get())))
            add_qty = number(additional_qty.get() or '1', 'Quantidade de itens adicionais')
            add_cost = number(additional_cost.get(), 'Custo adicional')
            payload.update(additional_items=additional_items.get().strip(),
                           additional_qty=float(add_qty), additional_cost=float(add_cost))
            payload.update(add_product_cost(quote, add_qty * add_cost, m))
            payload.update(stock=int(units), ml_items=linked, shopee_items=linked_shopee,
                           tiktok_items=linked_tiktok)
            self.store.save('products', name.get(), payload, id_=get('id') or None)
        d.save_button(save)

    def order(self, old=None):
        d = Dialog(self, 'Pedido' + (f' · {old["code"]}' if old else ''))
        get = lambda k, default='': old.get(k, default) if old else default
        form_section(d.content, 'Cliente e entrega')
        client = entry(d.content, 'Cliente', get('name'))
        due = entry(d.content, 'Entrega (DD/MM/AAAA)', display_date(get('due')))
        form_section(d.content, 'Produtos do pedido')
        products = self.store.all('products')
        selected = self.multi_select(d.content, 'Produtos', products, [x['id'] for x in get('items', [])])
        qty = entry(d.content, 'Quantidades na ordem acima (ex.: 2,1)',
                    ','.join(str(x['qty']) for x in get('items', [])), span=2)
        form_section(d.content, 'Acompanhamento e cobrança')
        status = choice(d.content, 'Status', ['Aberto', 'Em produção', 'Pronto', 'Entregue', 'Cancelado'], get('status', 'Aberto'))
        payment = choice(d.content, 'Pagamento', ['Pendente', 'Parcial', 'Pago'], get('payment', 'Pendente'))
        charge = entry(d.content, 'Cobrança manual (R$) · opcional',
                       get('manual_charge'), span=2)
        def save():
            items = selected()
            amounts = [s.strip() for s in qty.get().split(',') if s.strip()]
            if not items or len(items) != len(amounts): raise ValueError('Selecione produtos e informe uma quantidade para cada um.')
            lines = []
            total = 0
            for product, q in zip(items, amounts):
                n = number(q, 'Quantidade', minimum=1)
                if int(n) != n: raise ValueError('A quantidade deve ser inteira.')
                # Congela o preço unitário no pedido para não mudar com edições no catálogo.
                lines.append({'id': product['id'], 'code': product['code'], 'name': product['name'],
                              'qty': int(n), 'unit_sale': product['sale']})
                total += product['sale'] * int(n)
            manual = charge.get().strip()
            self.store.save('orders', client.get(), {'items': lines,
                'summary': ', '.join(f'{x["qty"]}× {x["name"]}' for x in lines),
                'suggested': amount(total), 'manual_charge': manual,
                'charge': amount(number(manual, 'Cobrança') if manual else total),
                'payment': payment.get()}, due.get(), status.get(), get('id') or None)
        d.save_button(save)

    def project(self, old=None):
        d = Dialog(self, 'Projeto de mecatrônica' + (f' · {old["code"]}' if old else ''), height=780)
        get = lambda k, default='': old.get(k, default) if old else default
        form_section(d.content, 'Dados do projeto')
        name = entry(d.content, 'Nome do projeto', get('name'))
        client = entry(d.content, 'Cliente', get('client'))
        due = entry(d.content, 'Prazo (DD/MM/AAAA)', display_date(get('due')))
        status = choice(d.content, 'Status', ['Planejamento', 'Em desenvolvimento', 'Validação', 'Concluído', 'Cancelado'],
                        get('status', 'Planejamento'))
        form_section(d.content, 'Escopo e qualidade')
        scope = entry(d.content, 'Oportunidade ou problema', get('scope'))
        objective = entry(d.content, 'Objetivo e entregáveis', get('objective'))
        constraints = entry(d.content, 'Restrições e premissas', get('constraints'))
        quality = entry(d.content, 'Critérios de qualidade e aceitação', get('quality'))
        risks = entry(d.content, 'Riscos e testes previstos', get('risks'), span=2)
        form_section(d.content, 'Estimativa e preço')
        specialization = choice(d.content, 'Especialidade para estimativa de hora',
                                ['Hora técnica geral'] + list(DEFAULT_RATES), get('specialization', 'Hora técnica geral'))
        hours = entry(d.content, 'Horas técnicas previstas', get('hours', '0'))
        rate = entry(d.content, 'Valor da hora técnica (R$/h)', get('rate', self.store.setting('technical_hour')))
        def choose_rate(*_):
            if old: return
            rate.set(str(self.store.setting(specialization.get()) if specialization.get() in DEFAULT_RATES
                         else self.store.setting('technical_hour')))
        specialization.trace_add('write', choose_rate)
        materials = entry(d.content, 'Materiais e serviços externos (R$)', get('materials', '0'))
        profit = entry(d.content, 'Lucro (%)', get('profit', self.store.setting('profit')), span=2)
        def save():
            cost = number(hours.get(), 'Horas') * number(rate.get(), 'Hora técnica') + number(materials.get(), 'Materiais')
            sale = cost * (1 + number(profit.get(), 'Lucro')/100)
            project_id = self.store.save('projects', name.get(), {'client': client.get(), 'scope': scope.get(),
                'objective': objective.get(), 'constraints': constraints.get(), 'quality': quality.get(),
                'risks': risks.get(), 'specialization': specialization.get(),
                'hours': float(number(hours.get())), 'rate': float(number(rate.get())),
                'materials': float(number(materials.get())), 'profit': float(number(profit.get())),
                'cost': amount(cost), 'sale': amount(sale)}, due.get(), status.get(), get('id') or None)
            if not old:
                # O marco inicial também aparece no calendário e no Kanban.
                self.store.add_task(project_id, 'Planejar e validar escopo', due.get())
        d.save_button(save)

    def kanban(self):
        project = self.selected()
        if not project: return messagebox.showinfo('Seleção', 'Selecione um projeto.', parent=self.root)
        d = tk.Toplevel(self.root)
        d.title('Kanban · '+project['name'])
        d.geometry('950x570')
        d.configure(bg=BG)
        d.transient(self.root)
        form = tk.Frame(d, bg=BG)
        form.pack(fill='x', padx=15, pady=14)
        title = ttk.Entry(form, width=45)
        title.pack(side='left', padx=5)
        due = ttk.Entry(form, width=16)
        due.insert(0, 'DD/MM/AAAA')
        due.pack(side='left', padx=5)
        board = tk.Frame(d, bg=BG)
        board.pack(fill='both', expand=True, padx=12)
        def refresh():
            for widget in board.winfo_children(): widget.destroy()
            tasks = self.store.tasks(project['id'])
            for col, status in enumerate(('A fazer', 'Em andamento', 'Concluído')):
                frame = tk.Frame(board, bg=PANEL, padx=10, pady=10)
                frame.grid(row=0, column=col, sticky='nsew', padx=5)
                board.grid_columnconfigure(col, weight=1)
                tk.Label(frame, text=status, bg=PANEL, fg=DARK,
                         font=('Segoe UI', 12, 'bold')).pack(anchor='w', pady=8)
                for task in tasks:
                    if task['status'] != status: continue
                    card = tk.Frame(frame, bg=MINT, padx=8, pady=8)
                    card.pack(fill='x', pady=5)
                    tk.Label(card, text=task['title']+'\n'+display_date(task['due']),
                             bg=MINT, fg=INK, justify='left', wraplength=250).pack(anchor='w')
                    actions = tk.Frame(card, bg=MINT)
                    actions.pack(anchor='w')
                    for label, target in (('←', 'A fazer' if status == 'Em andamento' else 'Em andamento'),
                                          ('→', 'Em andamento' if status == 'A fazer' else 'Concluído')):
                        if target != status:
                            ActionButton(actions, label,
                                lambda i=task['id'], s=target: (self.store.task_status(i,s), refresh()),
                                background=MINT).pack(side='left', padx=(0, 5))
                    ActionButton(actions, 'Excluir', lambda i=task['id']: (
                        self.store.delete_task(i), refresh()), 'danger', MINT).pack(side='left')
        def add():
            try:
                self.store.add_task(project['id'], title.get(), '' if due.get() == 'DD/MM/AAAA' else due.get())
                title.delete(0, 'end')
                refresh()
            except ValueError as exc: messagebox.showerror('Tarefa', str(exc), parent=d)
        ActionButton(form, 'Adicionar subtarefa', add, 'primary').pack(side='left')
        refresh()

    def settings_page(self):
        canvas = tk.Canvas(self.main, bg=BG, highlightthickness=0)
        scroll = ttk.Scrollbar(self.main, command=canvas.yview)
        canvas.configure(yscrollcommand=scroll.set)
        canvas.pack(side='left', fill='both', expand=True, padx=(24, 0), pady=8)
        scroll.pack(side='right', fill='y', pady=8)
        panel = ttk.Frame(canvas, padding=18)
        slot = canvas.create_window((0, 0), window=panel, anchor='nw')
        panel.bind('<Configure>', lambda e: canvas.configure(scrollregion=canvas.bbox('all')))
        canvas.bind('<Configure>', lambda e: canvas.itemconfigure(slot, width=e.width))
        ttk.Label(panel, text='Energia e precificação', font=('Segoe UI', 14, 'bold')).pack(anchor='w')
        keys = [('kwh', 'Tarifa de energia (R$/kWh)'), ('printer_w', 'Potência média da impressora (W)'),
                ('profit', 'Lucro padrão (%)'), ('modeling_hour', 'Hora de modelagem padrão (R$/h)'),
                ('electronics_hour', 'Hora eletrônica padrão (R$/h)'),
                ('technical_hour', 'Hora técnica de projetos (R$/h)')]
        vars_ = {key: entry(panel, label, self.store.setting(key)) for key, label in keys}
        ttk.Label(panel, text='Calculadora: consumo (kWh) = potência (W) × horas / 1000.').pack(anchor='w', pady=12)
        calc_w = entry(panel, 'Potência do equipamento para simulação (W)', self.store.setting('printer_w'))
        calc_h = entry(panel, 'Horas de uso por dia', 8)
        calc_days = entry(panel, 'Dias de uso por mês', 22)
        result = ttk.Label(panel, text='')
        result.pack(anchor='w', pady=8)
        def calculate():
            try:
                hours = number(calc_h.get()) * number(calc_days.get())
                kwh = number(calc_w.get()) * hours / 1000
                result.configure(text=f'Consumo: {kwh:.2f} kWh/mês · Custo: {money(energy_cost(calc_w.get(), hours, vars_["kwh"].get()))}/mês')
            except ValueError as exc: messagebox.showerror('Energia', str(exc), parent=self.root)
        ActionButton(panel, 'Calcular energia', calculate, background=PANEL).pack(anchor='w', pady=8)
        ttk.Label(panel, text='Horas sugeridas por especialidade · altere para sua realidade',
                  font=('Segoe UI', 14, 'bold')).pack(anchor='w', pady=(22, 6))
        ttk.Label(panel, text='Estimativas iniciais editáveis em R$/h; não são tabela oficial.').pack(anchor='w')
        rates = {key: entry(panel, key.replace('|', ' · '), self.store.setting(key)) for key in DEFAULT_RATES}
        ttk.Label(panel, text='Simular preço de serviço', font=('Segoe UI', 12, 'bold')).pack(anchor='w', pady=(18, 0))
        service = choice(panel, 'Tipo de trabalho', list(DEFAULT_RATES))
        service_hours = entry(panel, 'Horas estimadas', '1')
        quote_label = ttk.Label(panel, text='')
        quote_label.pack(anchor='w', pady=8)
        def service_quote():
            try:
                subtotal = number(rates[service.get()].get()) * number(service_hours.get(), 'Horas')
                sale = subtotal * (1 + number(vars_['profit'].get(), 'Lucro') / 100)
                quote_label.configure(text=f'Base: {money(subtotal)} · Com lucro: {money(sale)}')
            except ValueError as exc: messagebox.showerror('Simulação', str(exc), parent=self.root)
        ActionButton(panel, 'Calcular serviço', service_quote, background=PANEL).pack(anchor='w', pady=6)
        def save():
            try:
                # Valida tudo antes de qualquer alteração persistente.
                values = {key: float(number(var.get(), key)) for key, var in {**vars_, **rates}.items()}
                for key, val in values.items(): self.store.set_setting(key, val)
                self.status.set('Parâmetros de cálculo salvos')
                messagebox.showinfo('Parâmetros', 'Valores salvos. Reabra um produto para recalcular seu orçamento.', parent=self.root)
            except ValueError as exc: messagebox.showerror('Verifique os valores', str(exc), parent=self.root)
        ActionButton(panel, 'Salvar parâmetros', save, 'primary', PANEL).pack(anchor='w', pady=20)
        ttk.Label(panel, text='Referências: adrianoaoli.com/eletronica/calculadora-consumo-eletrico.html\n'
                  'workana.com/pt/freelancers/brasil/modelacao-3d · sebrae.com.br (precificação).',
                  wraplength=800).pack(anchor='w', pady=10)

    def calendar_page(self):
        line = tk.Frame(self.main, bg=BG)
        line.pack(fill='x', padx=24)
        ActionButton(line, '◀', lambda: self.move_month(-1)).pack(side='left')
        tk.Label(line, text=f'{calendar.month_name[self.month.month]} {self.month.year}',
                 bg=BG, fg=DARK, font=('Segoe UI', 14, 'bold')).pack(side='left', padx=15)
        ActionButton(line, '▶', lambda: self.move_month(1)).pack(side='left')
        events = self.store.agenda()
        month_events = [r for r in events if r['date'].startswith(self.month.strftime('%Y-%m'))]
        weeks = calendar.monthcalendar(self.month.year, self.month.month)
        frame = tk.Frame(self.main, bg=BG)
        frame.pack(fill='both', expand=True, padx=24, pady=12)
        for col, label in enumerate(('Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom')):
            frame.grid_columnconfigure(col, weight=1)
            tk.Label(frame, text=label, bg=DARK, fg='white', pady=7).grid(row=0, column=col, sticky='ew', padx=2)
        for row, week in enumerate(weeks, 1):
            frame.grid_rowconfigure(row, weight=1)
            for col, day in enumerate(week):
                box = tk.Frame(frame, bg=PANEL if day else BG, bd=1, relief='solid')
                box.grid(row=row, column=col, sticky='nsew', padx=2, pady=2)
                if not day: continue
                tk.Label(box, text=str(day), bg=PANEL, fg=GREEN if day == date.today().day and
                         self.month.month == date.today().month else INK, font=('Segoe UI', 10, 'bold')).pack(anchor='nw', padx=5)
                for event in [x for x in month_events if int(x['date'][-2:]) == day][:3]:
                    tk.Label(box, text=event['source']+' '+event['description'], bg=MINT, fg=INK,
                             wraplength=155, anchor='w', justify='left').pack(fill='x', padx=3, pady=2)

    def move_month(self, delta):
        m = self.month.year * 12 + self.month.month - 1 + delta
        self.month = date(m//12, m%12+1, 1)
        self.render()

    def pending_page(self):
        tree = self.table(('Prazo', 'Origem', 'Tarefa ou entrega', 'Status'))
        open_status = {'A fazer', 'Em andamento', 'Aberto', 'Em produção', 'Pronto'}
        for i, event in enumerate(self.store.agenda()):
            if event['status'] in open_status:
                tree.insert('', 'end', iid=str(i), values=(display_date(event['date']), event['source'],
                            event['description'], event['status']))

    def sync_settings(self):
        d = Dialog(self, 'Sincronização com o ERP web', height=560)
        cfg = self.sync_config
        form_note(d.content, 'Endereço do ERP no Cloudflare (ex.: https://erp.senembi.com) e o token '
                  'criado no segredo ERP_SYNC_TOKEN do Worker. Alterações feitas aqui e na web são trocadas ao abrir, '
                  'a cada 5 minutos, ao fechar e pelo botão Sincronizar; se o mesmo item mudar nos dois lados, '
                  'vale a alteração mais recente.')
        url = entry(d.content, 'Endereço do ERP web', cfg.url, span=2)
        token = entry(d.content, 'Token de sincronização', cfg.token, span=2)
        device = entry(d.content, 'Número deste computador (1 a 15; diferente em cada PC)', cfg.device)
        def save():
            new = SyncConfig(url.get(), token.get(), int(number(device.get(), 'Número do computador', minimum=1)))
            if new.device != cfg.device and self.store.db.execute('SELECT 1 FROM sync_state WHERE cursor>0').fetchone():
                raise ValueError('Este computador já sincronizou; mantenha o mesmo número.')
            new.save(self.folder)
            self.sync_config = new
            self.store.device = new.device
            self.root.after(200, self.sync_now)
        d.save_button(save)

    def sync_now(self, quiet=False):
        if not self.sync_config.ready:
            if not quiet: self.sync_settings()
            return
        if self.syncing or self.closing: return
        self.syncing = True
        self.status.set('Sincronizando com o ERP web…')
        config = self.sync_config
        def work():
            try: self.events.put(('sync', synchronize(self.store.path, config)))
            except Exception as exc: self.events.put(('sync_error', str(exc)))
        threading.Thread(target=work, daemon=True).start()

    def auto_sync(self):
        if self.closing: return
        self.sync_now(quiet=True)
        self.root.after(300000, self.auto_sync)

    def select_backup(self):
        folder = filedialog.askdirectory(title='Escolha a pasta para backups automáticos')
        if folder:
            try:
                self.backup.select(folder)
                self.status.set('Backup diário: '+folder)
            except (OSError, ValueError) as exc: messagebox.showerror('Backup', str(exc), parent=self.root)

    def daily_backup(self):
        if self.closing: return
        def work():
            try:
                result = self.backup.create(self.store.path)
                self.events.put(('backup', result))
            except Exception as exc:
                self.events.put(('error', str(exc)))
        threading.Thread(target=work, daemon=True).start()
        self.root.after(3600000, self.daily_backup)

    def start_update(self):
        def work():
            try:
                version = check_and_stage(self.config, self.folder)
                if version: self.events.put(('update', version))
            except Exception as exc:
                self.events.put(('error', 'Atualização: '+str(exc)))
        threading.Thread(target=work, daemon=True).start()
        self.poll_events()

    def poll_events(self):
        try:
            while True:
                kind, message = self.events.get_nowait()
                if kind == 'backup':
                    self.status.set('Backup concluído' if not message.selected_error else
                                    'Backup local salvo; pasta escolhida indisponível')
                elif kind == 'sync':
                    self.syncing = False
                    renamed = ''.join(f' {x["from"]}→{x["to"]}' for x in message.renamed)
                    self.status.set(f'Sincronizado: {message.sent} enviados, {message.received} recebidos.'
                                    + (f' Códigos ajustados:{renamed}' if renamed else ''))
                    if message.received or message.renamed: self.render()
                elif kind == 'sync_error':
                    self.syncing = False
                    self.status.set('Sincronização: ' + message)
                elif kind == 'update':
                    self.status.set(f'Versão {message} pronta. Reinicie para atualizar.')
                else: self.status.set(message)
        except queue.Empty: pass
        if not self.closing: self.root.after(900, self.poll_events)

    def close(self):
        if self.closing: return
        self.closing = True
        self.store.db.commit()
        dialog = tk.Toplevel(self.root)
        dialog.title('Cópia de segurança')
        dialog.geometry('370x140')
        dialog.transient(self.root)
        dialog.protocol('WM_DELETE_WINDOW', lambda: None)
        ttk.Label(dialog, text='Sincronizando e fazendo backup' if self.sync_config.ready else 'Backup sendo realizado',
                  font=('Segoe UI', 14, 'bold')).pack(pady=(22, 10))
        ttk.Progressbar(dialog, mode='indeterminate').pack(fill='x', padx=35, pady=10)
        dialog.grab_set()
        done = queue.Queue()
        def work():
            if self.sync_config.ready:
                try: synchronize(self.store.path, self.sync_config, timeout=10)
                except Exception: pass  # sem internet: as alterações seguem marcadas para a próxima vez
            try: done.put(self.backup.create(self.store.path))
            except Exception as exc: done.put(exc)
        threading.Thread(target=work, daemon=True).start()
        def poll():
            try: result = done.get_nowait()
            except queue.Empty: return self.root.after(120, poll)
            if isinstance(result, Exception):
                messagebox.showerror('Backup', f'Não foi possível concluir o backup: {result}', parent=dialog)
                self.closing = False
                dialog.destroy()
                return
            dialog.destroy()
            self.store.db.close()
            self.root.destroy()
        poll()


def main():
    config = read_config(resource('update_config.json'))
    if launch_cached(config, data_dir()): return
    root = tk.Tk()
    ERP(root)
    root.mainloop()


if __name__ == '__main__':
    main()
