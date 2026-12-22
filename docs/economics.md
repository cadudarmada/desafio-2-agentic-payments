# Viabilidade Econômica — Base Mainnet (`eip155:8453`)

Estudo de viabilidade financeira para operação em produção de **1 endpoint pago via x402 v2** na rede **Base Mainnet** (USDC), comparando **2 volumes mensais** (`10.000` e `100.000` consultas liquidadas/mês), na região AWS **`us-east-1`** (N. Virginia).

> **Escopo:** a demonstração deste repositório usa exclusivamente **Base Sepolia** (`eip155:84532`, USDC de teste). Este documento projeta a operação equivalente na **Base Mainnet** para avaliar receita, custos de seller e buyer, margem e preço de equilíbrio (*break-even*).

---

## 1. Endpoint analisado e hipóteses

- **Endpoint:** `POST /loja/cupons/aplicaveis`
- **Preço unitário praticado:** **US$ 0,03** (`30.000` unidades mínimas USDC) por consulta liquidada.
- **Região AWS:** `us-east-1` (N. Virginia), preços *on-demand* sem aplicar créditos promocionais ou free tier AWS (modelagem conservadora).
- **Fluxo x402 por compra:** 2 requisições HTTP ao seller (1ª retorna `402 Payment Required`, 2ª envia `PAYMENT-SIGNATURE` e retorna `200 OK` após `verify` + `settle`).
- **Facilitador na Base Mainnet:** Coinbase Developer Platform (CDP) x402 Facilitator — verificação gratuita, primeiras `1.000` liquidações/mês gratuitas e **`US$ 0,001` por liquidação excedente** (incluindo gas L2 patrocinado; referência de 04/12/2026).
- **Inferência do buyer:** Amazon Bedrock com **Anthropic Claude Haiku 4.5** (`us.anthropic.claude-haiku-4-5-20251001-v1:0`), estimando média de 3 turnos Converse API por tarefa (`2.500` tokens de entrada + `400` tokens de saída).
- **Custódia do buyer:** 1 chave assimétrica AWS KMS (`ECC_SECG_P256K1`, `SIGN_VERIFY`) com 1 chamada `kms:Sign` por compra liquidada (`kms:GetPublicKey` em cache na Lambda).
- **Custo de dados do seller (hipótese operacional):** `US$ 50,00/mês` fixos (sincronização/manutenção de regras de cupons e SLA) + `US$ 0,001/consulta` de custo variável (integração upstream de elegibilidade de carrinho).

---

## 2. Fontes e tarifas de referência (`us-east-1`)

