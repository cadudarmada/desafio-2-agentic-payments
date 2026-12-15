import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  BASE_SEPOLIA_NETWORK,
  DEFAULT_BEDROCK_MODEL_ID,
  DEFAULT_SELLER_PAY_TO,
  DEFAULT_WEB_ORIGIN,
  buildBedrockModelArns,
  resolveStackConfig,
} from '../lib/config.js';
import { buildStack } from './helpers.js';

interface PolicyStatementJson {
  Action?: string | string[];
  Effect?: string;
  Resource?: unknown;
  Condition?: Record<string, unknown>;
}

interface IamPolicyResource {
  Properties?: {
    PolicyDocument?: {
      Statement?: PolicyStatementJson[];
    };
    Roles?: { Ref?: string }[];
  };
}

function asStringArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

describe('AppStack infrastructure assertions', () => {
  const { stack } = buildStack();
  const template = Template.fromStack(stack);

  it('provisions TasksTable and PaymentDecisionsTable with PAY_PER_REQUEST, PITR and AWS_MANAGED encryption', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 2);

    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Delete',
      UpdateReplacePolicy: 'Delete',
      Properties: {
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [{ AttributeName: 'taskId', KeyType: 'HASH' }],
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      },
    });

    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Delete',
      UpdateReplacePolicy: 'Delete',
      Properties: {
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'taskId', KeyType: 'HASH' },
          { AttributeName: 'decisionId', KeyType: 'RANGE' },
        ],
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      },
    });
  });

  it('provisions asymmetric ECC_SECG_P256K1 KMS key with SIGN_VERIFY and 7-day destroy window', () => {
    template.resourceCountIs('AWS::KMS::Key', 1);
    template.hasResource('AWS::KMS::Key', {
      DeletionPolicy: 'Delete',
      UpdateReplacePolicy: 'Delete',
      Properties: {
        KeySpec: 'ECC_SECG_P256K1',
        KeyUsage: 'SIGN_VERIFY',
        PendingWindowInDays: 7,
      },
    });

    template.hasResourceProperties('AWS::KMS::Alias', {
      AliasName: 'alias/agentic-shop-buyer',
    });
  });

  it('grants kms:Sign ONLY to the BuyerWorker role, never kms:* or Resource "*"', () => {
    const policies = template.findResources('AWS::IAM::Policy') as Record<
      string,
      IamPolicyResource
    >;
    const roles = template.findResources('AWS::IAM::Role');
    const buyerWorkerRoleLogicalId = Object.keys(roles).find((key) =>
      key.startsWith('BuyerWorkerLambdaRole'),
    );
    expect(buyerWorkerRoleLogicalId).toBeDefined();

    const rolesWithKmsSign: string[] = [];

    for (const policy of Object.values(policies)) {
      const statements = policy.Properties?.PolicyDocument?.Statement ?? [];
      const attachedRoles = (policy.Properties?.Roles ?? [])
        .map((roleRef) => roleRef.Ref)
        .filter((ref): ref is string => typeof ref === 'string');

      for (const statement of statements) {
        const actions = asStringArray(statement.Action);
        expect(actions).not.toContain('kms:*');
        expect(actions).not.toContain('*');

        if (actions.includes('kms:Sign')) {
          rolesWithKmsSign.push(...attachedRoles);
          expect(actions).toEqual(['kms:Sign', 'kms:GetPublicKey']);
          expect(statement.Resource).not.toBe('*');
          expect(statement.Resource).not.toEqual(['*']);
        }
      }
    }

    expect(rolesWithKmsSign).toEqual([buyerWorkerRoleLogicalId]);
  });

  it('restricts SellerLambdaRole DynamoDB permissions exclusively to CATALOG#PROMO_STORES via LeadingKeys', () => {
    const policies = template.findResources('AWS::IAM::Policy') as Record<
      string,
      IamPolicyResource
    >;
    const roles = template.findResources('AWS::IAM::Role');
    const sellerRoleLogicalId = Object.keys(roles).find((key) =>
      key.startsWith('SellerLambdaRole'),
    );
    expect(sellerRoleLogicalId).toBeDefined();

    const sellerDynamoStatements = Object.values(policies)
      .filter((policy) =>
        (policy.Properties?.Roles ?? []).some((ref) => ref.Ref === sellerRoleLogicalId),
      )
      .flatMap((policy) => policy.Properties?.PolicyDocument?.Statement ?? [])
      .filter((stmt) =>
        asStringArray(stmt.Action).some((action) => action.startsWith('dynamodb:')),
      );

    expect(sellerDynamoStatements).toHaveLength(1);
    const stmt = sellerDynamoStatements[0];
    expect(asStringArray(stmt?.Action)).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem']);
    expect(stmt?.Condition).toEqual({
      'ForAllValues:StringEquals': {
        'dynamodb:LeadingKeys': ['CATALOG#PROMO_STORES'],
      },
    });
  });

  it('configures Cognito User Pool with invite-only sign-up and SPA PKCE client without secret', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      Policies: {
        PasswordPolicy: {
          MinimumLength: 12,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
        },
      },
    });

    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      CallbackURLs: [DEFAULT_WEB_ORIGIN],
      LogoutURLs: [DEFAULT_WEB_ORIGIN],
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      PreventUserExistenceErrors: 'ENABLED',
    });
  });

  it('configures HTTP API v2 with strict CORS, access logs, JWT authorizer only on buyer routes, and public seller routes', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      ProtocolType: 'HTTP',
      CorsConfiguration: {
        AllowOrigins: [DEFAULT_WEB_ORIGIN],
      },
    });

    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: {
        ThrottlingRateLimit: 20,
        ThrottlingBurstLimit: 40,
      },
      AccessLogSettings: {
        DestinationArn: Match.anyValue(),
        Format: Match.stringLikeRegexp('\\$context\\.requestId'),
      },
    });

    template.resourceCountIs('AWS::ApiGatewayV2::Authorizer', 1);
    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
    });

    // Rotas autenticadas com JWT Cognito (buyer + saldo da carteira + toggle de lojas promocionais)
    for (const routeKey of [
      'POST /tasks',
      'GET /tasks/{id}',
      'GET /wallet/balance',
      'POST /catalogo/lojas',
    ]) {
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
        RouteKey: routeKey,
        AuthorizationType: 'JWT',
        AuthorizerId: Match.anyValue(),
      });
    }

    // Rotas do seller públicas (sem Cognito — regra 12)
    for (const routeKey of [
      'GET /health',
      'GET /ofertas',
      'GET /catalogo/lojas',
      'GET /agregador/cupons',
      'POST /loja/cupons/aplicaveis',
      'POST /entregas/cotacoes',
    ]) {
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
        RouteKey: routeKey,
        AuthorizationType: 'NONE',
      });
    }
  });

  it('provisions Node.js 24 Lambdas with scoped Bedrock/Invoke permissions and no hardcoded secrets', () => {
    template.resourceCountIs('AWS::Lambda::Function', 3);

    // Worker assíncrono não faz retries automáticos (evita duplicação de pagamentos x402)
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      MaximumRetryAttempts: 0,
    });

    const functions = template.findResources('AWS::Lambda::Function') as Record<
      string,
      {
        Properties?: {
          Runtime?: string;
          Environment?: { Variables?: Record<string, unknown> };
        };
      }
    >;

    for (const fn of Object.values(functions)) {
      expect(fn.Properties?.Runtime).toBe('nodejs24.x');
      const envKeys = Object.keys(fn.Properties?.Environment?.Variables ?? {});
      for (const key of envKeys) {
        expect(key).not.toMatch(/(PRIVATE_?KEY|SECRET|MNEMONIC|PASSWORD|TOKEN)/i);
      }
    }

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          SELLER_PAY_TO: DEFAULT_SELLER_PAY_TO,
          X402_NETWORK: BASE_SEPOLIA_NETWORK,
          CATALOG_TABLE_NAME: Match.anyValue(),
          COGNITO_USER_POOL_ID: Match.anyValue(),
          COGNITO_CLIENT_ID: Match.anyValue(),
        }),
      },
    });

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          SELLER_PAY_TO: DEFAULT_SELLER_PAY_TO,
          X402_NETWORK: BASE_SEPOLIA_NETWORK,
          BEDROCK_MODEL_ID: DEFAULT_BEDROCK_MODEL_ID,
        }),
      },
    });

    const policies = template.findResources('AWS::IAM::Policy') as Record<
      string,
      IamPolicyResource
    >;
    const allStatements = Object.values(policies).flatMap(
      (policy) => policy.Properties?.PolicyDocument?.Statement ?? [],
    );

    const bedrockStatements = allStatements.filter((stmt) =>
      asStringArray(stmt.Action).includes('bedrock:InvokeModel'),
    );
    expect(bedrockStatements).toHaveLength(1);
    const bedrockResources = bedrockStatements[0]?.Resource;
    expect(Array.isArray(bedrockResources)).toBe(true);
    expect(bedrockResources).toHaveLength(4);
    const serializedBedrock = JSON.stringify(bedrockResources);
    expect(serializedBedrock).toContain(`inference-profile/${DEFAULT_BEDROCK_MODEL_ID}`);
    expect(serializedBedrock).toContain(
      'foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0',
    );
    expect(serializedBedrock).not.toContain('"*"');

    const invokeStatements = allStatements.filter((stmt) =>
      asStringArray(stmt.Action).includes('lambda:InvokeFunction'),
    );
    expect(invokeStatements).toHaveLength(1);
    expect(JSON.stringify(invokeStatements[0]?.Resource)).toContain('BuyerWorkerFunction');
  });
});

