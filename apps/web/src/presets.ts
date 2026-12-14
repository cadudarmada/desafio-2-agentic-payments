export interface BuyerOrderPreset {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  /** Texto do pedido do usuário — nunca contém valores de orçamento/teto (regra 6). */
  readonly task: string;
  /** Campo separado enviado em `POST /tasks` via Opções avançadas (`budgetUsdc`). */
  readonly budgetUsdc: string;
}

/**
 * Atalhos clicáveis da barra lateral que preenchem `task` e `budgetUsdc` em campos separados.
 */
export const BUYER_ORDER_PRESETS: readonly BuyerOrderPreset[] = [
  {
    id: 'fone-entrega',
    label: 'Fone com entrega (CEP 01310100)',
    subtitle: 'Cenário A · Teto padrão 0.05 USDC',
    task: 'Onde o Fone Bluetooth ANC Studio sai mais barato com entrega para o CEP 01310100?',
    budgetUsdc: '0.05',
  },
  {
    id: 'fone-retirada',
    label: 'Fone com retirada na loja',
    subtitle: 'Cenário A (inversão) · Teto 0.05 USDC',
    task: 'Onde o Fone Bluetooth ANC Studio sai mais barato se eu optar por retirada na loja?',
    budgetUsdc: '0.05',
  },
  {
    id: 'fone-teto-apertado',
    label: 'Fone com teto reduzido (bloqueio)',
    subtitle: 'Cenário B · Teto 0.03 USDC (bloqueia 0.02)',
    task: 'Onde o Fone Bluetooth ANC Studio sai mais barato com entrega no CEP 01310100? Pode consultar frete e cupom.',
    budgetUsdc: '0.03',
  },
  {
    id: 'cabo-gratuito',
    label: 'Cabo USB-C (dados gratuitos)',
    subtitle: 'Cenário C · Gasto zero esperado',
    task: 'Qual loja vende o Cabo USB-C Trançado 2m mais barato com entrega?',
    budgetUsdc: '0.05',
  },
  {
    id: 'sem-compras',
    label: 'Somente dados gratuitos (teto 0)',
    subtitle: 'Desativa pagamentos x402 · Teto 0 USDC',
    task: 'Compare as ofertas do Fone Bluetooth ANC Studio disponíveis sem pagar por consultas extras.',
    budgetUsdc: '0',
  },
];
