# MeusAgentes IA — Backend (Railway)

Faz sozinho: cadastro (apelido + senha) → pagamento no Mercado Pago → ativação da conta →
link único do membro → +10 MA Coins para quem indicou → resgate a partir de 200 coins.
As coins aparecem na hora, mas só podem ser sacadas 7 dias depois da compra (garantia).

## Passo a passo no Railway
1. Crie um projeto → **New → GitHub Repo** (suba a pasta `backend` num repositório) ou **Deploy from local**.
2. No mesmo projeto: **New → Database → PostgreSQL**. O Railway cria a variável `DATABASE_URL` sozinho
   (se não ligar automático, em Variables do serviço use *Add Reference* → `DATABASE_URL` do Postgres).
3. Em **Variables** do serviço, preencha (veja `.env.example`):
   `JWT_SECRET`, `SITE_URL`, `PUBLIC_URL`, `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `PRECO`, `ADMIN_USER`, `ADMIN_PASS`.
4. Em **Settings → Networking → Generate Domain**. Copie o endereço (ex.: `https://meusagentes-api.up.railway.app`).
   Coloque esse mesmo endereço em `PUBLIC_URL`.
5. As tabelas são criadas automaticamente na primeira vez que o servidor sobe.

## Passo a passo no Mercado Pago
1. Mercado Pago → **Seu negócio → Configurações → Credenciais**: copie o **Access Token de produção** (`MP_ACCESS_TOKEN`).
2. **Suas integrações → (sua aplicação) → Webhooks → Configurar notificações**:
   - URL de produção: `https://SEU-SERVIDOR/webhook/mercadopago`
   - Evento: **Pagamentos**
   - Copie a **Chave secreta** gerada (`MP_WEBHOOK_SECRET`).
3. Faça uma compra de teste (use o valor real e estorne depois) para conferir.

## Nos arquivos do site
- `index.html`: no topo do script, `var API_URL = 'https://SEU-SERVIDOR';`
- `ma_membro.html`: `var API_URL = 'https://SEU-SERVIDOR';`
- `ma_admin.html`: `var API_URL = 'https://SEU-SERVIDOR';` (o login passa a ser validado no servidor com `ADMIN_USER`/`ADMIN_PASS`).

## Segurança já embutida
- Pagamento só é aceito depois de consultado **direto na API do Mercado Pago** (o aviso sozinho não vale).
- Assinatura do webhook validada; cada pagamento é processado uma única vez.
- Senhas criptografadas (bcrypt); limite de tentativas de login/cadastro; `helmet` e CORS restrito ao seu site.
- Valor pago menor que o preço não ativa a conta.
- Estorno/chargeback cancela a comissão do afiliado (mantendo a data de liberação original).

## Rotas
Públicas: `POST /cadastro`, `POST /login`, `POST /visita`, `POST /webhook/mercadopago`
Membro: `GET /me`, `POST /resgate`, `POST /chamados`
Admin: `POST /admin/login`, `GET /admin/dados`, `POST /admin/acao`

## Menu ao vivo (notícias, clima, economia, cripto, bolsa, horóscopo)

O backend tem o módulo `feeds.js` (rotas `GET /feed/:secao/:item` e `GET /cidades?q=`).
Ele busca os dados nas fontes, guarda por alguns minutos (cache) e entrega o mesmo resultado a todos os membros.

Funcionam **sem nenhuma chave**: tempo, previsão, alertas, economia (Banco Central), dólar, ouro/prata,
criptomoedas, notícias e política (RSS do G1), música (Apple Music) e projetos de lei (Câmara).

Precisam de chave (grátis) nas variáveis do Railway — sem a chave só aquele item avisa "será ativado em instantes":
- `BRAPI_TOKEN` — ações em destaque, altas/baixas, FIIs, ETFs, dividendos (brapi.dev)
- `TMDB_KEY` — filmes em cartaz, recomendados e streaming (themoviedb.org)
- `ANTHROPIC_API_KEY` — horóscopo e nostalgia. Cada texto é gerado UMA vez por dia/por signo e reaproveitado, então o custo é de centavos.

No site: em `index-socio.html`, preencha `window.MA_API_URL` (uma única vez) com o endereço do Railway.

### Teto de uso só do menu
`FEED_MAX_PEDIDOS_DIA` (cliques no menu por dia, padrão 200000) e `FEED_MAX_BUSCAS_DIA` (consultas às fontes por dia, padrão 30000).
Ao atingir o teto, só o menu para de buscar coisas novas até o dia seguinte (itens já guardados continuam sendo entregues).
Cadastro, login, pagamento e webhook do Mercado Pago não passam por esse limite.
