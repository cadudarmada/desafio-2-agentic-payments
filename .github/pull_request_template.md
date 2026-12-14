## O que muda e por quê

<!-- Intenção da mudança. O "como" está no diff; o review foca em design, risco e intenção. -->

## Risco

- [ ] Mexe em IAM / KMS / permissões
- [ ] Mexe na guarda de orçamento ou no teto de gasto
- [ ] Mexe em autenticação (Cognito, validação de token)
- [ ] Muda contrato x402 (preço, `payTo`, rede, ativo)
- [ ] Adiciona dependência nova (justifique abaixo)
- [ ] Adiciona ou altera supressão de cdk-nag / Semgrep / zizmor (motivo no código)

## Como foi validado

<!-- Testes novos, `npm run check`, `cdk diff`, evidência de execução, etc. -->
