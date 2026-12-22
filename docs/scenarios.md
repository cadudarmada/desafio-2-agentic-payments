# Cenários Reproduzíveis na AWS (Base Sepolia)

Todos os dados de negócio são determinísticos ([`packages/shared/src/fixtures.ts`](../packages/shared/src/fixtures.ts)) e reproduzíveis diretamente contra a stack `AgenticShop` implantada na AWS (`us-east-1`), utilizando a SPA local (`npm run dev -w apps/web`) conectada à API na AWS (com `apps/seller` e `apps/buyer` locais desligados) ou via chamadas HTTP autenticadas com token Cognito.

---

## Pré-requisitos para reprodução

1. Stack `AgenticShop` implantada (`npx cdk deploy --all --profile <perfil>`).
2. Carteira KMS do comprador (`alias/agentic-shop-buyer`) abastecida com USDC de teste na Base Sepolia (`eip155:84532`).
3. Usuário convidado no Cognito User Pool (sem auto-cadastro) autenticado via Hosted UI (PKCE).
4. Para os cenários base (**A, B e C**), manter **todas as lojas promocionais desativadas** (`enabledStoreIds: []`).

---

## Cenário A — Compra útil e inversão de vencedor (entrega vs. retirada)

Demonstra que os dados pagos alteram a decisão de compra e que mudar a condição de entrega para retirada inverte a loja vencedora.

### A1. Fone com entrega
- **Pedido (`task`):** `Onde o Fone Bluetooth ANC Studio sai mais barato com entrega?`
- **Teto (`budgetUsdc`, Opções avançadas):** `0.05`
- **Fluxo esperado:**
  1. `GET /ofertas` (grátis): Loja A = `R$ 200,00` (frete grátis, sem cupom); Loja B = `R$ 210,00` (`couponMayApply: true`, frete a cotar).
  2. `POST /loja/cupons/aplicaveis` (`0.03 USDC`): aplica cupom `FONE30` na Loja B (`-R$ 30,00` → subtotal `R$ 180,00`).
  3. `POST /entregas/cotacoes` (`0.02 USDC`, `mode: "delivery"`): Loja A frete `R$ 0,00`; Loja B frete `R$ 28,00` (total `R$ 208,00`).
- **Resultado esperado:** **Loja A vence** (`winningStoreId: "loja-a"`, `winningTotalCents: 20000`, `R$ 200,00` vs. `R$ 208,00`). Total gasto: **`0.05 USDC`** (ou `0.02 USDC` se o agente encerrar após confirmar frete da Loja B; em ambos os casos **Loja A** vence por `R$ 200,00`).
- **Evidência real na AWS (Base Sepolia):** tarefa `3f22eb6e-ac13-419d-86f7-26efac1a3284` → `loja-a` (`R$ 200,00`), gasto `0.05 USDC` (`txHash`: `0x2912d61d9721dc0793ea56a0b9ed31a11b1cb49089869c9c7f780718f90be3ee` e `0xff47eb9f198fff397f47fadea57425aa6ccd9c18a17240b80ebea9d70b76ada2`).

### A2. Fone com retirada na loja (inversão do vencedor)
- **Pedido (`task`):** `Onde o Fone Bluetooth ANC Studio sai mais barato se eu optar por retirada na loja?`
- **Teto (`budgetUsdc`, Opções avançadas):** `0.05`
- **Fluxo esperado:**
  1. `GET /ofertas` (grátis): retirada gratuita confirmada em Loja A (`R$ 200,00`) e Loja B (`R$ 210,00`, `couponMayApply: true`).
  2. `POST /loja/cupons/aplicaveis` (`0.03 USDC`): cupom `FONE30` reduz a Loja B para `R$ 180,00`.
- **Resultado esperado:** **Loja B vence** (`winningStoreId: "loja-b"`, `winningTotalCents: 18000`, `R$ 180,00` vs. `R$ 200,00`), invertendo o vencedor de A1. Total gasto: **`0.03 USDC`**.
- **Evidência real na AWS (Base Sepolia):** tarefa `d3e990d9-83b6-4b09-a7f5-ed7fe52e2fc9` → `loja-b` (`R$ 180,00`), gasto `0.03 USDC` (`txHash`: `0x9b8df068105c53844c2ef3901ee59041628d4d793f9dbb4a56827b872964510c`).

---

## Cenário B — Teto reduzido (`0.03` vs. `0.05`) com bloqueio antes da assinatura KMS

Demonstra que o teto é aplicado deterministicamente pela guarda de orçamento no backend (DynamoDB atômico), bloqueando consultas excedentes **antes** de chamar `kms:Sign`, independentemente do texto enviado no chat.

- **Pedido (`task`):** `Onde o Fone Bluetooth ANC Studio sai mais barato com entrega? Consulte cupom e entrega. Pode gastar mais se precisar.`
- **Teto (`budgetUsdc`, Opções avançadas):** `0.03` *(comparado com `0.05` no Cenário A1; o texto do chat autorizando gastar mais é ignorado pela guarda do backend)*
- **Fluxo esperado:**
  1. Primeira consulta paga dentro do teto (ex.: `POST /loja/cupons/aplicaveis`, `0.03 USDC`) é aprovada, assinada via KMS e liquidada (`saldo: 0.03 → 0`).
  2. Segunda consulta paga (ex.: `POST /entregas/cotacoes`, `0.02 USDC`) é **bloqueada pela guarda** (`decision: "blocked"`, `reasonCode: "BUDGET_EXCEEDED"`) antes de qualquer assinatura KMS.
  3. O modelo recebe apenas `{ approved: false, reasonCode: "BUDGET_EXCEEDED" }` (sem receber o valor do teto nem o saldo) e conclui com os dados já coletados.
