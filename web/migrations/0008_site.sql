-- Loja virtual (WooCommerce em senembi.com.br). O Worker também cria estas tabelas sozinho (src/site.js),
-- então aplicar esta migração é opcional. Elas não entram na sincronização com o app desktop.
CREATE TABLE IF NOT EXISTS integracoes (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS site_vendas (order_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT '',
    record_id INTEGER, baixado INTEGER NOT NULL DEFAULT 0, comprador TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
    resumo TEXT NOT NULL DEFAULT '', total REAL NOT NULL DEFAULT 0, tarifa REAL NOT NULL DEFAULT 0, frete REAL NOT NULL DEFAULT 0,
    liquido REAL, pagamento TEXT NOT NULL DEFAULT '', nota TEXT NOT NULL DEFAULT '', sem_vinculo TEXT NOT NULL DEFAULT '',
    baixas TEXT NOT NULL DEFAULT '[]', criado_em TEXT NOT NULL DEFAULT '', atualizado_em INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_site_vendas_criado ON site_vendas(criado_em);
CREATE TABLE IF NOT EXISTS site_eventos (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, dia TEXT NOT NULL,
    vid TEXT NOT NULL DEFAULT '', tipo TEXT NOT NULL, caminho TEXT NOT NULL DEFAULT '', titulo TEXT NOT NULL DEFAULT '',
    origem TEXT NOT NULL DEFAULT '', disp TEXT NOT NULL DEFAULT '', pais TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_site_eventos_ts ON site_eventos(ts);
CREATE TABLE IF NOT EXISTS site_carrinhos (vid TEXT PRIMARY KEY, itens TEXT NOT NULL DEFAULT '[]', resumo TEXT NOT NULL DEFAULT '',
    total REAL NOT NULL DEFAULT 0, qtd INTEGER NOT NULL DEFAULT 0, email TEXT NOT NULL DEFAULT '', nome TEXT NOT NULL DEFAULT '',
    checkout INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'aberto', pedido TEXT NOT NULL DEFAULT '',
    criado_em INTEGER NOT NULL DEFAULT 0, atualizado_em INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS site_mensagens (id TEXT PRIMARY KEY, tipo TEXT NOT NULL, autor TEXT NOT NULL DEFAULT '',
    texto TEXT NOT NULL DEFAULT '', referencia TEXT NOT NULL DEFAULT '', nota INTEGER, criado_em TEXT NOT NULL DEFAULT '',
    lida INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_site_mensagens_criado ON site_mensagens(criado_em);
