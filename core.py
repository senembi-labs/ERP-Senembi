"""Persistência e cálculos do ERP Senembi (sem dependências externas)."""
from __future__ import annotations

import json
import os
import re
import sqlite3
import unicodedata
from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path


DEFAULT_RATES = {
    'Modelagem 3D|Decoração': 70, 'Modelagem 3D|Modelagem orgânica': 100,
    'Modelagem 3D|Projetos de engenharia': 130,
    'Modelagem 3D|Peças de substituição': 85,
    'Modelagem 3D|Engenharia reversa': 140,
    'Eletrônica|Desenvolvimento analógico': 120,
    'Eletrônica|Redes (Wi-Fi, Bluetooth, RF, LoRa)': 150,
    'Eletrônica|Automotivo': 170,
    'Eletrônica|Engenharia reversa': 170,
    'TI|Site': 100, 'TI|Python': 120, 'TI|Mobile': 150,
}
DEFAULT_SETTINGS = {'kwh': 1.0, 'printer_w': 350, 'profit': 30,
                    'modeling_hour': 100, 'electronics_hour': 120, 'technical_hour': 120}
PREFIXES = {'components': 'ELE', 'products': 'PRD',
            'orders': 'OP', 'projects': 'PRO'}
# IDs separados por dispositivo (id % 16): 0 = versão web, 1–15 = computadores com este app.
# Assim registros criados na web e no desktop nunca recebem o mesmo id ao sincronizar.
ID_SLOTS = 16
NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"


def filament_prefix(material, description):
    """Ex.: PLA + Laranja -> PLA-LAR; mantém a sequência fora do prefixo."""
    def letters(value):
        plain = unicodedata.normalize('NFKD', str(value).upper())
        return re.sub(r'[^A-Z0-9]', '', plain)

    return f'{letters(material)[:5] or "MAT"}-{letters(description)[:3] or "SEM"}'


def number(value, label='Valor', *, minimum=0):
    try:
        value = str(value).strip().replace('R$', '').replace(' ', '')
        if ',' in value:
            value = value.replace('.', '').replace(',', '.')
        result = Decimal(value)
    except (InvalidOperation, ValueError):
        raise ValueError(f'{label}: informe um número válido.') from None
    if not result.is_finite() or result < minimum:
        raise ValueError(f'{label}: use um número a partir de {minimum}.')
    return result


def money(value):
    amount = Decimal(str(value)).quantize(Decimal('.01'), rounding=ROUND_HALF_UP)
    return 'R$ ' + f'{amount:,.2f}'.replace(',', 'X').replace('.', ',').replace('X', '.')


def amount(value):
    return float(Decimal(str(value)).quantize(Decimal('.01'), rounding=ROUND_HALF_UP))


def iso_date(value, optional=True):
    value = str(value).strip()
    if not value and optional:
        return ''
    try:
        if re.fullmatch(r'\d{2}/\d{2}/\d{4}', value):
            day, month, year = map(int, value.split('/'))
            return date(year, month, day).isoformat()
        return date.fromisoformat(value).isoformat()
    except ValueError:
        raise ValueError('Data inválida. Use DD/MM/AAAA.') from None


def display_date(value):
    return date.fromisoformat(value).strftime('%d/%m/%Y') if value else ''


def energy_cost(watts, hours, kwh):
    return amount(number(watts, 'Potência') * number(hours, 'Horas') *
                  number(kwh, 'Tarifa') / 1000)


def print_quote(filaments, weight_g, hours, kwh, watts, profit, labor_hours=0, labor_rate=0):
    if not filaments:
        raise ValueError('Selecione ao menos um filamento.')
    # Valor corresponde ao carretel completo; usar o filamento de maior R$/g.
    candidates = []
    for item in filaments:
        reel = number(item['reel_g'], 'Peso do carretel', minimum=Decimal('.001'))
        candidates.append((number(item['value'], 'Valor do carretel') / reel, item['code']))
    rate, worst_code = max(candidates)
    material = number(weight_g, 'Peso da peça') * rate
    energy = Decimal(str(energy_cost(watts, hours, kwh)))
    labor = number(labor_hours, 'Horas de modelagem') * number(labor_rate, 'Hora de modelagem')
    cost = material + energy + labor
    sale = cost * (1 + number(profit, 'Lucro (%)') / 100)
    return {'material': amount(material), 'energy': amount(energy), 'labor': amount(labor),
            'cost': amount(cost), 'sale': amount(sale), 'worst_code': worst_code}


