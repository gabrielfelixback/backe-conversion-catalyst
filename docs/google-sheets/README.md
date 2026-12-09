# Leads na Planilha Google

Cada lead salvo pelo Worker ganha uma linha numa planilha do Google. A cópia é feita **depois** que o lead está salvo no D1. Se a planilha estiver fora do ar ou mal configurada, nada muda para o visitante nem para a Meta: o lead fica marcado no banco e o Cron (a cada 5 minutos) tenta de novo, com espera crescente, até 20 vezes.

Colunas, nesta ordem:

| Data/hora (Brasília) | Nome | WhatsApp | E-mail | Empresa | Segmento | Faturamento | Interesse | Origem/UTM | Página | Status | ID do lead |
|---|---|---|---|---|---|---|---|---|---|---|---|

- **Status** chega como "Novo". A equipe pode editar essa coluna à vontade: o script nunca sobrescreve uma linha que já existe.
- **ID do lead** é o mesmo número do D1. Ele evita linhas duplicadas quando o Worker reenvia.
- Linhas com mais de 180 dias são apagadas pela limpeza diária, o mesmo prazo do banco e da Política de Privacidade.

## O que você vai precisar

- Uma conta Google da Backe & Co. que seja dona da planilha.
- Um **token**: uma senha longa e aleatória, que você inventa ou gera num gerenciador de senhas (pelo menos 32 caracteres, só letras e números). Ele vai em **dois lugares**: nas Propriedades do script e no secret do Worker.

> Combinado de segurança: o token e a URL do script **nunca** vão para o chat, para e-mail, para o código ou para variáveis `VITE_*`. Cole cada um direto no lugar certo.

## Passo a passo

### 1. Criar a planilha e colar o script

1. Crie (ou abra) a planilha de leads no Google Planilhas.
2. Menu **Extensões → Apps Script**.
3. Apague o conteúdo do arquivo `Código.gs` e cole todo o conteúdo de [`apps-script.gs`](./apps-script.gs).
4. Clique em **Salvar** (ícone de disquete).

### 2. Guardar o token no script

1. No Apps Script, clique em **Configurações do projeto** (ícone de engrenagem, à esquerda).
2. Em **Propriedades do script**, clique em **Adicionar propriedade do script**.
3. Propriedade: `SHEETS_WEBHOOK_TOKEN`. Valor: o token que você gerou.
4. Clique em **Salvar propriedades do script**.

### 3. Publicar como App da Web

1. Clique em **Implantar → Nova implantação**.
2. Em **Selecionar tipo** (engrenagem), escolha **App da Web**.
3. Preencha:
   - **Descrição:** `Leads do site`
   - **Executar como:** `Eu` (a conta dona da planilha)
   - **Quem pode acessar:** `Qualquer pessoa`
4. Clique em **Implantar** e autorize o acesso quando o Google pedir. Se aparecer o aviso "O Google não verificou este app", clique em **Avançado → Acessar (não seguro)**. Isso é normal para scripts próprios.
5. Copie a **URL do app da Web**. Ela termina em `/exec`.

"Qualquer pessoa" é necessário para o Worker conseguir chamar o script sem login. Quem não tiver o token não grava nada.

**Teste rápido:** abra a URL `/exec` no navegador. Deve aparecer `{"ok":true,"service":"backe-leads"}`.

### 4. Ligar a limpeza de 180 dias

1. No editor do Apps Script, escolha a função `instalarLimpezaDiaria` no seletor ao lado de **Executar**.
2. Clique em **Executar** e autorize, se pedir.

Basta uma vez. A limpeza roda todo dia, por volta das 3h.

### 4b. Aviso por e-mail de lead novo (opcional)

Cada lead novo gravado na planilha dispara um e-mail curto: "Novo lead no site #ID", o **interesse** e um link para a planilha. **Sem nome, telefone, e-mail ou empresa**, de propósito: o dado pessoal fica só na planilha e no banco, com o prazo de 180 dias. Reenvios do mesmo lead não geram e-mail de novo. Se o envio falhar, a linha é gravada do mesmo jeito.

1. Em **Configurações do projeto → Propriedades do script**, adicione `NOTIFY_EMAILS` com os e-mails, separados por vírgula (ex.: `a@exemplo.com,b@exemplo.com`). Sem essa propriedade, não sai e-mail.
2. No editor, escolha a função `testarAvisoEmail` e clique em **Executar**. O Google pede para autorizar o envio de e-mail; autorize. Deve chegar um e-mail de teste (lead #0).
3. Em **Implantar → Gerenciar implantações**, edite (lápis) a implantação, escolha **Nova versão** e clique em **Implantar**. A URL continua a mesma.

O envio usa a cota do Gmail da conta dona do script (100 destinatários por dia em conta gratuita), mais que suficiente para o volume do site.

### 5. Colocar os dois secrets no Worker

Pelo terminal, na pasta do projeto:

```bash
npx wrangler secret put SHEETS_WEBHOOK_URL --config worker/wrangler.toml
```

```bash
npx wrangler secret put SHEETS_WEBHOOK_TOKEN --config worker/wrangler.toml
```

O Wrangler pede o valor de cada um: cole a URL `/exec` no primeiro e o token no segundo.

Também dá para fazer pelo painel da Cloudflare: **Workers & Pages → backe-lead-proxy → Settings → Variables and Secrets → Add**, com o tipo **Secret**.

A partir daí, o próximo lead já entra na planilha. Os leads salvos antes também entram, em até 5 minutos, pelo Cron.

## Conferir se está funcionando

- Envie um lead de teste pelo site e veja a linha aparecer na aba **Leads**.
- No D1 (sem mostrar dados pessoais):

  ```bash
  npx wrangler d1 execute backe-leads --remote --config worker/wrangler.toml --command "SELECT sheets_status, COUNT(*) FROM leads GROUP BY sheets_status"
  ```

- `GET <worker>/api/admin/health` com o `ADMIN_HEALTH_TOKEN` mostra `sheetsConfigured`, `sheetsByStatus` e `sheetsExhausted`. O monitor do GitHub (de hora em hora) acusa erro se algum lead esgotar as 20 tentativas.

## Problemas comuns

| Sintoma | Causa provável |
|---|---|
| `sheets_error` com `unauthorized` | O token do Worker e o das Propriedades do script não são iguais. |
| `sheets_error` com "resposta não-JSON" | A implantação não está com **Quem pode acessar: Qualquer pessoa**, ou a URL não é a `/exec`, ou a implantação ainda está numa versão antiga do script (veja a última linha). |
| `sheets_error` com `server_error` | O script deu erro ao gravar. Veja em **Apps Script → Execuções**. Formatar a aba **Leads** como Tabela é suportado; não renomeie a aba nem mude a ordem das colunas. |
| Nada acontece e `sheetsConfigured` é `false` | Falta um dos dois secrets, ou a URL não começa com `https://script.google.com/`. |
| Mudou o código do script e nada mudou | Em **Implantar → Gerenciar implantações**, edite a implantação e escolha **Nova versão**. A URL continua a mesma. |

## Trocar o token

1. Gere um token novo.
2. Atualize a propriedade `SHEETS_WEBHOOK_TOKEN` no script.
3. Rode de novo `npx wrangler secret put SHEETS_WEBHOOK_TOKEN --config worker/wrangler.toml`.

Os envios que falharem nesse intervalo são reenviados sozinhos pelo Cron.
