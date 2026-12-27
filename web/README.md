# ERP Senembi — versão web (Cloudflare)

Versão do ERP para o navegador, publicada como **Cloudflare Worker** com banco **D1**. Tem as mesmas páginas do app desktop (filamentos, materiais eletrônicos, produtos, pedidos, projetos com Kanban, informações adicionais, calendário e tarefas pendentes) e funciona no computador e no celular.

- `src/core.js`: fórmulas de orçamento e regras de cadastro, portadas de `core.py`/`app.py`. Os cálculos rodam no Worker; o teste `test/core.test.mjs` compara 300 casos com o `core.py`.
- `src/worker.js`: login (usuário e senha, cookie de sessão de 30 dias) e API `/api/*`.
- `public/`: interface (HTML/CSS/JS sem build). `public/vendor/` traz o sql.js 1.10.3 (licença MIT), usado só para ler o `senembi.db` na importação.
- `migrations/0001_esquema.sql`: o mesmo esquema do `senembi.db` (tabelas `records`, `counters`, `settings`, `tasks`).
- `migrations/0002_sincronizacao.sql`: versões (`rev`, `updated_at`), exclusões (`tombstones`) e gatilhos usados pela sincronização com o app desktop.

## Publicar (uma vez)

O banco D1 `erp-senembi` já existe na conta Cloudflare, com as migrações 0001 e 0002 aplicadas, e o ID está em `wrangler.jsonc`. Para futuras migrações: `npx wrangler d1 migrations apply erp-senembi --remote`.

1. Cloudflare → **Workers & Pages** → **Create** → **Import a repository** → escolher `ERP-Senembi`.
2. Em **Build settings**: *Root directory* = `web`, *Deploy command* = `npx wrangler deploy` e *Production branch* = `main`. Não há comando de build.
3. Depois do primeiro deploy: Worker `erp-senembi` → **Settings → Variables and Secrets**:
   - `ERP_USUARIO` (Text) com o seu usuário;
   - `ERP_SENHA` (**Secret**) com uma senha forte;
   - `ERP_SYNC_TOKEN` (**Secret**) com 24 caracteres ou mais, usado pelo app desktop para sincronizar.
   Sem `ERP_USUARIO` e `ERP_SENHA` o site responde 503 e não mostra nada. Sem `ERP_SYNC_TOKEN` a sincronização fica desligada.
4. Abra `https://erp.senembi.com`, entre e, em **Informações adicionais → Importar e exportar dados**, escolha o `senembi.db` (`%LOCALAPPDATA%\Senembi\ERP\senembi.db`). Feche o app desktop antes de copiar o arquivo.

A cada push na `main` que altere `web/`, o Cloudflare publica de novo. O workflow do EXE continua disparando só por `release-version.txt`.

### Opcional

- **Domínio próprio:** Worker → Settings → Domains & Routes → Add → Custom domain (o domínio precisa estar na Cloudflare).
- **Camada extra de acesso:** Zero Trust → Access → Applications → Self-hosted, com o domínio do ERP e a política "Emails = seu e-mail". O Cloudflare pede um código por e-mail antes do login do ERP.

## Dados e backup

- A importação **substitui** todos os dados da versão web, numa única transação: ou importa tudo, ou nada.
- **Baixar cópia (.json)** exporta tudo e pode ser importado de volta.
- O D1 guarda automaticamente 30 dias de histórico (*Time Travel*). Para restaurar: `npx wrangler d1 time-travel restore erp-senembi --timestamp=...`.
- A importação vale para o primeiro carregamento. Depois de ativar a sincronização, use-a no lugar da importação: importar de novo substitui tudo, e os computadores recebem essa substituição.

## Sincronização com o app desktop

No app desktop, use **Configurar web** e informe o endereço (`https://erp.senembi.com`), o `ERP_SYNC_TOKEN` e o número do computador (1 no primeiro PC, 2 no segundo, e assim por diante). Depois disso o app sincroniza ao abrir, a cada 5 minutos, ao fechar e pelo botão **Sincronizar**.

- **O que vai:** filamentos, materiais, produtos, pedidos, projetos, subtarefas, parâmetros e exclusões.
- **Mesmo item alterado nos dois lados:** vale a alteração mais recente, comparando o relógio de quem alterou. Mantenha o relógio do PC no automático.
- **Exclusão contra alteração:** se a alteração for posterior à exclusão, o item continua existindo.
- **Mesmo código criado dos dois lados sem sincronizar** (por exemplo, `OP-00007` na web e no PC): o registro que chegou por último recebe o próximo número, e o app mostra a troca na barra lateral.
- **IDs:** a web usa `id % 16 = 0` e cada PC usa o seu número, então os ids nunca colidem.
- **Sem internet:** as alterações ficam marcadas e são enviadas na próxima sincronização.
- O primeiro PC que sincronizar envia todo o banco local, o que substitui a importação manual.

