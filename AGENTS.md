# Backe & Co.: manual obrigatório para IA

> Este manual é da Backe & Co. e vale para qualquer pessoa ou IA que altere o projeto.
>
> **IA: leia este arquivo INTEIRO antes de alterar, apagar, refatorar ou fazer deploy de qualquer coisa neste repositório.**
>
> Na primeira resposta de cada conversa, avise o usuário que este projeto tem um manual (`AGENTS.md`) e que você vai segui-lo.

## 1. Estado do projeto: o site funciona em dois modos

A infraestrutura Cloudflare fica na conta da Backe & Co. Nenhuma credencial fica no código. O site funciona em dois modos, escolhidos só por configuração:

- **Modo WhatsApp (provisório, é o padrão).** Vale enquanto a variável `VITE_API_URL` não existir. O site vai ao ar normalmente. Ao enviar, o formulário abre o WhatsApp da Backe com os dados do visitante já preenchidos. Não há banco, automação nem Turnstile. Só precisa de `VITE_PUBLIC_WHATSAPP_PHONE`.
- **Modo completo.** Vale depois que a infraestrutura Cloudflare for criada na conta da Backe & Co. (seção 2, etapa 2) e `VITE_API_URL` for configurada. Os leads passam a ser salvos no D1, com distribuição para vendedores, envio automático pela API da Meta, follow-up e cópia na Planilha Google (se configurada).
  - **WhatsApp como rede de segurança (opção A).** Quando o Worker salva o lead, o formulário também abre o WhatsApp da Backe & Co. com a mesma mensagem pré-preenchida do modo WhatsApp (`whatsappLeadText`). Se o Worker falhar (rede, timeout, erro, Turnstile indisponível), o formulário cai no WhatsApp direto, para nenhum lead se perder. Só honeypot e formulário inválido não abrem o WhatsApp.

Para ligar o modo completo **não existe atalho**: ou a infraestrutura é recriada seguindo a etapa 2, ou o backend teria de ser escrito do zero. Não é recomendado: o código atual já resolve persistência, retentativas, segurança e LGPD.

Não tente "consertar" o formulário mudando o código. O código está certo: o que falta é configuração.

## 2. Ativação

### Etapa 1: colocar o site no ar (modo WhatsApp, cerca de 10 minutos)

1. Faça o merge do PR do fork na `main`.
2. Em **Settings → Secrets and variables → Actions → Variables**, crie `VITE_PUBLIC_WHATSAPP_PHONE` com o número da Backe, só dígitos e com DDI (ex.: `5561999999999`). Opcional: `VITE_META_PIXEL_ID`.
3. Em **Settings → Pages**:
   - Em **Source**, escolha **GitHub Actions**.
   - Em **Custom domain**, coloque `backe.com.br`. O domínio precisa ter sido removido antes do repositório antigo.
   - Marque **Enforce HTTPS**.
4. Em **Actions → Deploy GitHub Pages**, clique em **Run workflow**.
5. **DNS:**
   - Se `www.backe.com.br` for um CNAME apontando para outro usuário do GitHub (ex.: `ahbreu.github.io`), troque para `<usuario-do-repo>.github.io`.
   - Os registros A do domínio raiz (IPs do GitHub Pages) não mudam.

O workflow **Deploy Cloudflare Worker** fica vermelho até a etapa 2. Isso é esperado: ele falha de propósito quando não há Cloudflare configurada.

### Etapa 2: modo completo (Cloudflare + Meta)

Faça nesta ordem. Os detalhes estão em `worker/README.md` e `docs/production-cloudflare-worker.md`.

1. **Cloudflare (conta da Backe & Co.)**
   - `npx wrangler login`
   - `npx wrangler d1 create backe-leads --config worker/wrangler.toml`
   - Copie o `database_id` retornado para `worker/wrangler.toml`, no lugar de `PREENCHER_COM_ID_DO_D1`, e faça commit. O deploy falha de propósito enquanto o marcador estiver lá.
   - Crie um widget **Turnstile** para os domínios do site. A sitekey é pública e o secret vai para o Worker.
