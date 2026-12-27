-- Integração com o TikTok Shop. O Worker também cria esta tabela sozinho (src/tiktok.js),
-- então aplicar esta migração é opcional. Ela não entra na sincronização com o app desktop.
CREATE TABLE IF NOT EXISTS tiktok_vendas (order_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT '',
    record_id INTEGER, baixado INTEGER NOT NULL DEFAULT 0, comprador TEXT NOT NULL DEFAULT '',
    resumo TEXT NOT NULL DEFAULT '', total REAL NOT NULL DEFAULT 0, liquido REAL,
    liquido_em INTEGER NOT NULL DEFAULT 0, sem_vinculo TEXT NOT NULL DEFAULT '', baixas TEXT NOT NULL DEFAULT '[]',
    criado_em TEXT NOT NULL DEFAULT '', atualizado_em INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_tiktok_vendas_criado ON tiktok_vendas(criado_em);
