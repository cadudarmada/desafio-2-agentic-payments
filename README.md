# Agentic Shop

Agente de compras com pagamentos x402 (Base Sepolia, USDC de teste). Trilha **Compras**: três rotas pagas no
*seller* e um *buyer* com carteira no AWS KMS, teto de gasto por tarefa e acesso por convite (Cognito).

Instruções para agentes de código: [`AGENTS.md`](AGENTS.md). Pipeline de qualidade: [`docs/pipeline.md`](docs/pipeline.md).

> Status: PR 1 (pipeline e esqueleto). Seller, buyer, web e infra de verdade vêm nos próximos PRs (roteiro na seção 11 do `AGENTS.md`).

## Requisitos

- Node 24 (`nvm use`, versão em `.nvmrc`)
- [uv](https://docs.astral.sh/uv/) para o pre-commit e o Semgrep
- AWS CLI configurada (só para o deploy manual) e `gh` para aplicar o ruleset

## Começando

```bash
nvm use
npm ci --ignore-scripts
uvx pre-commit install --install-hooks -t pre-commit -t commit-msg
npm run check        # format, lint, tipos, testes (cobertura >= 80%) e synth com cdk-nag
```

Semgrep local (rode da raiz do repositório, como a CI):

```bash
uvx semgrep scan --metrics=off --config p/default --config .semgrep/
```

## Configurando o GitHub (uma vez)

1. Troque `@SEU_USUARIO` em `.github/CODEOWNERS` pelo seu usuário.
2. Abra o primeiro PR para os checks rodarem, depois aplique o ruleset: `./scripts/apply-ruleset.sh`.
3. Settings → Code security: ligue Dependabot alerts e security updates, Secret scanning e Push protection.
4. Settings → General → Pull Requests: permita só *squash merge*.

## Deploy (manual, nunca na CI)

```bash
cd infra
npx cdk bootstrap     # uma vez por conta/região
npx cdk diff
npx cdk deploy --all
```

## Estrutura

```
apps/seller      rotas pagas + GET /ofertas
apps/buyer       API de tarefas, worker do agente, guarda de orçamento, signer KMS
apps/web         SPA com login (local por enquanto)
packages/shared  tipos, dinheiro em bigint, fixtures
infra            CDK + cdk-nag
docs             pipeline, viabilidade econômica, cenários, ADRs
```

## Entrega técnica

Seções a preencher conforme os PRs entram: ambiente e AWS, integração x402, teste de acesso (401 e token de
convidado), carteira e orçamento, viabilidade econômica e os três cenários.
