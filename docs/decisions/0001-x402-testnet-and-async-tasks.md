# ADR 0001 — Facilitador de Testnet x402 e Orquestração Assíncrona de Tarefas

- **Status:** Aceito
- **Data:** 2026-12-15

## Contexto

Duas decisões técnicas precisavam ser fechadas durante a implementação na AWS (`us-east-1`) e Base Sepolia (`eip155:84532`):

1. **Facilitador x402 na Base Sepolia:** o `AGENTS.md` (§3) determina verificar na documentação se a Base Sepolia requer credenciais CDP no AWS Secrets Manager ou se o facilitador público de testnet atende ao fluxo x402 v2.
2. **Tempo de execução do agente comprador:** uma tarefa envolve chamadas sequenciais ao Amazon Bedrock (Converse API), assinaturas no AWS KMS e liquidações on-chain na Base Sepolia via x402, podendo se aproximar ou ultrapassar o limite síncrono do API Gateway HTTP API (~30s).

## Decisão

1. **Facilitador público de testnet (`https://x402.org/facilitator`) sem segredos em runtime:**
   - Na Base Sepolia (`eip155:84532`), o facilitador público x402 v2 (`https://x402.org/facilitator`) realiza `verify` e `settle` sem exigir API key CDP.
   - A URL é configurável via contexto CDK (`facilitatorUrl`) / variável `X402_FACILITATOR_URL` e não armazena nenhuma credencial.
   - Em uma futura migração para Base Mainnet com facilitador CDP autenticado, as credenciais deverão ser lidas em runtime do AWS Secrets Manager (regra 4 do `AGENTS.md`), nunca de variáveis de ambiente em texto claro.
2. **Arquitetura assíncrona `POST /tasks` (`202`) + `BuyerWorkerFunction` com execução única:**
   - `BuyerApiFunction` valida o access token Cognito (`aws-jwt-verify`), valida `budgetUsdc` contra `maxBudgetUsdc`, grava a tarefa (`status: running`, `ownerSub`) no DynamoDB, invoca `BuyerWorkerFunction` com `InvocationType: 'Event'` e retorna `202 Accepted` com `taskId`.
   - O cliente acompanha o progresso via `GET /tasks/:id` (com validação de proprietário por `sub`).
   - `BuyerWorkerFunction` é configurada com `retryAttempts: 0` (`MaximumRetryAttempts: 0`) e executa `claimTaskExecution` condicional no DynamoDB (`#status = :running AND attribute_not_exists(executionStartedAt)`) para impedir que retries automáticos da Lambda dupliquem pagamentos x402 após um eventual timeout.

## Consequências

- **Positivas:** zero segredos estáticos no repositório ou na stack de testnet; nenhum corte de timeout no API Gateway; proteção contra pagamentos duplicados por retry assíncrono.
- **Trade-offs:** o cliente precisa fazer polling em `GET /tasks/:id` (mitigado no SPA com `AbortController` cancelando polling ao limpar ou sair); dependência da disponibilidade do facilitador público `x402.org` durante a demo.
