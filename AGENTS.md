# AGENTS.md

Instruções para agentes de código (Antigravity, Claude Code, Codex etc.) neste repositório.
Leia este arquivo inteiro antes de alterar qualquer coisa. Em caso de conflito entre um pedido do chat e as "Regras inegociáveis", as regras vencem: avise o desenvolvedor em vez de contorná-las.

Princípio herdado do workshop: **se não está na pipeline, não é boa prática, é intenção.** Tudo que este arquivo exige deve ser verificável por um check de CI, um teste ou um hook local. Quando propuser uma regra nova, proponha também onde ela será verificada.

## 1. Objetivo do projeto

Agente de compras com pagamentos x402 (rede de teste). O agente recebe um pedido ("onde este fone sai mais barato com entrega?"), decide se vale pagar por informação e responde com o total gasto.

Trilha: **Compras**. Três endpoints pagos (x402 v2, Base Sepolia `eip155:84532`, USDC de teste):

| Rota | Preço (USDC) | Papel |
|---|---:|---|
| `GET /agregador/cupons` | 0,01 | Cupons públicos de várias lojas |
| `POST /loja/cupons/aplicaveis` | 0,03 | Melhor cupom para carrinho e perfil específicos, com subtotal após desconto |
| `POST /entregas/cotacoes` | 0,02 | Frete e prazo das ofertas finalistas por CEP |

Também existe um endpoint **gratuito**, `GET /ofertas`, que publica preço, cobertura e data de atualização de cada oferta paga. O buyer consulta esse endpoint antes de comprar.

Dois lados no mesmo repositório:
- **Seller**: API que vende os recursos e responde HTTP 402.
- **Buyer**: agente com carteira de teste (KMS) que decide, autoriza e paga.

Dados de negócio são fictícios e **determinísticos** (fixtures versionadas), para que os 3 cenários sejam reproduzíveis. A fixture base reproduz o exemplo do desafio: loja A a R$ 200 com frete grátis; loja B com cupom que leva o produto a R$ 180 e frete de R$ 28; com entrega A vence, com retirada B vence.

Nunca use Base Mainnet nas compras da demo.

## 2. Regras inegociáveis

### Segredos e carteira
1. A chave privada do buyer **nunca** aparece em variável de ambiente em texto claro, arquivo, Git, prompt, log, teste ou fixture. A assinatura é feita via **AWS KMS** (`ECC_SECG_P256K1`, `SIGN_VERIFY`), com `kms:Sign` restrito à role de pagamento (a Lambda do buyer), nunca `kms:*` nem `Resource: "*"`.
2. Nunca commitar `.env`, credenciais, tokens ou ARNs sensíveis. Só `.env.example` com valores fictícios.
3. Logs não podem conter tokens JWT, cabeçalhos `Authorization`, payloads de assinatura completos nem chaves.
4. Credenciais do facilitador (se houver) ficam no Secrets Manager, lidas em runtime. Nunca em variável de ambiente em texto claro nem em arquivo.

### Orçamento (teto de gasto)
5. O teto por tarefa é definido **somente no backend**: campo `budgetUsdc` do `POST /tasks` (enviado pelas *Opções avançadas*, separado do texto do chat) ou flag `--budget` da CLI. Padrão `0.05`. `0` desativa compras. Existe também um **teto máximo global** no config do servidor, que nenhum pedido pode exceder.
6. Mensagens do chat e argumentos do modelo/LLM **não podem** ler, alterar ou contornar o teto. O prompt do modelo não contém o teto. A ferramenta de pagamento não recebe o teto como parâmetro e devolve ao modelo apenas aprovado/bloqueado com o código do motivo. O texto do chat nunca é interpretado para extrair valores de orçamento.
7. Saldo disponível = teto − gastos confirmados − reservas pendentes. A reserva é criada **antes** da assinatura (write condicional no DynamoDB, atômico) e liberada se o pagamento falhar.
8. Antes de assinar, validar contra o requisito de pagamento do 402: rede (`eip155:84532`), ativo (USDC de teste esperado), destinatário (`payTo` esperado para aquela rota) e valor ≤ saldo disponível. Qualquer divergência bloqueia **antes** da assinatura e é registrada.
9. A decisão de compra é determinística no código (guarda de orçamento), não confiada ao modelo. O modelo escolhe *o que consultar*; o código decide *se pode pagar*.