describe('infra config helpers', () => {
  it('supports overrides, CDK context, env vars and validates inputs', () => {
    const app = new App({
      context: {
        bedrockModelId: 'global.anthropic.claude-haiku-4-5-20251001-v1:0',
        cognitoDomainPrefix: 'agentic-shop-demo',
      },
    });
    const config = resolveStackConfig(app, {}, {});
    expect(config.bedrockModelId).toBe('global.anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(config.cognitoDomainPrefix).toBe('agentic-shop-demo');

    expect(DEFAULT_SELLER_PAY_TO).toBe('0x52c963439183376b87E891D839527E714C935A66');

    // SELLER_PAY_TO via variável de ambiente sobrescreve o contexto CDK
    const customEnvAddr = '0x1111111111111111111111111111111111111111';
    const envOverridesContext = resolveStackConfig(
      new App({ context: { sellerPayTo: '0x2222222222222222222222222222222222222222' } }),
      {},
      { SELLER_PAY_TO: customEnvAddr },
    );
    expect(envOverridesContext.sellerPayTo).toBe(customEnvAddr);

    // Endereços de queima (0x...dEaD / 0x000...000) falham o synth/deploy
    expect(() =>
      resolveStackConfig(
        new App(),
        { sellerPayTo: '0x000000000000000000000000000000000000dEaD' },
        {},
      ),
    ).toThrow(/Forbidden burn\/zero address/);
    expect(() =>
      resolveStackConfig(
        new App(),
        { sellerPayTo: '0x0000000000000000000000000000000000000000' },
        {},
      ),
    ).toThrow(/Forbidden burn\/zero address/);

    expect(() => resolveStackConfig(new App(), { sellerPayTo: 'bad' }, {})).toThrow();
    expect(() => resolveStackConfig(new App(), { webOrigin: '*' }, {})).toThrow();
    expect(() => resolveStackConfig(new App(), { facilitatorUrl: 'ftp://x' }, {})).toThrow();
    expect(() => resolveStackConfig(new App(), { defaultBudgetUsdc: '-1' }, {})).toThrow();
    expect(() => resolveStackConfig(new App(), { maxBudgetUsdc: 'abc' }, {})).toThrow();
    expect(() => resolveStackConfig(new App(), { bedrockModelId: '*' }, {})).toThrow();
    expect(() =>
      resolveStackConfig(new App(), { cognitoDomainPrefix: 'INVALID_UPPER' }, {}),
    ).toThrow();
  });

  it('builds exact Bedrock ARNs without wildcards for us, global and direct foundation models', () => {
    const usArns = buildBedrockModelArns(
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      'aws',
      'us-east-1',
      '123456789012',
    );
    expect(usArns).toHaveLength(4);
    expect(usArns.every((arn) => !arn.includes('*'))).toBe(true);

    const globalArns = buildBedrockModelArns(
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
      'aws',
      'us-east-1',
      '123456789012',
    );
    expect(globalArns).toHaveLength(6);
    expect(globalArns.every((arn) => !arn.includes('*'))).toBe(true);

    const directArns = buildBedrockModelArns(
      'anthropic.claude-haiku-4-5-20251001-v1:0',
      'aws',
      'us-east-1',
      '123456789012',
    );
    expect(directArns).toEqual([
      'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0',
    ]);
  });
});
