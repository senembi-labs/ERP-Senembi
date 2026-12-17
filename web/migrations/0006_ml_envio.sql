-- Situação do envio das vendas do Mercado Livre. O Worker também cria a coluna sozinho (src/mercadolivre.js).
ALTER TABLE ml_vendas ADD COLUMN envio TEXT NOT NULL DEFAULT '';