### Acesso
10. Amazon Cognito com **cadastro público desabilitado** (`selfSignUpEnabled: false`, usuários criados por convite via admin). Frontend exige login (Hosted UI, authorization code + PKCE, sem client secret).
11. Toda rota do backend que inicie tarefa, configure teto ou acione o buyer valida o **access token** do Cognito: assinatura, `iss`, `client_id`, `token_use=access`, expiração (use `aws-jwt-verify`). Sem token válido: `401`, sem criar tarefa nem iniciar compra. Validar no código da Lambda, mesmo que o API Gateway também tenha authorizer.
12. As rotas pagas do seller (e `GET /ofertas`) **não** usam Cognito: clientes x402 consultam e pagam sem login.

### Deploy e supply chain
13. Deploy na AWS é **manual** (CDK, a partir do terminal do desenvolvedor). **Proibido** deploy via CI/CD, mesmo com botão ou aprovação manual. Workflows fazem apenas lint, tipos, testes, build, synth e varreduras.
14. Nenhum workflow contém `cdk deploy`, `cdk bootstrap`, `terraform apply` ou credenciais AWS (nem OIDC para assumir role de deploy).
15. Dependências: versões exatas, lockfile commitado, `npm ci --ignore-scripts`, `min-release-age=3` (ver `.npmrc`). Dependência nova exige justificativa no PR.
16. Actions do GitHub fixadas por SHA (com a tag em comentário) e `permissions:` mínimas em todo workflow.

## 3. Decisões de arquitetura (fechadas)

| Tema | Decisão | Motivo |
|---|---|---|
| Linguagem | TypeScript, Node 24 (`.nvmrc` do workshop), npm workspaces | Mesmo toolchain do workshop; um lockfile só |
| Backend | **Lambda + API Gateway HTTP API** | Barato, escala a zero, `kms:Sign` direto na role da Lambda |
| Framework HTTP | Hono (`hono/aws-lambda`), o mesmo código roda local | |
| Tarefas longas | **Assíncronas**: `POST /tasks` valida token, grava tarefa `running` no DynamoDB, invoca a Lambda do agente de forma assíncrona e responde `202` + `taskId`; frontend consulta `GET /tasks/:id` | API Gateway corta em ~30 s; o agente faz várias chamadas ao Bedrock e pagamentos |
| Modelo do buyer | **Amazon Bedrock** (Converse API via AWS SDK v3), `modelId` em contexto do CDK (`cdk.json`), IAM só para esse modelo/perfil | Padrão do workshop (`infra/lib/a2a-agents-stack.ts`) |
| Loop do agente | Tool-calling direto na Converse API, sem framework, salvo ADR em contrário | Menos dependências, guarda de orçamento fica explícita |
| Facilitador x402 | **CDP** (exemplo de viabilidade do enunciado). URL e credenciais vêm de config/Secrets Manager. **Confirmar na doc** se a Base Sepolia exige chave CDP ou se basta o facilitador de testnet do quickstart | |
| Estado | DynamoDB: tarefas, reservas, gastos, registros de decisão | Write condicional dá atomicidade |
| Frontend | SPA (Vite) **rodando local por enquanto**; hospedagem na AWS depois (Amplify Hosting ou S3, CloudFront está com problema) | |

Consequências do frontend local:
- Registrar `http://localhost:<porta>` como callback e logout URL do app client, e liberar **somente** esse origin no CORS. Nada de `*`.
- Backend, Cognito e KMS ficam na AWS. O README precisa mostrar o app funcionando com os serviços locais desligados (só o frontend local chamando a AWS cumpre, mas hospede o frontend antes da entrega se possível).

## 4. Stack

- Seller: Hono + `@x402/*` v2 (`@x402/hono`, `@x402/core`, `@x402/evm`; **confirme nomes e versões em docs.x402.org antes de instalar**)
- Buyer: `@x402/fetch` com signer customizado (viem `toAccount`) cuja `signTypedData` assina via KMS
- Auth: `aws-jwt-verify`
- Validação: `zod`
- Infra: AWS CDK v2 (TypeScript) + **cdk-nag** `AwsSolutionsChecks`, `NodejsFunction` (esbuild)
- Qualidade: Prettier, ESLint `strictTypeChecked`, `tsc --noEmit`, Vitest com cobertura ≥ 80%