| Componente | Tarifa de referência | Fonte oficial |
|---|---|---|
| CDP x402 Facilitator (Base Mainnet) | Verify grátis; 1.000 liquidações/mês grátis; `US$ 0,001`/tx excedente (ref. 04/12/2026) | [Coinbase CDP x402 Facilitator](https://docs.cdp.coinbase.com/x402/seller/facilitator) |
| Taxas de Rede Base (alternativa liquidação própria) | Gás L2 + publicação de dados na L1 (referência para self-hosted) | [Base Network Fees](https://docs.base.org/specifications/transactions/network-fees) |
| Amazon Bedrock (Claude Haiku 4.5) | `US$ 1,00` / 1M input tokens · `US$ 5,00` / 1M output tokens | [Amazon Bedrock Pricing](https://aws.amazon.com/bedrock/pricing/) |
| AWS KMS (`ECC_SECG_P256K1`) | `US$ 1,00`/mês por chave · `US$ 0,15` / 10.000 chamadas `Sign` assimétricas | [AWS KMS Pricing](https://aws.amazon.com/kms/pricing/) |
| AWS Lambda (x86, `us-east-1`) | `US$ 0,20` / 1M requests · `US$ 0,0000166667` / GB-segundo | [AWS Lambda Pricing](https://aws.amazon.com/lambda/pricing/) |
| API Gateway HTTP API v2 | `US$ 1,00` / 1M requests (primeiros 300M) | [Amazon API Gateway Pricing](https://aws.amazon.com/api-gateway/pricing/) |
| DynamoDB On-Demand (`us-east-1`) | `US$ 0,625` / 1M WRUs · `US$ 0,125` / 1M RRUs | [Amazon DynamoDB Pricing](https://aws.amazon.com/dynamodb/pricing/on-demand/) |
| CloudWatch Logs | `US$ 0,50` / GB ingerido | [Amazon CloudWatch Pricing](https://aws.amazon.com/cloudwatch/pricing/) |

---

## 3. Lado do Seller (`POST /loja/cupons/aplicaveis` a US$ 0,03)

### 3.1 Detalhamento de receita e custos mensais

| Item | 10.000 consultas/mês | 100.000 consultas/mês | Memória de cálculo |
|---|---:|---:|---|
| **Receita bruta (USDC)** | **US$ 300,00** | **US$ 3.000,00** | `volume × US$ 0,03` |
| Liquidação x402 (CDP Base Mainnet) | US$ 9,00 | US$ 99,00 | `(volume − 1.000) × US$ 0,001` |
| API Gateway HTTP API (2 req/compra) | US$ 0,02 | US$ 0,20 | `2 × volume × US$ 1,00 / 1M` |
| Lambda Seller (256 MB, 300 ms, 2 inv/compra) | US$ 0,03 | US$ 0,29 | requests + `0,075 GB-s × 2 × volume` |
| DynamoDB (leitura de catálogo) + Logs | US$ 0,02 | US$ 0,12 | `1 RRU/compra` + `~2 KB` log/compra |
| **Subtotal AWS Seller** | **US$ 0,07** | **US$ 0,61** | Infra serverless escala quase linearmente |
| Dados (fixo + variável upstream) | US$ 60,00 | US$ 150,00 | `US$ 50,00 + (volume × US$ 0,001)` |
| **Custo total do Seller** | **US$ 69,07** | **US$ 249,61** | Soma de liquidação + AWS + dados |
| **Resultado líquido mensal** | **+US$ 230,93** | **+US$ 2.750,39** | Receita − custo total |
| **Margem operacional** | **76,98%** | **91,68%** | Resultado / receita |
| **Preço de equilíbrio (*break-even*)** | **US$ 0,00691** | **US$ 0,00250** | Custo total / volume |

### 3.2 Leitura econômica do Seller
- A infraestrutura serverless AWS (`< 0,03%` da receita) é praticamente desprezível; os custos relevantes do seller são a manutenção/consulta de dados (`US$ 50/mês` + `US$ 0,001`/tx) e a liquidação CDP (`US$ 0,001`/tx acima de `1.000` tx/mês).
- A **US$ 0,03**, o endpoint `POST /loja/cupons/aplicaveis` já opera com margem de **~77%** em `10.000` consultas/mês (`break-even` em `US$ 0,00691`) e alcança **~91,7%** em `100.000` consultas/mês (`break-even` em `US$ 0,00250`), com a diluição do custo fixo de dados.
- **Viabilidade de micro-rotas (ex.: `GET /agregador/cupons` a US$ 0,01):** com o facilitador CDP a `US$ 0,001/tx`, mesmo um endpoint precificado a `US$ 0,01` tem margem positiva a partir de `~6.125` consultas/mês (ou ainda antes se o custo fixo de dados for compartilhado entre as 3 rotas). Em volumes muito altos, a alternativa de liquidação própria pagando apenas gás L2 + publicação L1 da Base pode reduzir ainda mais o custo variável.

---

## 4. Lado do Buyer (1 tarefa com 1 consulta a `POST /loja/cupons/aplicaveis`)

### 4.1 Detalhamento de custos mensais

| Item | 10.000 tarefas/mês | 100.000 tarefas/mês | Memória de cálculo |
|---|---:|---:|---|
| Consulta paga x402 (`/loja/cupons/aplicaveis`) | US$ 300,00 | US$ 3.000,00 | `volume × US$ 0,03` |
| Inferência Bedrock (Claude Haiku 4.5) | US$ 45,00 | US$ 450,00 | `(2.500 in × $1 + 400 out × $5) / 1M = $0,0045`/tarefa |
| Custódia AWS KMS (`ECC_SECG_P256K1`) | US$ 1,15 | US$ 2,50 | `US$ 1,00` chave + `volume × US$ 0,15 / 10k` (`Sign`) |
| Orquestração AWS (`BuyerApi`, `BuyerWorker`, DynamoDB, HTTP API) | US$ 0,50 | US$ 5,00 | Worker 512 MB/4s + API 256 MB + ~6 WRU/6 RRU |
| **Custo total do Buyer** | **US$ 346,65** | **US$ 3.457,50** | Soma de consultas + inferência + custódia + AWS |
| **Custo unitário por tarefa** | **US$ 0,03467** | **US$ 0,03458** | Custo total / volume |

### 4.2 Sensibilidade e retorno para o comprador
- **Custo total por tarefa (com 1 compra de US$ 0,03):** `~US$ 0,0346` (`~R$ 0,20` considerando câmbio conservador de `R$ 5,80/USD`).
- **Custo em tarefas que pagam 2 consultas (cupom `0,03` + frete `0,02` = `0,05`):** `~US$ 0,055` (`~R$ 0,32`).
- **Retorno econômico (ROI):** no cenário base do *Fone Bluetooth ANC Studio*, pagar `US$ 0,03–0,05` (`~R$ 0,20–0,32`) descobre o cupom `FONE30` (`R$ 30,00` de desconto) e o frete da Loja B (`R$ 28,00`), evitando pagar `R$ 8,00` a `R$ 20,00` a mais na escolha errada — retorno líquido superior a **25×–60×** o custo total da tarefa.
- **Economia quando dados gratuitos bastam (Cenário C):** para produtos sem cupons nem frete variável (como o *Cabo USB-C Trançado 2m*), o gasto x402 e `kms:Sign` cai para **US$ 0,00**, restando apenas `~US$ 0,0025` de inferência + infra AWS.
- **Composição de custos do buyer:** a custódia KMS representa menos de **0,35%** do custo total mesmo em baixa escala (`10k` tarefas/mês), demonstrando que segurança institucional com HSM/KMS não inviabiliza micropagamentos agênticos.