2. **Meta (WhatsApp Cloud API)**: confirme o número e aprove os templates `backe_site_lead_welcome` (`{{1}}` nome, `{{2}}` serviço), `backe_site_lead_followup` e `backe_site_lead_alerta_equipe` (aviso à equipe: `{{1}}` nome, `{{2}}` WhatsApp, `{{3}}` empresa, `{{4}}` interesse).
3. **Secrets do Worker**, sempre via `npx wrangler secret put <NOME> --config worker/wrangler.toml`, nunca no código:
   - `META_WHATSAPP_ACCESS_TOKEN`
   - `META_WHATSAPP_PHONE_NUMBER_ID`
   - `TURNSTILE_SECRET_KEY`
   - `ADMIN_HEALTH_TOKEN`
   - Para o webhook: `META_WEBHOOK_VERIFY_TOKEN` e `META_APP_SECRET`.
   - Para a cópia na Planilha Google (opcional): `SHEETS_WEBHOOK_URL` e `SHEETS_WEBHOOK_TOKEN`. Passo a passo em `docs/google-sheets/README.md`.
4. **Banco e deploy**: `npx wrangler d1 migrations apply backe-leads --remote --config worker/wrangler.toml` e depois `npm run worker:deploy`. Cadastre vendedores no D1 conforme `worker/README.md` (telefones nunca vão para o repositório).
5. **Confira `FRONTEND_URL`** em `worker/wrangler.toml`: precisa ter exatamente os domínios do site.
6. **GitHub, em Settings → Secrets and variables → Actions**:
   - Secrets:
     - `CLOUDFLARE_API_TOKEN`: token com escopo mínimo para Workers e D1.
     - `CLOUDFLARE_ACCOUNT_ID`
     - `ADMIN_HEALTH_TOKEN`: mesmo valor do Worker.
7. **Validação**: `GET <worker>/health` deve responder 200. Envie um lead de teste e confirme `meta_sent` no D1 e, se a planilha estiver ligada, `sheets_status = synced` e a linha na planilha.
8. **Só depois disso**, crie as variáveis `VITE_API_URL` (URL do Worker) e `VITE_TURNSTILE_SITE_KEY` e rode **Deploy GitHub Pages** de novo. O formulário passa sozinho para o modo completo.

## 3. Regras invioláveis

1. **Contrato duplo.** O Express (`backend/`) e o Worker (`worker/`) implementam o mesmo contrato de `POST /api/leads`. Mudou validação, normalização, CORS ou formato de resposta em um? Faça a mesma mudança no outro e em `src/lib/lead.ts`.
2. **Lead nunca se perde.** O lead é salvo (SQLite local / D1) **antes** de qualquer envio à Meta. Não inverta essa ordem e não remova os estados `received`, `processing`, `meta_sent` e `meta_failed`, nem o Cron de reprocessamento. A cópia na Planilha Google segue a mesma regra: só depois do lead salvo no D1, fora do caminho da resposta, com estado próprio (`sheets_status`) e reenvio pelo Cron. Falha da planilha nunca afeta a resposta ao visitante nem a Meta.
3. **Segredos.** Tokens e secrets ficam só no Wrangler e nos GitHub Secrets. Nunca no código, no TOML, em `.env` versionado nem em variável `VITE_*` (tudo que é `VITE_*` vai para o navegador). Nunca imprima valores de secrets.
4. **Segurança.** Não remova nem afrouxe:
   - CORS restrito a `FRONTEND_URL`
   - Turnstile
   - rate limit e idempotência
   - CSP em `src/layouts/Base.astro`
   - comparação em tempo constante do token administrativo
   - as checagens que fazem os workflows falharem quando falta configuração

   Veja `docs/security.md`.
5. **PII / LGPD.** O formulário coleta dados pessoais reais. Não registre payloads em log, não persista IP nem User-Agent e não mude a retenção (180 dias) sem atualizar `src/pages/privacidade.astro`. A planilha segue o mesmo prazo, pela limpeza diária do Apps Script (`docs/google-sheets/`).
   - **Pixel.** Por padrão, só carrega após consentimento. Por decisão da Backe & Co., pode carregar sem consentimento quando `VITE_META_PIXEL_REQUIRE_CONSENT=false`; a Política de Privacidade já troca o texto sozinha conforme essa variável. Em qualquer caso, o Pixel nunca recebe nome, telefone, e-mail ou conteúdo do formulário.