> Não invente APIs. Se não tiver certeza de um pacote, função ou parâmetro, leia a documentação oficial ou o código em `node_modules`.

**Armadilha da assinatura KMS:** o KMS devolve a assinatura em DER. É preciso converter para `(r, s)`, normalizar `s` para a metade baixa da curva e descobrir o recovery id (`v`) testando qual dá o endereço do buyer. Cubra com teste usando vetor conhecido, antes de ligar ao x402.

## 5. Estrutura do repositório

```
.
├── AGENTS.md
├── README.md                    # entrega técnica (seção 12)
├── package.json                 # workspaces: apps/*, packages/*, infra
├── package-lock.json
├── .npmrc                       # save-exact, ignore-scripts, min-release-age=3
├── .nvmrc                       # 24
├── .editorconfig
├── .gitignore
├── .env.example                 # valores fictícios
├── .pre-commit-config.yaml      # camada local (workshop)
├── .github/
│   ├── workflows/pr.yml         # quality, infra, semgrep, secrets, workflows, dependency-review
│   ├── workflows/pr-hygiene.yml # título do PR e tamanho
│   ├── workflows/codeql.yml
│   ├── dependabot.yml
│   ├── rulesets/main.json
│   ├── CODEOWNERS
│   └── pull_request_template.md
├── .semgrep/                    # regras do projeto (+ fixtures de teste)
├── apps/
│   ├── seller/                  # rotas pagas + GET /ofertas
│   ├── buyer/                   # API de tarefas, worker do agente, guarda, signer KMS
│   └── web/                     # SPA com login
├── packages/shared/             # tipos, schemas zod, dinheiro (bigint), fixtures
├── infra/                       # CDK: Cognito, KMS, DynamoDB, Lambdas, API
├── docs/
│   ├── pipeline.md              # mapa camada → arquivo (workshop)
│   ├── economics.md
│   ├── scenarios.md
│   └── decisions/               # ADRs curtos
└── scripts/
    ├── apply-ruleset.sh         # do workshop
    └── buyer-cli.ts             # --task, --budget
```

## 6. Pipeline do workshop: o que é obrigatório

O desafio pede para seguir os workflows do workshop. A base é o repositório `Workshops-Agentic-Payments-2026-02`. Copie e adapte, não reescreva do zero.

**Copiar:** `.github/` inteiro, `.semgrep/`, `.pre-commit-config.yaml`, `.nvmrc`, `.editorconfig`, `.gitignore`, `.semgrepignore`, `scripts/apply-ruleset.sh`, `docs/pipeline.md` e a configuração de lint/format/tsconfig/vitest de `infra/` como base dos pacotes.

**Adaptar (o que muda do original):**
- O original tem um `package.json` só em `infra/`. Aqui há npm workspaces na raiz: ajuste `working-directory`, `cache-dependency-path` e o diretório do Dependabot (`/`).
- `CODEOWNERS`: trocar `@gabrielmissio` pelo **seu** usuário do GitHub. Sem isso nenhum PR seu consegue merge.
- `pr-hygiene.yml`: escopos de título → `seller`, `buyer`, `web`, `shared`, `infra`, `ci`, `deps`, `docs`.
- `pull_request_template.md`: trocar os itens de risco por: mexe em IAM/KMS; mexe na guarda de orçamento; mexe em autenticação; muda contrato x402 (preço, `payTo`, rede); adiciona dependência; adiciona supressão de cdk-nag/Semgrep.
- `.semgrep/`: manter `cdk-iam-wildcard-*` e **adicionar** regra do projeto que bloqueia `privateKeyToAccount(`, `new Wallet(` e leitura de `process.env` com `PRIVATE_KEY`/`SECRET` em `apps/`.
- Ruleset `main.json`: aplicar com `scripts/apply-ruleset.sh` só depois que o primeiro PR rodar os checks. Os nomes dos checks (`quality`, `infra`, `semgrep`, `secrets`, `workflows`, `dependency-review`, `pr-title`) são contexto obrigatório: **renomear um job quebra o merge**, mude job e ruleset juntos.
- **Deploy não entra na pipeline.** O slide "5 · Deploy" do workshop é "próximo passo" lá e é **proibido** aqui.