## Vendas (Mercado Livre, Shopee e TikTok Shop)

Página **Vendas** (no celular, botão **Vendas** da barra inferior), com uma aba para cada canal. Endereços antigos `/#mercadolivre` abrem esta página.

### Mercado Livre
 Cada venda **paga** de um anúncio vinculado vira um pedido no ERP (pagamento "Pago", valor cobrado = total da venda no ML, tarifa do ML guardada no pedido) e baixa o **estoque** do produto. Se a venda for cancelada, o estoque volta e o pedido fica "Cancelado". Vendas feitas antes da primeira conexão são ignoradas.

- **Vínculo anúncio ↔ produto:** pela tabela "Anúncios e produtos" da página, pelo campo *Anúncios do Mercado Livre* do produto (aceita `MLB123…`, link do anúncio ou `MLB123…:variação`) ou, sem fazer nada, quando o **SKU** do anúncio é o código do produto (`PRD-00001`). Venda de anúncio sem vínculo aparece com ⚠️ na lista, sem baixar estoque.
- **Estoque:** campo novo do produto (web e desktop), sincronizado com o app. Pode ficar negativo, para mostrar venda sem peça pronta.
- **Como chega:** o ML chama `POST /ml/notificacoes` (tópico `orders_v2`) e o Worker responde na hora e consulta `/orders/{id}` com o token da conta. Um cron a cada 30 min revisa as vendas dos últimos 2 dias e renova o token (validade de 6 h).
- **Tabelas:** `integracoes` (token da conta) e `ml_vendas` (controle para não baixar duas vezes), criadas pelo próprio Worker (`migrations/0004` é opcional). Não entram na sincronização com o desktop.

Configuração (uma vez):

1. developers.mercadolivre.com.br → **Criar aplicação**, logado na conta de vendedor. *URI de redirect* = `https://erp.senembi.com/ml/retorno`; PKCE desligado; escopos de leitura e *offline access*; tópico **Orders → orders_v2**; *URL de notificações* = `https://erp.senembi.com/ml/notificacoes`.
2. Cloudflare → Worker `erp-senembi` → **Settings → Variables and Secrets**: `ML_APP_ID` (Text, o App ID) e `ML_CLIENT_SECRET` (Secret, a Secret Key).
3. No ERP, página Vendas → aba Mercado Livre: **Conectar conta** e autorizar.

### Shopee

Mesmo comportamento do Mercado Livre (pedido "Pago", baixa de estoque, cancelamento devolve, vendas antes da conexão ignoradas), pela Shopee Open Platform API v2 (`src/shopee.js`).

- **Conta exigida pela Shopee no Brasil:** vendedor **com CNPJ** ("Registered Business Seller") com pelo menos 1 pedido nos últimos 30 dias. O tipo pessoa física está fechado para o BR. App da categoria **Seller In-House System**.
- **Vínculo:** aba Shopee da página Vendas, campo *Anúncios da Shopee* do produto (número do anúncio, `anúncio:model_id` para variação ou link `…-i.LOJA.ANÚNCIO`) ou **SKU** do anúncio/variação igual ao código do produto.
- **Status:** conta como paga a partir de `READY_TO_SHIP` (também `PROCESSED`, `SHIPPED`, `COMPLETED`, `INVOICE_PENDING`…). `CANCELLED` devolve o estoque; `IN_CANCEL` espera a decisão. A tarifa (comissão + serviço + transação) vem de `get_escrow_detail` quando disponível.
- **Como chega:** Push Mechanism código 3 (Order Status Push) em `POST /shopee/notificacoes`; o Worker confere a assinatura (cabeçalho `Authorization` = HMAC-SHA256 de `URL|corpo` com a partner key), responde 200 com corpo vazio e consulta `get_order_detail`. O cron de 30 min revisa os pedidos atualizados nos últimos 2 dias e renova o token (access 4 h, refresh 30 dias). A autorização da loja vale no máximo 365 dias: depois, **Conectar de novo**.
- **Tabela:** `shopee_vendas` (criada pelo Worker; `migrations/0005` é opcional), fora da sincronização.
- **Dados do comprador:** sem a lista de IPs liberados (Workers não têm IP fixo), a Shopee devolve nome/endereço mascarados. O ERP só usa o usuário do comprador, itens e valores.