def electronic_quote(parts, prep_hours, hour_rate, profit):
    materials = Decimal('0')
    for part, qty in parts:
        package_qty = number(part['quantity'], 'Quantidade no pacote', minimum=Decimal('1'))
        materials += number(part['package_value'], 'Valor do pacote') / package_qty * number(qty, 'Quantidade')
    labor = number(prep_hours, 'Tempo de preparo') * number(hour_rate, 'Hora técnica')
    cost = materials + labor
    return {'material': amount(materials), 'labor': amount(labor), 'energy': 0,
            'cost': amount(cost), 'sale': amount(cost * (1 + number(profit, 'Lucro (%)') / 100))}


def add_product_cost(quote, extra, profit):
    """Inclui materiais avulsos no custo unitário antes de aplicar o lucro."""
    extra = number(extra, 'Custo adicional')
    result = dict(quote)
    result['material'] = amount(Decimal(str(result['material'])) + extra)
    result['cost'] = amount(Decimal(str(result['cost'])) + extra)
    result['sale'] = amount(Decimal(str(result['cost'])) *
                            (1 + number(profit, 'Lucro (%)') / 100))
    return result


def shopee_items(value):
    """Anúncios da Shopee vinculados ao produto: número do anúncio, 123:456 (variação) ou link do anúncio."""
    out = []
    for part in re.split(r'[\s,;]+', str(value or '')):
        if not part:
            continue
        m = (re.search(r'-i\.\d+\.(\d+)', part) or re.search(r'/product/\d+/(\d+)', part)
             or re.fullmatch(r'(\d{5,})(?::(\d+))?', part))
        if not m:
            raise ValueError(f'Anúncio da Shopee inválido: {part}. Use o número do anúncio ou o link.')
        code = m.group(1) + (f':{m.group(2)}' if m.lastindex and m.lastindex > 1 and m.group(2) else '')
        if code not in out:
            out.append(code)
    return out


def tiktok_items(value):
    """Produtos do TikTok Shop vinculados ao produto: número do produto, 123:456 (variação) ou link."""
    out = []
    for part in re.split(r'[\s,;]+', str(value or '')):
        if not part:
            continue
        m = (re.search(r'/(?:product|pdp)/(?:[^/?#]+/)?(\d{8,})', part)
             or re.fullmatch(r'(\d{8,})(?::(\d+))?', part))
        if not m:
            raise ValueError(f'Anúncio do TikTok inválido: {part}. Use o número do produto ou o link.')
        code = ':'.join(g for g in m.groups() if g)
        if code not in out:
            out.append(code)
    return out


def ml_items(value):
    """Anúncios do Mercado Livre vinculados ao produto: aceita MLB123, MLB-123, links e MLB123:456 (variação)."""
    out = []
    for part in re.split(r'[\s,;]+', str(value or '').upper()):
        if not part:
            continue
        m = re.search(r'MLB-?(\d{6,})(?::(\d+))?', part)
        if not m:
            raise ValueError(f'Anúncio do Mercado Livre inválido: {part}. Use o código MLB do anúncio.')
        code = f'MLB{m.group(1)}' + (f':{m.group(2)}' if m.group(2) else '')
        if code not in out:
            out.append(code)
    return out


def data_dir():
    path = Path(os.environ.get('LOCALAPPDATA') or Path.home() / '.local' / 'share') / 'Senembi' / 'ERP'
    path.mkdir(parents=True, exist_ok=True)
    return path