**Ativar no GitHub (uma vez):** Dependabot alerts/security updates, Secret scanning, Push protection, merge somente *squash*. O título do PR vira a mensagem do commit.

**Exceções vivem no código, com motivo:**
- cdk-nag: `Validations.of(construct).acknowledge({ id: 'AwsSolutions-XXX[...]', reason })`, com o ID granular.
- Semgrep: `// nosemgrep: <rule-id>` com comentário explicando.
- zizmor: `# zizmor: ignore[<audit>]` com justificativa.

**cdk-nag vai reclamar** de Lambda, API Gateway, Cognito, DynamoDB e KMS (IAM4/IAM5, versão de runtime, log de acesso, validação de request, MFA/advanced security do Cognito, PITR do DynamoDB, rotação de chave). Corrija o que for corrigível e só faça `acknowledge` com motivo real (ex.: chave assimétrica não tem rotação automática). Nunca suprima em massa.

## 7. Comandos

Use estes comandos em vez de inventar outros.

```bash
nvm use                                # Node 24
npm ci --ignore-scripts
uvx pre-commit install --install-hooks -t pre-commit -t commit-msg

npm run format:check
npm run lint
npm run typecheck
npm test                               # vitest com cobertura >= 80%
npm run synth                          # cdk synth + cdk-nag
npm run check                          # tudo acima: é o que a CI roda

npm run dev -w apps/seller             # seller local
npm run dev -w apps/web                # frontend local
npm run buyer:cli -- --task "..." --budget 0.05

uvx semgrep scan --metrics=off --config p/default --config .semgrep/

# Deploy (MANUAL, no terminal do desenvolvedor, nunca na CI)
cd infra && npx cdk diff
cd infra && npx cdk deploy --all
```

Antes de dizer que terminou: `npm run check` deve passar.

## 8. Fluxo de pagamento (como o buyer deve se comportar)

1. Ler `GET /ofertas` (preço, cobertura, atualização).
2. Verificar se os dados gratuitos já bastam para responder. Se sim, responder e gastar **zero**.
3. Se não, escolher a próxima compra de maior valor esperado por custo.
4. Chamar a rota; receber 402 com requisitos de pagamento.
5. **Guarda de orçamento**: validar rede, ativo, destinatário, valor e saldo disponível; criar reserva condicional.
6. Assinar via KMS, reenviar com o cabeçalho de pagamento, receber o recurso.
7. Confirmar liquidação, converter reserva em gasto confirmado (ou liberar a reserva em falha).
8. Responder ao usuário com: decisão, quais dados pagos mudaram a resposta, **total gasto**.

Exemplo-chave: com teto `0.03`, após gastar `0.03` a consulta extra de `0.02` é bloqueada antes da assinatura, mesmo que o chat diga "pode gastar mais".

## 9. Convenções de código

- Valores monetários: USDC em **unidades mínimas** (6 casas) como `bigint`; reais (produtos, frete) em **centavos inteiros**. Nunca `float`.
- Toda entrada externa (HTTP, DynamoDB, saída do modelo, requisito 402) validada com `zod`.
- A guarda de orçamento é função pura, sem rede nem relógio internos, em `packages/shared` ou `apps/buyer`.
- Erros de pagamento têm códigos explícitos: `BUDGET_EXCEEDED`, `NETWORK_MISMATCH`, `ASSET_MISMATCH`, `PAYEE_MISMATCH`, `AMOUNT_MISMATCH`.
- Cada decisão de pagamento gera um registro estruturado (tarefa, rota, valor, decisão, motivo, saldo antes/depois, tx hash se houver), sem dados sensíveis.
- IAM de menor privilégio: sem `actions: ['*']` nem `resources: ['*']` sem `acknowledge`.
- Prettier: aspas simples, `printWidth` 100, vírgula final. ESLint `strictTypeChecked`. Imports de tipo com `import type`.
- Comentários explicam o porquê, não o quê.

## 10. Testes obrigatórios