Configuração (uma vez, depois que a conta de desenvolvedor for aprovada):

1. open.shopee.com → Console → **App List** → criar app **Seller In-House System**. Em *Live Redirect URL Domain* use `erp.senembi.com`. Pedir **Go Live**.
2. Cloudflare → Worker `erp-senembi` → **Variables and Secrets**: `SHOPEE_PARTNER_ID` (Text, o Live Partner ID) e `SHOPEE_PARTNER_KEY` (Secret, a Live Partner Key). Opcional: `SHOPEE_HOST` (padrão `https://openplatform.shopee.com.br`; para testar no sandbox, `https://openplatform.sandbox.test-stable.shopee.sg` com as chaves de teste).
3. Console → **Push Mechanism** → callback `https://erp.senembi.com/shopee/notificacoes` → Verify → ligar **Order Status Push**.
4. No ERP, página Vendas → aba Shopee: **Conectar conta** e autorizar a loja.

### TikTok Shop

Mesmo comportamento da Shopee, pela TikTok Shop Partner API (`src/tiktok.js`). Feita pela documentação e testada só com respostas simuladas: conferir com a primeira venda real.

- **Conta exigida:** loja no TikTok Shop Brasil, que pede **CNPJ** (MEI serve). App do tipo **Custom**, que só acessa a própria loja.
- **Vínculo:** campo *Anúncios do TikTok Shop* do produto (número do produto, `produto:sku_id` para variação ou link) ou **Seller SKU** igual ao código do produto.
- **Status:** `ON_HOLD` (pago, dentro da janela de desistência) aparece como "Em espera" e não baixa estoque. Baixa a partir de `AWAITING_SHIPMENT`. `CANCELLED` devolve o estoque.
- **Valor recebido:** vem do repasse (`/finance/202501/orders/{id}/statement_transactions`), que só fecha dias depois da entrega. Até lá, a lista mostra o total da venda.
- **Como chega:** webhook em `POST /tiktok/notificacoes`, com assinatura conferida (cabeçalho `Authorization` = HMAC-SHA256 de `app_key + corpo` com o app secret). O cron de 30 min revisa os pedidos atualizados nos últimos 2 dias e renova o token (7 dias).
- **Tabela:** `tiktok_vendas` (criada pelo Worker; `migrations/0009` é opcional), fora da sincronização.

Configuração (uma vez, depois de abrir a loja):

1. partner.tiktokshop.com → entrar como **desenvolvedor vendedor** (seller in-house) → **App & Service** → criar app **Custom**, mercado **Brasil**, com **Enable API**. *Redirect URL* = `https://erp.senembi.com/tiktok/retorno`; *Webhook URL* = `https://erp.senembi.com/tiktok/notificacoes`.
2. Em **Manage API**, pedir os escopos de leitura de pedidos (*Order Information*), finanças (*Finance Information*) e lojas autorizadas (*Shop Authorized Information*). Em **Manage Webhook**, ligar **Order status change**.
3. Cloudflare → Worker `erp-senembi` → **Variables and Secrets**: `TIKTOK_APP_KEY` (Text), `TIKTOK_APP_SECRET` (Secret) e `TIKTOK_SERVICE_ID` (Text, em *Basic Information*).
4. No ERP, página Vendas → aba TikTok: **Conectar conta** e autorizar a loja.

## Diferenças em relação ao desktop

- Produto eletrônico e pedido: a quantidade é digitada ao lado de cada item marcado, e não mais numa lista "2,1,4".
- Produto: o formulário mostra uma prévia do orçamento, calculada no servidor, antes de salvar.
- Pedido: ao editar, os itens que já estavam no pedido mantêm o preço unitário da criação (como descrito no README principal). O desktop recalcula com o preço atual do catálogo ao salvar de novo.
- Backup em pasta e atualizador do EXE não se aplicam à web.

## Desenvolvimento local

```bash
cd web
npm install
printf 'ERP_USUARIO=felipe\nERP_SENHA=teste\n' > .dev.vars
npm run dev      # aplica o esquema no D1 local e abre http://localhost:8787
npm test         # compara as fórmulas com o core.py (precisa de python3)
# teste da sincronização contra o Worker local (banco local vazio; acrescente ERP_SYNC_TOKEN ao .dev.vars):
cd .. && ERP_SYNC_URL=http://127.0.0.1:8787 ERP_SYNC_TOKEN=... python -m unittest tests.test_sync
```
