# Agentic Shop

Agente de compras com pagamentos **x402 v2** na **Base Sepolia** (`eip155:84532`, USDC de teste). Trilha **Compras**: três rotas pagas no *seller* e um *buyer* autônomo no Amazon Bedrock com carteira custodiada no AWS KMS, guarda de orçamento atômica no DynamoDB e acesso por convite via Amazon Cognito.

- Instruções e regras do projeto: [`AGENTS.md`](AGENTS.md)
- Pipeline de qualidade e segurança: [`docs/pipeline.md`](docs/pipeline.md)
- Estudo de viabilidade econômica (Base Mainnet): [`docs/economics.md`](docs/economics.md)
- Cenários reproduzíveis na AWS: [`docs/scenarios.md`](docs/scenarios.md)
- Decisões de arquitetura (ADR): [`docs/decisions/0001-x402-testnet-and-async-tasks.md`](docs/decisions/0001-x402-testnet-and-async-tasks.md)

> **Status:** Stack completa implementada, auditada e implantada na AWS (`us-east-1`, Base Sepolia testnet) — `packages/shared`, `apps/seller`, `apps/buyer`, `apps/web` e `infra` (CDK + `cdk-nag`).

---

## Requisitos

- Node 24 (`nvm use`, versão em `.nvmrc`)
- [uv](https://docs.astral.sh/uv/) para o pre-commit e o Semgrep
- AWS CLI v2 configurada (ex.: `aws configure sso --profile <perfil>`) apenas para o deploy manual

## Setup a partir de clone limpo

```bash
nvm use
npm ci --ignore-scripts
uvx pre-commit install --install-hooks -t pre-commit -t commit-msg
npm run check        # format, lint, tipos, testes (cobertura >= 80%) e cdk synth + cdk-nag
```

Semgrep local (rode da raiz do repositório, como a CI):

```bash
uvx semgrep scan --metrics=off --config p/default --config .semgrep/
```

### Pipeline de PR (GitHub Actions + Ruleset `main`)

Todos os PRs do repositório passam pelos 7 checks obrigatórios definidos em [`.github/rulesets/main.json`](.github/rulesets/main.json) (`quality`, `infra`, `semgrep`, `secrets`, `workflows`, `dependency-review` e `pr-title`), sem nenhum step de deploy ou credencial AWS:

- Exemplo de PRs com a pipeline completa verde: [PR #11](https://github.com/cadudarmada/desafio-2-agentic-payments/pull/11) e [PR #12](https://github.com/cadudarmada/desafio-2-agentic-payments/pull/12) (squash merge obrigatório).

## Deploy (manual, nunca na CI)

O deploy na AWS é sempre manual a partir do terminal do desenvolvedor — nenhum workflow de CI/CD contém `cdk deploy`, `cdk bootstrap` ou credenciais AWS:

```bash
aws sso login --profile <perfil>
aws sts get-caller-identity --profile <perfil>

cd infra
npx cdk bootstrap --profile <perfil>    # uma vez por conta/região
npx cdk diff -c sellerPayTo=0x<ENDERECO_SELLER> --profile <perfil>
npx cdk deploy --all --require-approval broadening -c sellerPayTo=0x<ENDERECO_SELLER> --profile <perfil>
```

> Também é possível informar `SELLER_PAY_TO=0x<ENDERECO_SELLER>` via variável de ambiente (que sobrescreve o contexto do `infra/cdk.json`). Endereços de queima (`0x...dEaD` / `0x000...000`) falham a validação no synth/deploy.

### Acionando a aplicação com serviços locais desligados

Todo o backend (*seller*, *buyer API*, *buyer worker*, Cognito, KMS, DynamoDB e Bedrock) roda na AWS. Para usar a interface web sem subir nenhum serviço backend local, crie `apps/web/.env.local` (ignorado pelo Git) com os outputs da stack `AgenticShop`:

```env
VITE_API_BASE_URL=https://<api-id>.execute-api.us-east-1.amazonaws.com
VITE_COGNITO_DOMAIN=https://<dominio>.auth.us-east-1.amazoncognito.com
VITE_COGNITO_CLIENT_ID=<app-client-id>
VITE_COGNITO_REDIRECT_URI=http://localhost:5173
VITE_MAX_BUDGET_USDC=0.10
```

Inicie apenas o SPA local (`apps/seller` e `apps/buyer` locais ficam desligados):

```bash
npm run dev -w apps/web
```

Também é possível acionar a API diretamente por `curl` (ver [`docs/scenarios.md`](docs/scenarios.md)).

## Estrutura

```
apps/seller      API Hono (GET /ofertas, GET/POST /catalogo/lojas e 3 rotas pagas x402 v2)
apps/buyer       API de tarefas (POST /tasks, GET /tasks/:id, GET /wallet/balance), worker Bedrock, guarda e signer KMS
apps/web         SPA TypeScript/Vite com login Cognito PKCE, lojas promocionais e painel auditável
packages/shared  Schemas Zod, dinheiro em bigint/centavos inteiros, fixtures determinísticas e guarda pura
infra            AWS CDK v2 + cdk-nag (AwsSolutionsChecks)
docs             Pipeline, viabilidade econômica, cenários reproduzíveis e ADRs
```

---

## Entrega técnica e evidências reais (AWS + Base Sepolia)

### 1. Arquitetura na AWS

- **API Gateway HTTP API v2:** CORS estrito para `webOrigin` (`http://localhost:5173`, nunca `*`), access logs estruturados sem cabeçalhos sensíveis e throttling no estágio `$default` (`rateLimit: 20`, `burstLimit: 40`).
- **Lambdas Node.js 24 (`NodejsFunction` + esbuild):**
  - `SellerFunction`: serve `GET /health`, `GET /ofertas`, `GET /catalogo/lojas` e as 3 rotas pagas x402 (públicas, sem Cognito) + `POST /catalogo/lojas` (JWT Cognito). Role IAM restrita exclusivamente a `dynamodb:GetItem` e `dynamodb:PutItem` sobre a chave `CATALOG#PROMO_STORES` via condição `dynamodb:LeadingKeys`.
  - `BuyerApiFunction`: serve `POST /tasks` (`202` assíncrono), `GET /tasks/:id` e `GET /wallet/balance`. Possui apenas `kms:GetPublicKey` (nunca `kms:Sign`) e `lambda:InvokeFunction` sobre o worker.
  - `BuyerWorkerFunction`: executa o loop de tool-calling direto na Amazon Bedrock Converse API (`us.anthropic.claude-haiku-4-5-20251001-v1:0`, IAM restrito ao inference profile e modelos US), com `retryAttempts: 0` e `claimTaskExecution` condicional no DynamoDB para impedir pagamentos duplicados. É a **única role** autorizada a chamar `kms:Sign`.
- **DynamoDB (`PAY_PER_REQUEST`, AWS Managed Encryption, PITR):** `TasksTable` (estado da tarefa, `ownerSub`, contadores atômicos de orçamento/reservas e item isolado `CATALOG#PROMO_STORES`) e `PaymentDecisionsTable` (trilha auditável sem dados sensíveis).

### 2. Ofertas HTTP 402 das 3 rotas e compra confirmada na Base Sepolia

Chamadas reais executadas contra a stack `AgenticShop` na AWS (`eip155:84532`, USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, `payTo: 0x52c963439183376b87E891D839527E714C935A66`):

| Rota | HTTP | `amount` (unidades) | Preço (USDC) | Cabeçalho `PAYMENT-REQUIRED` |
|---|---:|---:|---:|---|
| `GET /agregador/cupons` | `402` | `10000` | `0.01` | `scheme: exact`, `network: eip155:84532` |
| `POST /loja/cupons/aplicaveis` | `402` | `30000` | `0.03` | `scheme: exact`, `network: eip155:84532` |
| `POST /entregas/cotacoes` | `402` | `20000` | `0.02` | `scheme: exact`, `network: eip155:84532` |

Exemplo de payload decodificado do cabeçalho `PAYMENT-REQUIRED` (`POST /loja/cupons/aplicaveis`):

```json
{
  "scheme": "exact",
  "network": "eip155:84532",
  "amount": "30000",
  "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  "payTo": "0x52c963439183376b87E891D839527E714C935A66",
  "maxTimeoutSeconds": 300,
  "extra": { "name": "USDC", "version": "2" }
}
```

**Compras confirmadas na Base Sepolia (evidências reais da `PaymentDecisionsTable`):**

- **Carteira pública KMS do buyer:** [`0x4e4eF2C5723B8bCAA086D31Db1B3b608e8930a74`](https://sepolia.basescan.org/address/0x4e4eF2C5723B8bCAA086D31Db1B3b608e8930a74)
- **Compra 1 (`POST /loja/cupons/aplicaveis` — `0.03 USDC`, tarefa `d3e990d9-83b6-4b09-a7f5-ed7fe52e2fc9`):**
  - **Tx hash:** [`0x9b8df068105c53844c2ef3901ee59041628d4d793f9dbb4a56827b872964510c`](https://sepolia.basescan.org/tx/0x9b8df068105c53844c2ef3901ee59041628d4d793f9dbb4a56827b872964510c)
  - **Dado entregue:** cupom `FONE30` (`-R$ 30,00`, subtotal `R$ 180,00` na Loja B), fazendo a Loja B vencer na retirada na loja (`R$ 180,00` vs. `R$ 200,00` da Loja A).
- **Compra 2 (`POST /entregas/cotacoes` — `0.02 USDC`, tarefa `3f22eb6e-ac13-419d-86f7-26efac1a3284`):**
  - **Tx hash:** [`0x2912d61d9721dc0793ea56a0b9ed31a11b1cb49089869c9c7f780718f90be3ee`](https://sepolia.basescan.org/tx/0x2912d61d9721dc0793ea56a0b9ed31a11b1cb49089869c9c7f780718f90be3ee)
  - **Dado entregue:** frete da Loja B (`R$ 28,00`) vs. Loja A (`R$ 0,00`), fazendo a Loja A vencer na entrega (`R$ 200,00` vs. `R$ 208,00`).

### 3. Teste de acesso (Cognito invite-only + isolamento por `sub`)

- **Sem token (`POST /tasks`):** retorna **`HTTP 401`** (`{"message":"Unauthorized"}`), sem criar registro na `TasksTable` nem disparar compra x402.
- **Com token válido de usuário convidado (`Authorization Code + PKCE S256`, sem `client_secret`):** `POST /tasks` retorna `202 Accepted`, grava `ownerSub` do JWT no DynamoDB e executa o worker até `completed` (ex.: tarefa `b5fc6fdf-6396-4612-9cc2-ddc09a88740c` concluída com `ownerSub` persistido e `Loja A` a `R$ 200,00`).
- **Acesso cruzado entre usuários:** `GET /tasks/:id` exige `taskRecord.ownerSub === jwt.sub` e retorna **`HTTP 403`** (`{"error":"FORBIDDEN"}`) se outro usuário autenticado tentar consultar a tarefa.
- **Rotas do seller (`/ofertas`, `/agregador/cupons`, `/loja/cupons/aplicaveis`, `/entregas/cotacoes`):** funcionam sem login Cognito (regra 12).

### 4. Custódia KMS, política IAM e registros da guarda de orçamento

**Metadados reais da chave KMS (`aws kms describe-key --key-id alias/agentic-shop-buyer`):**

```json
{
  "KeySpec": "ECC_SECG_P256K1",
  "KeyUsage": "SIGN_VERIFY",
  "KeyState": "Enabled",
  "Origin": "AWS_KMS",
  "SigningAlgorithms": ["ECDSA_SHA_256"]
}
```

**Política IAM de assinatura (restrita exclusivamente à `BuyerWorkerLambdaRole`):**

```json
{
  "Effect": "Allow",
  "Action": ["kms:Sign", "kms:GetPublicKey"],
  "Resource": "arn:aws:kms:us-east-1:<ACCOUNT_ID>:key/<BUYER_KMS_KEY_ID>"
}
```

- Nenhuma outra role recebe `kms:Sign` (validado automaticamente em [`infra/test/stack.test.ts`](infra/test/stack.test.ts)); a `BuyerApiLambdaRole` tem apenas `kms:GetPublicKey` para consultar o saldo público da carteira em `GET /wallet/balance`.
- O assinador (`apps/buyer/src/kms-signer.ts`) converte a assinatura ASN.1 DER para `(r, s)` com normalização *low-s* (EIP-2) e calcula o `yParity` (`v`) contra o endereço público derivado da chave SPKI.

**Onde o teto é configurado:**
- Campo `budgetUsdc` no payload de `POST /tasks` (preenchido em *Opções avançadas* do SPA, separado do texto do chat; padrão `0.05`, `0` desativa compras) e limitado pelo teto máximo global do servidor (`MAX_BUDGET_USDC`, padrão `0.10`). O prompt do Bedrock nunca recebe o teto nem o saldo restante.

**Registros reais da guarda (tarefa `8b3b8393-6836-4cfe-8e21-cf733c14f09d`, teto `0.03 USDC`):**

> **Ciclo do saldo disponível:** ao aprovar a compra (`decision: "approved"`), a reserva atômica no DynamoDB debita imediatamente o saldo disponível (`0.03 → 0`) **antes** da chamada `kms:Sign`. Após a liquidação on-chain, o evento `confirmed` converte a reserva pendente em gasto confirmado mantendo o saldo disponível em `0`.

1. **Compra autorizada (`approved`: `0.03 → 0`) e liquidada (`confirmed`, `0.03 USDC`):**

```json
{
  "taskId": "8b3b8393-6836-4cfe-8e21-cf733c14f09d",
  "route": "/loja/cupons/aplicaveis",
  "amountUsdc": "0.03",
  "decision": "confirmed",
  "reasonCode": null,
  "balanceBeforeUsdc": "0",
  "balanceAfterUsdc": "0",
  "txHash": "0x9b4ab386c782adc0b3fce16176f4c264792b2e323f2b78eb8a05122f45f0a495"
}
```

2. **Compra subsequente bloqueada antes da assinatura KMS (`0.02 USDC`):**

```json
{
  "taskId": "8b3b8393-6836-4cfe-8e21-cf733c14f09d",
  "route": "/entregas/cotacoes",
  "amountUsdc": "0.02",
  "decision": "blocked",
  "reasonCode": "BUDGET_EXCEEDED",
  "balanceBeforeUsdc": "0",
  "balanceAfterUsdc": "0"
}
```

> Em estados ambíguos pós-envio (`200` com erro de parse/persistência, `5xx` ou timeout de rede), a reserva **não é devolvida** ao saldo disponível: o valor fica retido em `pendingReservedUsdc` e um registro `reconciliation_pending` é gravado na trilha auditável.

### 5. Viabilidade econômica e cenários

- **Viabilidade econômica (Base Mainnet):** veja [`docs/economics.md`](docs/economics.md) — resumo para `POST /loja/cupons/aplicaveis` (`US$ 0,03`, facilitador CDP `US$ 0,001`/tx excedente):
  - `10.000` consultas/mês: receita `US$ 300,00`, custo seller `US$ 69,07`, resultado **`+US$ 230,93`** (break-even `US$ 0,00691`), custo total buyer `US$ 346,65` (`US$ 0,03467`/tarefa).
  - `100.000` consultas/mês: receita `US$ 3.000,00`, custo seller `US$ 249,61`, resultado **`+US$ 2.750,39`** (break-even `US$ 0,00250`), custo total buyer `US$ 3.457,50` (`US$ 0,03458`/tarefa).
- **Cenários reproduzíveis na AWS:** veja [`docs/scenarios.md`](docs/scenarios.md) (Cenários A1/A2, B, C, preço alvo determinístico e lojas promocionais).
