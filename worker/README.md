# BACKE Lead Worker

Backend de produção do formulário. O Worker valida e persiste cada lead no D1 antes de chamar a API oficial do WhatsApp Cloud da Meta. Falhas ficam com status `meta_failed` e são reprocessadas a cada cinco minutos pelo Cron Trigger.

## Rotas

- `POST /api/leads`
- `GET /health`
- `GET /api/meta/health` (Bearer `ADMIN_HEALTH_TOKEN`)
- `GET|POST /api/meta/webhook`
- `GET /api/admin/health` (Bearer token; somente contagens, nunca retorna PII)

## Preparação única

```bash
npx wrangler login
npx wrangler d1 create backe-leads --config worker/wrangler.toml
```

Copie o `database_id` retornado para `worker/wrangler.toml`, no lugar de `PREENCHER_COM_ID_DO_D1`, e faça commit. Ele não é uma credencial. Enquanto o marcador estiver lá, o deploy pelo GitHub falha de propósito. Depois:

```bash
npx wrangler d1 migrations apply backe-leads --remote --config worker/wrangler.toml
npx wrangler secret put META_WHATSAPP_ACCESS_TOKEN --config worker/wrangler.toml
npx wrangler secret put META_WHATSAPP_PHONE_NUMBER_ID --config worker/wrangler.toml
npx wrangler secret put TURNSTILE_SECRET_KEY --config worker/wrangler.toml
npx wrangler secret put ADMIN_HEALTH_TOKEN --config worker/wrangler.toml
npm run worker:deploy
```

Antes do deploy, crie e aprove na Meta o template definido em `META_WHATSAPP_TEMPLATE_NAME`. O corpo precisa receber, nesta ordem, `{{1}}` para o nome e `{{2}}` para o serviço de interesse.

Nunca coloque o token da Meta no TOML, GitHub ou frontend como variável `VITE_*`.

## Estados

- `received`: persistido antes do primeiro envio.
- `meta_sent`: aceito pela API da Meta, com o `messageId` armazenado.
- `meta_failed`: envio falhou e aguarda nova tentativa; no máximo 12 tentativas automáticas.

O cron também remove buckets antigos de rate limit e leads com mais de 180 dias. IP e User-Agent não são persistidos no payload nem registrados nos logs de bloqueio. Em produção, `/api/leads` exige uma origem permitida e Turnstile configurado. Para consultar falhas ou a saúde da Meta sem expor dados pessoais, use o secret administrativo.

## Automação durável

`LeadAutomationWorkflow` cria uma instância por lead quando a Meta estiver configurada. Ele aguarda horário comercial, distribui para um vendedor ativo, envia o template inicial com retentativas, espera uma resposta por 24 horas e, se necessário, envia o template de follow-up aprovado. Sem secrets da Meta, nenhum workflow é iniciado e os leads permanecem em `received`.

Quando há um vendedor ativo com telefone, o workflow manda na hora, sem esperar o horário comercial, o template `META_WHATSAPP_SELLER_TEMPLATE_NAME` (`backe_site_lead_alerta_equipe`) para o WhatsApp dele, com `{{1}}` nome, `{{2}}` WhatsApp, `{{3}}` empresa e `{{4}}` interesse do lead. Falha nesse aviso fica registrada em `lead_messages` (`message_type = 'seller_alert'`) e não impede o resto da automação. Leads com mais de 24 horas não geram aviso.

Enquanto `META_WHATSAPP_SEND_TO_LEADS = "false"` (em `wrangler.toml`), só o aviso à equipe é enviado: o lead fica em `received` e não recebe boas-vindas nem follow-up. Troque para `"true"` quando o número definitivo estiver ligado à API.

Cadastre vendedores diretamente no D1, sem versionar telefone no repositório:

```bash
npx wrangler d1 execute backe-leads --remote --config worker/wrangler.toml --command "INSERT INTO sellers (name, phone) VALUES ('Nome', '55DDDNUMERO')"
```

## Planilha Google (opcional)

Depois que o lead é salvo no D1, o Worker envia uma cópia para um Google Apps Script publicado como App da Web (`src/sheets.js`). O envio roda fora do caminho da resposta (`ctx.waitUntil`), e o Cron reenvia o que falhou (`sheets_status` `pending`/`failed`, até 20 tentativas com espera crescente). Falhas da planilha nunca mudam a resposta ao visitante nem o envio à Meta. Secrets: `SHEETS_WEBHOOK_URL` (precisa ser `https://script.google.com/...`) e `SHEETS_WEBHOOK_TOKEN`. Sem eles, nada é enviado e os leads ficam `pending` até a planilha ser ligada. Passo a passo e código do script em [`docs/google-sheets/`](../docs/google-sheets/README.md).

O webhook registra mensagens recebidas sem salvar o conteúdo, atualiza `sent`, `delivered`, `read` e `failed`, marca o lead como respondido e cancela o follow-up pendente. Configure depois `META_WEBHOOK_VERIFY_TOKEN` e `META_APP_SECRET` como secrets.

Teste local: `npm run worker:dev`. O D1 local usa as mesmas migrations. Teste o cron pelo endpoint de scheduled handler exposto pelo Wrangler.

Sem os secrets da Meta, o Worker continua aceitando e persistindo leads, responde `202` com `received` e mantém a caixa de saída para processamento futuro. Isso permite ativar e validar a infraestrutura antes de conectar o WhatsApp. `meta_failed` é reservado para falhas reais depois da ativação.
