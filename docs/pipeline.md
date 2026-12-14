# A pipeline é a arquitetura

Adaptado de `Workshops-Agentic-Payments-2026-02`: "se não está na pipeline, não é boa prática, é intenção".

| Camada | O que garante | Onde está |
| --- | --- | --- |
| 1 · Local | formatação, lint, tipos, segredos e mensagem de commit antes do push | `.pre-commit-config.yaml` |
| 2 · Portão do PR | format, lint, tipos, testes com cobertura >= 80% | `pr.yml`, job `quality` |
| 2 · Infra | `cdk synth` com cdk-nag `AwsSolutionsChecks` | `pr.yml`, job `infra`, `infra/test/nag.test.ts` |
| 2 · Título e tamanho do PR | Conventional Commits; label `size/*` (só aviso) | `pr-hygiene.yml` |
| 2 · Regras de merge | checks obrigatórios, 1 aprovação, CODEOWNERS, squash | `.github/rulesets/main.json`, `CODEOWNERS` |
| 3A · Dependências | PRs agrupados, cooldown, versões exatas, sem scripts de instalação | `dependabot.yml`, `.npmrc`, job `dependency-review` |
| 3C · SAST e segredos | Semgrep (`p/default` + `.semgrep/`), CodeQL, gitleaks | jobs `semgrep` e `secrets`, `codeql.yml` |
| CI como superfície de ataque | actions por SHA, permissões mínimas, sem injeção | job `workflows` (zizmor) |

## Checks obrigatórios (nomes do ruleset)

`quality`, `infra`, `semgrep`, `secrets`, `workflows`, `dependency-review`, `pr-title`.
Renomear um job quebra o merge: mude o job e o ruleset juntos.

## Diferenças em relação ao workshop

- npm workspaces na raiz (o workshop tem só `infra/`).
- **Sem etapa de deploy.** O desafio proíbe deploy por CI/CD, mesmo manual por botão.
- Regras Semgrep do projeto: `no-local-private-key` e `no-secret-in-env` (a chave do buyer só existe no KMS).

## Exceções: sempre no código, sempre com motivo

- cdk-nag: `Validations.of(construct).acknowledge({ id: 'AwsSolutions-XXX[...]', reason })`, com o ID granular.
- Semgrep: `// nosemgrep: <rule-id>` com comentário explicando.
- zizmor: `# zizmor: ignore[<audit>]` com justificativa.