class Store:
    def __init__(self, path, device=1):
        if not 1 <= int(device) < ID_SLOTS:
            raise ValueError(f'Dispositivo deve estar entre 1 e {ID_SLOTS - 1}.')
        self.device = int(device)
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.path)
        self.db.row_factory = sqlite3.Row
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS records (
                id INTEGER PRIMARY KEY, kind TEXT NOT NULL, code TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL, due TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '',
                payload TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS idx_records_kind_due ON records(kind,due);
            CREATE TABLE IF NOT EXISTS counters (kind TEXT PRIMARY KEY, last_value INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS tasks (
                id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES records(id) ON DELETE CASCADE,
                title TEXT NOT NULL, due TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'A fazer');
        ''')
        self.db.commit()
        self._migrate_sync()
        self._migrate_filament_codes()

    def _migrate_sync(self):
        """Colunas e gatilhos que registram o que mudou desde a última sincronização."""
        with self.db:
            for table in ('records', 'tasks', 'settings'):
                columns = {r[1] for r in self.db.execute(f'PRAGMA table_info({table})')}
                if 'updated_at' not in columns:
                    self.db.execute(f'ALTER TABLE {table} ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0')
                if 'dirty' not in columns:
                    # Dados que já existiam ainda não foram enviados: começam marcados e com a hora da
                    # atualização do app, para que na primeira sincronização prevaleça o que está neste PC.
                    self.db.execute(f'ALTER TABLE {table} ADD COLUMN dirty INTEGER NOT NULL DEFAULT 1')
                    self.db.execute(f'UPDATE {table} SET updated_at = {NOW_MS} WHERE updated_at = 0')
            self.db.executescript(f'''
                CREATE TABLE IF NOT EXISTS deleted (tbl TEXT NOT NULL, id INTEGER NOT NULL,
                    deleted_at INTEGER NOT NULL, dirty INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (tbl, id));
                CREATE TABLE IF NOT EXISTS sync_state (id INTEGER PRIMARY KEY CHECK (id = 1),
                    applying INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 0);
                INSERT OR IGNORE INTO sync_state(id) VALUES (1);
            ''')
            local = '(SELECT applying FROM sync_state WHERE id = 1) = 0'
            for table, key, fields in (('records', 'id', 'kind, code, name, due, status, payload'),
                                       ('tasks', 'id', 'project_id, title, due, status'),
                                       ('settings', 'key', 'value')):
                mark = f'UPDATE {table} SET dirty = 1, updated_at = {NOW_MS} WHERE {key} = NEW.{key};'
                self.db.execute(f'CREATE TRIGGER IF NOT EXISTS {table}_ins_sync AFTER INSERT ON {table} '
                                f'WHEN {local} BEGIN {mark} END')
                self.db.execute(f'CREATE TRIGGER IF NOT EXISTS {table}_upd_sync AFTER UPDATE OF {fields} '
                                f'ON {table} WHEN {local} BEGIN {mark} END')
                if table != 'settings':
                    self.db.execute(f'CREATE TRIGGER IF NOT EXISTS {table}_del_sync AFTER DELETE ON {table} '
                                    f"WHEN {local} BEGIN INSERT OR REPLACE INTO deleted VALUES "
                                    f"('{table}', OLD.id, {NOW_MS}, 1); END")

    def _next_id(self, table):
        """Próximo id da faixa deste computador, sem reaproveitar ids excluídos."""
        top = self.db.execute(f'SELECT max(coalesce((SELECT max(id) FROM {table}), 0), '
                              f"coalesce((SELECT max(id) FROM deleted WHERE tbl='{table}'), 0))").fetchone()[0]
        return (top // ID_SLOTS + 1) * ID_SLOTS + self.device

    def _update_filament_references(self, mapping):
        """Mantém as referências textuais dos orçamentos já cadastrados."""
        if not mapping:
            return
        for product in self.db.execute("SELECT id,payload FROM records WHERE kind='products'"):
            payload = json.loads(product['payload'])
            old = payload.get('worst_code')
            if old in mapping:
                payload['worst_code'] = mapping[old]
                self.db.execute('UPDATE records SET payload=? WHERE id=?',
                                (json.dumps(payload, ensure_ascii=False), product['id']))

    def _migrate_filament_codes(self):
        """Converte códigos antigos sem renumerar filamentos nem trocar suas IDs."""
        rows = self.db.execute(
            "SELECT id,code,name,payload FROM records WHERE kind='filaments' ORDER BY id"
        ).fetchall()
        counter = self.db.execute("SELECT last_value FROM counters WHERE kind='filaments'").fetchone()
        last = counter[0] if counter else 0
        for row in rows:
            suffix = re.search(r'-(\d+)$', row['code'])
            if suffix:
                last = max(last, int(suffix.group(1)))
        mapping = {}
        changes = []
        reserved = {row['code'] for row in self.db.execute(
            "SELECT code FROM records WHERE kind!='filaments'")}
        assigned = set()
        for row in rows:
            suffix = re.search(r'-(\d+)$', row['code'])
            if suffix:
                sequence = int(suffix.group(1))
            else:
                last += 1
                sequence = last
            material = json.loads(row['payload']).get('material', '')
            prefix = filament_prefix(material, row['name'])
            code = f'{prefix}-{sequence:05d}'
            while code in assigned or code in reserved:
                last += 1
                code = f'{prefix}-{last:05d}'
            assigned.add(code)
            if code != row['code']:
                mapping[row['code']] = code
                changes.append((row['id'], code))
        if not changes and (not rows or (counter and counter[0] >= last)):
            return
        with self.db:
            # IDs temporárias evitam colisões enquanto os códigos são renomeados.
            for id_, _ in changes:
                self.db.execute('UPDATE records SET code=? WHERE id=?',
                                (f'__MIGRANDO_FILAMENTO_{id_}__', id_))
            for id_, code in changes:
                self.db.execute('UPDATE records SET code=? WHERE id=?', (code, id_))
            self._update_filament_references(mapping)
            self.db.execute('INSERT INTO counters(kind,last_value) VALUES (?,?) '
                            'ON CONFLICT(kind) DO UPDATE SET last_value=max(last_value,excluded.last_value)',
                            ('filaments', last))

    def setting(self, key):
        row = self.db.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
        return json.loads(row['value']) if row else DEFAULT_SETTINGS.get(key, DEFAULT_RATES.get(key))

    def set_setting(self, key, value):
        with self.db:
            self.db.execute('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                            (key, json.dumps(value, ensure_ascii=False)))

    def all(self, kind):
        return [self._unpack(r) for r in self.db.execute(
            'SELECT * FROM records WHERE kind=? ORDER BY id DESC', (kind,))]

    def get(self, id_):
        row = self.db.execute('SELECT * FROM records WHERE id=?', (id_,)).fetchone()
        return self._unpack(row) if row else None

    @staticmethod
    def _unpack(row):
        result = dict(row)
        for column in ('updated_at', 'dirty'):
            result.pop(column, None)
        result.update(json.loads(result.pop('payload')))
        return result

    def save(self, kind, name, payload, due='', status='', id_=None, code_prefix=None):
        if not name.strip():
            raise ValueError('O nome é obrigatório.')
        due = iso_date(due)
        with self.db:
            if id_ is None:
                prefix = (filament_prefix(payload.get('material', ''), name)
                          if kind == 'filaments' else code_prefix or PREFIXES[kind])
                row = self.db.execute('SELECT last_value FROM counters WHERE kind=?', (kind,)).fetchone()
                count = row[0] + 1 if row else 1
                self.db.execute('INSERT INTO counters VALUES (?,?) ON CONFLICT(kind) DO UPDATE SET last_value=excluded.last_value',
                                (kind, count))
                code = f'{prefix}-{count:05d}'
                cur = self.db.execute('INSERT INTO records(id,kind,code,name,due,status,payload) VALUES (?,?,?,?,?,?,?)',
                                      (self._next_id('records'), kind, code, name.strip(), due, status,
                                       json.dumps(payload, ensure_ascii=False)))
                return cur.lastrowid
            old = self.get(id_)
            if not old or old['kind'] != kind:
                raise ValueError('Registro não encontrado.')
            code = old['code']
            if kind == 'filaments':
                suffix = re.search(r'-(\d+)$', code)
                if suffix is None:
                    raise ValueError('Código de filamento sem número sequencial.')
                code = f'{filament_prefix(payload.get("material", ""), name)}-{int(suffix.group(1)):05d}'
            self.db.execute('UPDATE records SET code=?,name=?,due=?,status=?,payload=? WHERE id=?',
                            (code, name.strip(), due, status,
                             json.dumps(payload, ensure_ascii=False), id_))
            if code != old['code']:
                self._update_filament_references({old['code']: code})
            return id_

    def remove(self, id_):
        with self.db:
            self.db.execute('DELETE FROM records WHERE id=?', (id_,))

    def add_task(self, project_id, title, due=''):
        if not self.get(project_id):
            raise ValueError('Projeto não encontrado.')
        with self.db:
            self.db.execute('INSERT INTO tasks(id,project_id,title,due) VALUES (?,?,?,?)',
                            (self._next_id('tasks'), project_id, title.strip(), iso_date(due)))

    def tasks(self, project_id=None):
        query = '''SELECT t.*,r.name AS project FROM tasks t JOIN records r ON r.id=t.project_id'''
        args = ()
        if project_id is not None:
            query += ' WHERE project_id=?'
            args = (project_id,)
        return [dict(x) for x in self.db.execute(query + ' ORDER BY t.due="",t.due,t.id', args)]

    def task_status(self, id_, status):
        if status not in ('A fazer', 'Em andamento', 'Concluído'):
            raise ValueError('Status inválido.')
        with self.db:
            self.db.execute('UPDATE tasks SET status=? WHERE id=?', (status, id_))

    def delete_task(self, id_):
        with self.db:
            self.db.execute('DELETE FROM tasks WHERE id=?', (id_,))

    def agenda(self):
        orders = [{'date': r['due'], 'source': r['code'], 'description': 'Entrega: '+r['name'],
                   'status': r['status']} for r in self.all('orders') if r['due']]
        tasks = [{'date': t['due'], 'source': 'Projeto', 'description': t['project']+' · '+t['title'],
                  'status': t['status']} for t in self.tasks() if t['due']]
        return sorted(orders + tasks, key=lambda x: x['date'])