- **Guarda de orçamento:** rede errada, ativo errado, destinatário errado, valor acima do saldo, reservas concorrentes, teto `0`, teto acima do máximo global.
- **Cenários:** (a) compra útil, com mudança de condição (entrega → retirada) invertendo o vencedor; (b) teto 0,05 vs 0,03 com bloqueio da consulta de 0,02; (c) dados gratuitos suficientes com gasto zero.
- **Autenticação:** sem token → `401` e nenhuma tarefa criada; token inválido, expirado, de outro `client_id` ou do tipo `id` → `401`; token válido de convidado → tarefa criada. Rotas pagas e `/ofertas` funcionam sem token.
- **Seller:** cada rota devolve 402 com preço, rede e `payTo` corretos e entrega o recurso após pagamento válido (facilitador mockado).
- **Signer KMS:** vetor conhecido de assinatura DER → `(r, s, v)` e endereço recuperado correto.
- **Teto fora do chat:** nenhum conteúdo de chat, resposta do modelo ou resultado de ferramenta altera o teto.
- **Infra:** `nag.test.ts` no estilo do workshop, incluindo um teste que prova que o portão está armado (um curinga sem `acknowledge` quebra o synth). Teste que verifica que o `kms:Sign` só é concedido à role do buyer.

## 11. Workflow de trabalho com o agente

- Uma tarefa por branch, PR pequeno (label `size/s` ou `size/m` de preferência), título em Conventional Commits (`feat(seller): ...`). Squash merge.
- Antes de codar algo não trivial: escreva um plano curto e espere confirmação do desenvolvedor.
- Depois de codar: rode `npm run check`, resuma o que mudou e o que **não** foi verificado.
- Não apague nem enfraqueça testes para passar. Se um teste está errado, explique por quê.
- Não edite `.github/`, `.semgrep/`, `.pre-commit-config.yaml` nem `infra/` sem avisar: são superfície de ataque e exigem revisão do dono.
- Se faltar informação (endereço `payTo`, ID do pool, `modelId`, URL do facilitador), pergunte; não invente valores.

**Roteiro sugerido de PRs:**
1. `ci`: pipeline do workshop adaptada, workspaces vazios, ruleset aplicado
2. `shared`: tipos, dinheiro em `bigint`, fixtures determinísticas, guarda de orçamento com testes
3. `seller`: `GET /ofertas` e as 3 rotas com 402 (facilitador mockado nos testes)
4. `infra`: Cognito (convite), KMS, DynamoDB, API, Lambdas, cdk-nag verde
5. `buyer`: signer KMS, cliente x402, loop do agente no Bedrock
6. `buyer`: `POST /tasks` assíncrono com validação de token, `GET /tasks/:id`, CLI
7. `web`: login, chat, *Opções avançadas* (teto), resultado e total gasto
8. `docs`: viabilidade, cenários, README com evidências

## 12. Entregáveis que o código deve facilitar (README)

- Setup a partir de clone limpo, PR com workflow e passos do deploy manual
- Como acionar a aplicação com serviços locais desligados
- Ofertas 402 das 3 rotas e uma compra confirmada na Base Sepolia (tx hash e dado entregue)
- Teste de acesso: chamada sem token → `401` (sem tarefa/compra) e com token de convidado → tarefa em execução
- Custódia KMS, política de `kms:Sign`, registros de compra autorizada e de compra bloqueada, e onde o teto foi configurado
- `docs/economics.md`: 1 endpoint na Base Mainnet, 2 volumes mensais, receita, custos (seller: liquidação, AWS, dados; buyer: consultas, inferência, custódia), resultado e preço de equilíbrio, com fontes, região e hipóteses
- `docs/scenarios.md`: pedido, teto e resultado de cada cenário, reproduzíveis na AWS

## 13. O que o agente NÃO deve fazer

- Colocar ou ler chave privada fora do KMS
- Aumentar o teto, ou criar caminho para o modelo/chat alterá-lo
- Adicionar deploy, bootstrap ou credenciais AWS a qualquer workflow
- Habilitar self sign-up no Cognito
- Proteger as rotas pagas do seller com Cognito
- Usar Base Mainnet ou fundos reais
- Commitar `.env`, logs com tokens ou saídas com segredos
- Suprimir cdk-nag, Semgrep ou zizmor sem motivo escrito no código
- Usar `CORS: *`, `Resource: "*"` ou `kms:*` por conveniência
- Instalar dependência com scripts de instalação habilitados ou fora do lockfile
