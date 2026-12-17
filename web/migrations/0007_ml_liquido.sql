-- Valor recebido do Mercado Livre por venda (venda − tarifa − frete pago pelo vendedor) e id do envio.
-- O Worker também cria essas colunas sozinho (ALTER em runtime); esta migração é opcional.
ALTER TABLE ml_vendas ADD COLUMN liquido REAL;
ALTER TABLE ml_vendas ADD COLUMN envio_id TEXT NOT NULL DEFAULT '';
