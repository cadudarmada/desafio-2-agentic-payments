import {
  FIXTURE_UPDATED_AT,
  promotionalStoreIdSchema,
  type PromotionalStoreId,
} from '@agentic-shop/shared';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';

/** Chave dedicada na TasksTable que nunca colide com taskIds UUID. */
export const CATALOG_PROMO_STORES_ITEM_KEY = 'CATALOG#PROMO_STORES' as const;

export interface CatalogStoreState {
  readonly enabledStoreIds: readonly PromotionalStoreId[];
  readonly updatedAt: string;
}

export interface CatalogStore {
  getState(): Promise<CatalogStoreState>;
  setEnabledStoreIds(
    enabledStoreIds: readonly PromotionalStoreId[],
    updatedAt: string,
  ): Promise<CatalogStoreState>;
}

const storedEnabledIdsSchema = z.array(promotionalStoreIdSchema);

export function deduplicateStoreIds(ids: readonly PromotionalStoreId[]): PromotionalStoreId[] {
  return [...new Set(ids)];
}

/**
 * Store em memória (inicia sem lojas extras habilitadas) usado quando `CATALOG_TABLE_NAME`
 * não está configurado em testes unitários ou dev local.
 */
export class InMemoryCatalogStore implements CatalogStore {
  private enabledStoreIds: PromotionalStoreId[];
  private updatedAt: string;

  constructor(
    initialStoreIds: readonly PromotionalStoreId[] = [],
    initialUpdatedAt: string = FIXTURE_UPDATED_AT,
  ) {
    this.enabledStoreIds = deduplicateStoreIds(initialStoreIds);
    this.updatedAt = initialUpdatedAt;
  }

  getState(): Promise<CatalogStoreState> {
    return Promise.resolve({
      enabledStoreIds: [...this.enabledStoreIds],
      updatedAt: this.updatedAt,
    });
  }

  setEnabledStoreIds(
    enabledStoreIds: readonly PromotionalStoreId[],
    updatedAt: string,
  ): Promise<CatalogStoreState> {
    this.enabledStoreIds = deduplicateStoreIds(enabledStoreIds);
    this.updatedAt = updatedAt;
    return this.getState();
  }
}

export interface DynamoCatalogStoreConfig {
  readonly docClient: Pick<DynamoDBDocumentClient, 'send'>;
  readonly tableName: string;
}

/**
 * Store DynamoDB persistindo as lojas promocionais habilitadas em um item dedicado da TasksTable.
 */
export class DynamoCatalogStore implements CatalogStore {
  private readonly docClient: Pick<DynamoDBDocumentClient, 'send'>;
  private readonly tableName: string;

  constructor(config: DynamoCatalogStoreConfig) {
    this.docClient = config.docClient;
    this.tableName = config.tableName;
  }

  async getState(): Promise<CatalogStoreState> {
    const response = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { taskId: CATALOG_PROMO_STORES_ITEM_KEY },
      }),
    );

    if (!response.Item) {
      return { enabledStoreIds: [], updatedAt: FIXTURE_UPDATED_AT };
    }

    const parsedIds = storedEnabledIdsSchema.safeParse(response.Item.enabledStoreIds);
    const updatedAt =
      typeof response.Item.updatedAt === 'string' ? response.Item.updatedAt : FIXTURE_UPDATED_AT;

    return {
      enabledStoreIds: parsedIds.success ? deduplicateStoreIds(parsedIds.data) : [],
      updatedAt,
    };
  }

  async setEnabledStoreIds(
    enabledStoreIds: readonly PromotionalStoreId[],
    updatedAt: string,
  ): Promise<CatalogStoreState> {
    const normalized = deduplicateStoreIds(enabledStoreIds);
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          taskId: CATALOG_PROMO_STORES_ITEM_KEY,
          enabledStoreIds: normalized,
          updatedAt,
        },
      }),
    );

    return { enabledStoreIds: normalized, updatedAt };
  }
}