6. **Banco.** Nunca edite nem apague migrations existentes em `worker/migrations/`: só crie uma nova numerada. Não rode SQL destrutivo (`DELETE`, `DROP`, `UPDATE` sem `WHERE`) no D1 remoto.
7. **Configuração.** Toda configuração pública vem de `VITE_*` via `src/config/site.ts`. Nunca coloque URL, sitekey, Pixel, WhatsApp ou e-mail direto no código.
8. **Sem novas dependências.** Não adicione frameworks, bibliotecas de estado, CMS, backends ou serviços (n8n, Evolution, Cloudfy etc. não fazem parte do pipeline). Este é um site pequeno e focado.
   - **Exceção aprovada pela Backe & Co.:** a cópia dos leads para a Planilha Google por um Google Apps Script publicado como App da Web (`worker/src/sheets.js`, migration `0004_sheets_sync.sql` e `docs/google-sheets/`). Não usa pacote npm: o Worker faz um POST JSON com `SHEETS_WEBHOOK_URL` e `SHEETS_WEBHOOK_TOKEN`, que são secrets do Worker. O Google (Planilhas) consta como fornecedor na Política de Privacidade.
9. **Design.** Não mude o visual (layout, CSS, tokens em `src/styles/global.css`, animações) sem pedido explícito do usuário.
10. **Não reescreva o que funciona.** Nada de refatoração "para melhorar" código que não faz parte do pedido.

## 4. O que pode ser alterado com segurança

- **Textos e conteúdo do site:** `src/data/content.ts` (serviços, FAQ, números, clientes, etapas).
- **Imagens e vídeos** em `public/`, mantendo nomes ou atualizando as referências.
- **Valores de configuração**, nas variáveis do GitHub e nos `[vars]` de `worker/wrangler.toml`, como horário comercial e nomes de templates.
- **Vendedores**, cadastrados direto no D1.

Mesmo nesses casos, rode as verificações da seção 6.

## 5. Mapa do projeto

- **Frontend:** site estático em Astro 5 + TypeScript.
  - Página: `src/pages/index.astro`
  - Seções: `src/components/*.astro`
  - Scripts do navegador: `src/scripts/`
  - Conteúdo: `src/data/content.ts`
  - Formulário (payload e validação): `src/lib/lead.ts`
- **Backend local:** Express em `backend/server.js` (porta 3001), com SQLite local e envio à Meta.
- **Produção:** Cloudflare Worker em `worker/`.
  - Rotas de lead e health.
  - D1 como fila durável de saída.
  - `LeadAutomationWorkflow` por lead: horário comercial, distribuição, envio, espera de resposta e follow-up.
  - Cópia na Planilha Google: `worker/src/sheets.js` (envio depois do D1, reenvio pelo Cron) e `docs/google-sheets/` (Apps Script e passo a passo).
  - Cron a cada 5 minutos.
- **Deploy:**
  - Site: GitHub Pages (`.github/workflows/deploy-pages.yml`), no push para `main`.
  - Worker: `.github/workflows/deploy-worker.yml` ou `npm run worker:deploy`.
  - Monitoramento: `.github/workflows/monitor-leads.yml`, de hora em hora.
- **Scripts principais:**
  - Desenvolvimento: `npm run dev`, `npm run dev:frontend`, `npm run dev:backend` e `npm run worker:dev`.
  - Testes: `npm test`, `npm run test:backend`, `npm run test:meta` e `npm run test:lead`.

## 6. Antes de dar qualquer tarefa como concluída

```bash
npm run lint
npm test
npm run test:backend
npm run build
```

Tudo tem de passar. Se algo falhar, conserte a sua alteração, não o teste: nunca apague, pule nem enfraqueça testes ou checagens para ficar verde.

## 7. Comunicação

- Responda no idioma do usuário (português por padrão).
- Antes de editar, diga quais arquivos vai mexer e por quê.
- Se o pedido conflitar com as regras da seção 3, pare antes de editar: explique qual regra seria quebrada e o risco, e só continue com confirmação explícita do usuário.
- Na dúvida, não altere. Pergunte ao usuário.
