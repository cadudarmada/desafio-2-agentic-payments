# Agentic Shop

Agente de compras com pagamentos **x402 v2** na **Base Sepolia** (`eip155:84532`, USDC de teste). Trilha **Compras**: três rotas pagas no *seller* e um *buyer* autônomo no Amazon Bedrock com carteira custodiada no AWS KMS, guarda de orçamento atômica no DynamoDB e acesso por convite via Amazon Cognito.

Instruções para agentes de código: [`AGENTS.md`](AGENTS.md). Pipeline de qualidade: [`docs/pipeline.md`](docs/pipeline.md).

> **Status:** Stack completa implementada e implantada na AWS (`us-east-1`, Base Sepolia testnet) — `packages/shared`, `apps/seller`, `apps/buyer`, `apps/web` e `infra` (CDK + `cdk-nag`).

## Requisitos

- Node 24 (`nvm use`, versão em `.nvmrc`)
- [uv](https://docs.astral.sh/uv/) para o pre-commit e o Semgrep
- AWS CLI v2 configurada (ex.: `aws configure sso --profile <perfil>`) apenas para o deploy manual

## Começando (clone limpo)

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

## Deploy (manual, nunca na CI)

O deploy é executado exclusivamente no terminal do desenvolvedor (nenhum workflow contém `cdk deploy` ou credenciais AWS):

```bash
cd infra
npx cdk bootstrap --profile <perfil>    # uma vez por conta/região
npx cdk diff -c sellerPayTo=0x<ENDERECO_SELLER> --profile <perfil>
npx cdk deploy --all -c sellerPayTo=0x<ENDERECO_SELLER> --profile <perfil>
```

> Também é possível definir `SELLER_PAY_TO=0x<ENDERECO_SELLER>` via variável de ambiente (que sobrescreve o contexto do `infra/cdk.json`). Endereços de queima (`0x...dEaD` / `0x000...000`) falham a validação no synth/deploy.

### Rodando o frontend local conectado à AWS

Crie `apps/web/.env.local` (ignorado pelo Git) com os outputs da stack `AgenticShop`:

```env
VITE_API_BASE_URL=https://<api-id>.execute-api.us-east-1.amazonaws.com
VITE_COGNITO_DOMAIN=https://<dominio>.auth.us-east-1.amazoncognito.com
VITE_COGNITO_CLIENT_ID=<app-client-id>
VITE_COGNITO_REDIRECT_URI=http://localhost:5173
VITE_MAX_BUDGET_USDC=0.10
```

Inicie apenas o SPA local (sem precisar rodar seller ou buyer localmente):

```bash
npm run dev -w apps/web
```

## Estrutura

```
apps/seller      API Hono (GET /ofertas, GET/POST /catalogo/lojas e 3 rotas pagas x402 v2)
apps/buyer       API de tarefas (POST /tasks, GET /tasks/:id, GET /wallet/balance), worker Bedrock, guarda e signer KMS
apps/web         SPA TypeScript/Vite com login Cognito PKCE, lojas promocionais e painel auditável
packages/shared  Schemas Zod, dinheiro em bigint/centavos inteiros, fixtures determinísticas e guarda pura
infra            AWS CDK v2 + cdk-nag (AwsSolutionsChecks)
docs             Pipeline e documentação técnica
```

## Entrega técnica

### Arquitetura na AWS

- **API Gateway HTTP API v2:** CORS estrito para `webOrigin` (nunca `*`) e access logs estruturados no CloudWatch sem cabeçalhos sensíveis.
- **Lambdas Node.js 24 (`NodejsFunction` + esbuild):**
  - `SellerFunction`: serve `GET /health`, `GET /ofertas`, `GET /catalogo/lojas` e as 3 rotas pagas x402 (públicas, sem Cognito) + `POST /catalogo/lojas` (protegida por JWT Cognito). Sua role IAM tem permissão DynamoDB restrita exclusivamente a `dynamodb:GetItem` e `dynamodb:PutItem` sobre a chave `CATALOG#PROMO_STORES` via condição `dynamodb:LeadingKeys`.
  - `BuyerApiFunction`: recebe `POST /tasks` (`202` assíncrono), `GET /tasks/:id` e `GET /wallet/balance`. Tem apenas `kms:GetPublicKey` (nunca `kms:Sign`) e `lambda:InvokeFunction` sobre o worker.
  - `BuyerWorkerFunction`: executa o loop de tool-calling direto na Amazon Bedrock Converse API (`us.anthropic.claude-haiku-4-5-20251001-v1:0`, IAM restrito ao profile/modelos US do Haiku) e é a **única role** com permissão `kms:Sign`.
- **DynamoDB (`PAY_PER_REQUEST`, criptografia AWS Managed, PITR habilitado):**
  - `TasksTable`: estado das tarefas (`running`, `completed`, `failed`), `ownerSub` do usuário autenticado, contadores de orçamento/reservas atômicas e item isolado `CATALOG#PROMO_STORES`.
  - `PaymentDecisionsTable`: trilha auditável de decisões (`approved`, `blocked`, `confirmed`, `released`) com saldo antes/depois, código de erro e `txHash`, sem tokens ou assinaturas.

### Custódia KMS (`secp256k1`) e carteira do comprador

- A chave privada do buyer nunca existe fora do AWS KMS (`ECC_SECG_P256K1`, `SIGN_VERIFY`, alias `alias/agentic-shop-buyer`).
- O assinador EVM (`apps/buyer/src/kms-signer.ts`) converte a assinatura DER retornada pelo KMS para `(r, s)` com normalização low-`s` e calcula o recovery id (`v`) comparando com o endereço público derivado da chave SPKI.
- `GET /wallet/balance` (autenticado por Cognito) deriva o endereço público via `kms:GetPublicKey` e consulta `balanceOf(address)` no contrato oficial USDC da Base Sepolia (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`) para exibição no cabeçalho do SPA com link direto ao BaseScan Sepolia.

### Integração x402 v2 (Base Sepolia `eip155:84532`)

| Rota | Preço (USDC) | Autenticação | Papel |
|---|---:|---|---|
| `GET /ofertas` | Gratuita | Pública | Catálogo base + metadados/preços das rotas pagas |
| `GET /agregador/cupons` | `0.01` | x402 v2 | Cupons públicos indexados |
| `POST /loja/cupons/aplicaveis` | `0.03` | x402 v2 | Melhor cupom elegível e subtotal após desconto |
| `POST /entregas/cotacoes` | `0.02` | x402 v2 | Frete e prazo de entrega ou retirada |

### Guarda de orçamento atômica, reconciliação e decisão determinística

- **Teto fora do chat:** configurado exclusivamente pelo campo `budgetUsdc` em `POST /tasks` (padrão `0.05`, `0` desativa compras) e limitado pelo teto global do servidor (`maxBudgetUsdc`, padrão `0.10`). O prompt do modelo nunca recebe o teto nem o saldo restante; a ferramenta de pagamento devolve ao modelo apenas aprovado/bloqueado com código (`BUDGET_EXCEEDED`, `NETWORK_MISMATCH`, `ASSET_MISMATCH`, `PAYEE_MISMATCH`, `AMOUNT_MISMATCH`).
- **Reserva condicional atômica e reconciliação segura:** antes de assinar no KMS, o buyer valida rede, ativo, `payTo`, valor e saldo disponível e executa `UpdateCommand` condicional no DynamoDB. A reserva só é liberada quando a não liquidação é confirmada (falha antes do envio HTTP ou rejeição explícita `4xx` sem liquidação); em respostas `200` com erro de parse/persistência ou erros ambíguos pós-envio (`5xx`/timeout), o valor permanece reservado/pendente para reconciliação, nunca retornando ao saldo disponível.
- **Cálculo determinístico de totais e preço máximo:** os totais em centavos inteiros, o vencedor (`winningStoreId`/`winningTotalCents`) e restrições de preço máximo informadas no pedido (ex.: "abaixo de R$ 175,00") são validados em código fora do LLM com base nas respostas das ferramentas, bloqueando desvios ou respostas textuais sem consulta ao catálogo. O CEP de entrega é sempre fixado em `DEFAULT_DEMO_CEP` no backend.

### Acesso e isolamento (Cognito PKCE + SPA TypeScript/Vite)

- User Pool com `selfSignUpEnabled: false` (usuários criados somente por convite via admin) e App Client SPA sem client secret (`Authorization Code + PKCE S256`, sessão mantida em `sessionStorage`, nunca `localStorage`).
- Todas as rotas do buyer validam o **access token** Cognito tanto no `HttpJwtAuthorizer` do API Gateway quanto dentro da Lambda via `aws-jwt-verify` (`iss`, `client_id`, `token_use=access`, expiração). Requisições sem token válido recebem `401` sem criar tarefa ou gastar orçamento.
- Cada tarefa grava o `sub` do usuário autenticado (`ownerSub`) no DynamoDB; `GET /tasks/:id` exige correspondência de proprietário e retorna `403` para acessos cruzados entre usuários.
- A interface web (`apps/web`) exige login obrigatório antes de exibir a barra lateral, controles de lojas promocionais (`POST /catalogo/lojas`), presets de pedido, saldo da carteira KMS e painel auditável com links clicáveis de `txHash` no BaseScan Sepolia.

### Cenários reproduzíveis

- **Cenário A (compra útil + inversão de vencedor):** no *Fone Bluetooth ANC Studio*, com entrega a **Loja A** vence (`R$ 200,00` frete grátis vs. `R$ 208,00` da Loja B com cupom `FONE30` + frete `R$ 28,00`); mudando para retirada na loja, a **Loja B** vence (`R$ 180,00` vs. `R$ 200,00`).
- **Cenário B (teto reduzido `0.03` USDC):** após consumir a primeira consulta dentro do teto, chamadas adicionais que excedam o saldo disponível são bloqueadas com `BUDGET_EXCEEDED` antes da assinatura KMS, mesmo se o texto do chat pedir para aumentar o limite.
- **Cenário C (dados gratuitos suficientes):** no *Cabo USB-C Trançado 2m*, `GET /ofertas` já traz preços fechados com frete grátis e sem cupons; o agente responde com gasto `0` USDC.
- **Preço alvo e lojas promocionais:** ativando `Loja C — Oferta Relâmpago` ou `Loja D — Frete Grátis` na barra lateral, novos cupons/fretes alteram o vencedor em *Fone*, *Teclado Mecânico Compacto* e *Mouse Gamer Sem Fio*, enquanto condições de preço máximo são aplicadas deterministicamente fora do LLM.