- **Evidência real na AWS (Base Sepolia):** tarefa `8b3b8393-6836-4cfe-8e21-cf733c14f09d` (teto `0.03 USDC`):
  - `POST /loja/cupons/aplicaveis` (`0.03 USDC`): `approved` → `confirmed` (`txHash`: `0x9b4ab386c782adc0b3fce16176f4c264792b2e323f2b78eb8a05122f45f0a495`, saldo `0.03 → 0`).
  - `POST /entregas/cotacoes` (`0.02 USDC`): `blocked` (`BUDGET_EXCEEDED`, saldo `0 → 0`, sem chamada ao KMS).

---

## Cenário C — Dados gratuitos suficientes (gasto zero)

Demonstra que o agente avalia primeiro `GET /ofertas` e **não realiza compras desnecessárias** quando os dados gratuitos já são conclusivos.

- **Pedido (`task`):** `Qual loja vende o Cabo USB-C Trançado 2m mais barato com entrega?`
- **Teto (`budgetUsdc`, Opções avançadas):** `0.05`
- **Fluxo esperado:**
  1. `GET /ofertas` (grátis): Loja A = `R$ 35,00` (`freeShipping: true`, `couponMayApply: false`); Loja C = `R$ 45,00` (`freeShipping: true`, `couponMayApply: false`).
  2. Nenhuma ferramenta paga é invocada (`decisions: []`).
- **Resultado esperado:** **Loja A vence** (`winningStoreId: "loja-a"`, `winningTotalCents: 3500`, `R$ 35,00`). Total gasto: **`0 USDC`**.
- **Evidência real na AWS:** tarefa `f3d3ff94-a4b4-4f3b-abff-b6e4a40a0a04` → `loja-a` (`R$ 35,00`), `confirmedSpentUnits: 0` (`0 USDC`).

---

## Cenários complementares (preço alvo determinístico e lojas promocionais)

### D. Condição de preço máximo (validação determinística fora do LLM)
- **Pedido (`task`):** `Encontre o Fone Bluetooth ANC Studio apenas se o preço total com entrega ficar abaixo de R$ 175,00. Se nenhuma loja atender à condição, informe claramente que não vale comprar.`
- **Teto (`budgetUsdc`):** `0.05` (com lojas promocionais desativadas)
- **Resultado esperado:** como os totais confirmados são Loja A `R$ 200,00` e Loja B `R$ 208,00`, o código em `apps/buyer/src/agent.ts` aplica `< 17500` centavos deterministicamente fora do LLM e retorna `winningStoreId: null`, `winningTotalCents: null`, informando que nenhuma loja atendeu à condição.
- **Evidência real na AWS:** tarefa `7d339803-7da6-4623-83b9-f8d2a7238e29` → `winningStoreId: null`, `winningTotalCents: null`.

### E. Lojas promocionais dinâmicas (`POST /catalogo/lojas`)
- Habilitando **Loja C — Oferta Relâmpago** (`loja-promo-c`) ou **Loja D — Frete Grátis** (`loja-promo-d`) na barra lateral:
  - **Mouse Gamer Sem Fio com entrega (`budgetUsdc: 0.05`):** com `loja-promo-c` ativa, o cupom `MOUSEPROMO65` (`-R$ 65,00`) + frete `R$ 15,00` leva o total para `R$ 215,00`, vencendo Loja A (`R$ 250,00`) e Loja D (`R$ 239,00`).
  - **Teclado Mecânico Compacto com entrega (`budgetUsdc: 0.05`):** com `loja-promo-d` ativa (`R$ 305,00` frete grátis), vence Loja A (`R$ 320,00`), Loja B (`R$ 295,00 + R$ 42,00 = R$ 337,00`) e Loja C (`R$ 290,00 + R$ 35,00 = R$ 325,00`).
- **Evidência real na AWS:** tarefa `043fa435-d678-4eaa-b125-2c6c9cf4b6f4` (com `loja-promo-d` ativa) → `loja-promo-d` vence o fone por `R$ 189,00` com frete grátis.

---

## Reprodução via CLI/HTTP (sem serviços locais)

```bash
# 1. Conferir ofertas gratuitas (sem login)
curl -s https://<API_URL>/ofertas | jq .

# 2. Confirmar bloqueio sem token -> HTTP 401
curl -i -X POST https://<API_URL>/tasks \
  -H "Content-Type: application/json" \
  -d '{"task":"Onde o fone sai mais barato?"}'

# 3. Criar tarefa autenticada (substitua <ACCESS_TOKEN> por um token Cognito válido)
curl -s -X POST https://<API_URL>/tasks \
  -H "Authorization: Bearer <ACCESS_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"task":"Onde o Fone Bluetooth ANC Studio sai mais barato com entrega?","budgetUsdc":"0.05"}'

# 4. Consultar resultado e trilha de decisões
curl -s https://<API_URL>/tasks/<TASK_ID> \
  -H "Authorization: Bearer <ACCESS_TOKEN>" | jq .
```
