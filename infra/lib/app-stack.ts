import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Aws,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  Validations,
  type StackProps,
} from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import {
  BASE_SEPOLIA_NETWORK,
  buildBedrockModelArns,
  resolveStackConfig,
  type AppStackConfig,
} from './config.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LOCKFILE_PATH = resolve(REPO_ROOT, 'package-lock.json');

export interface AppStackProps extends StackProps {
  readonly config?: Partial<AppStackConfig>;
}

/**
 * Infraestrutura principal do Agentic Shop:
 * - DynamoDB (TasksTable + PaymentDecisionsTable)
 * - AWS KMS (chave assimétrica secp256k1 restrita à Lambda worker do buyer)
 * - Amazon Cognito (acesso por convite, SPA PKCE sem secret, apenas rotas do buyer)
 * - Lambdas Node.js 24 (Seller, Buyer API, Buyer Worker) com roles de menor privilégio
 * - API Gateway HTTP API v2 (rotas seller públicas x402; rotas buyer com JWT Cognito)
 */
export class AppStack extends Stack {
  public readonly stackConfig: AppStackConfig;
  public readonly tasksTable: dynamodb.Table;
  public readonly paymentDecisionsTable: dynamodb.Table;
  public readonly buyerWalletKey: kms.Key;
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly userPoolDomain: cognito.UserPoolDomain;
  public readonly httpApi: apigwv2.HttpApi;
  public readonly apiAccessLogGroup: logs.LogGroup;
  public readonly sellerFunction: NodejsFunction;
  public readonly buyerApiFunction: NodejsFunction;
  public readonly buyerWorkerFunction: NodejsFunction;

  constructor(scope: Construct, id: string, props?: AppStackProps) {
    super(scope, id, props);

    this.stackConfig = resolveStackConfig(this, props?.config);

    // 1. DynamoDB: estado de tarefas e trilha/reservas de decisões de pagamento
    this.tasksTable = new dynamodb.Table(this, 'TasksTable', {
      partitionKey: { name: 'taskId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.paymentDecisionsTable = new dynamodb.Table(this, 'PaymentDecisionsTable', {
      partitionKey: { name: 'taskId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'decisionId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // 2. KMS: custódia da chave secp256k1 do buyer (Base Sepolia), nunca exportada
    this.buyerWalletKey = new kms.Key(this, 'BuyerWalletKey', {
      keySpec: kms.KeySpec.ECC_SECG_P256K1,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      alias: 'alias/agentic-shop-buyer',
      description: 'Asymmetric secp256k1 key for Agentic Shop buyer wallet (Base Sepolia testnet)',
      pendingWindow: Duration.days(7),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    Validations.of(this.buyerWalletKey).acknowledge({
      id: 'AwsSolutions::AwsSolutions-KMS5',
      reason:
        'Asymmetric ECC_SECG_P256K1 keys in AWS KMS do not support automatic key rotation (AWS KMS limitation).',
    });

    // 3. Cognito: cadastro público desabilitado (somente convite admin) + SPA PKCE
    this.userPool = new cognito.UserPool(this, 'BuyerUserPool', {
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    Validations.of(this.userPool).acknowledge({
      id: 'AwsSolutions::AwsSolutions-COG2',
      reason:
        'Invite-only demo User Pool with selfSignUpEnabled=false; mandatory MFA is deferred to keep demo onboarding lightweight.',
    });
    Validations.of(this.userPool).acknowledge({
      id: 'AwsSolutions::AwsSolutions-COG8',
      reason:
        'Cognito Plus tier / Threat Protection adds recurring per-MAU cost outside this testnet demo scope.',
    });

    this.userPoolClient = new cognito.UserPoolClient(this, 'BuyerAppClient', {
      userPool: this.userPool,
      generateSecret: false,
      preventUserExistenceErrors: true,
      authFlows: { userSrp: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [this.stackConfig.webOrigin],
        logoutUrls: [this.stackConfig.webOrigin],
      },
    });

    this.userPoolDomain = this.userPool.addDomain('BuyerUserPoolDomain', {
      cognitoDomain: {
        domainPrefix: this.stackConfig.cognitoDomainPrefix ?? `agentic-shop-${Aws.ACCOUNT_ID}`,
      },
    });

    // 4. API Gateway HTTP API v2 (CORS restrito ao webOrigin + access logs sem cabeçalhos sensíveis)
    this.apiAccessLogGroup = new logs.LogGroup(this, 'ApiAccessLogGroup', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.httpApi = new apigwv2.HttpApi(this, 'AgenticShopHttpApi', {
      apiName: 'agentic-shop-http-api',
      corsPreflight: {
        allowOrigins: [this.stackConfig.webOrigin],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ['Authorization', 'Content-Type', 'PAYMENT-SIGNATURE'],
        exposeHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE'],
        maxAge: Duration.hours(1),
      },
    });

    const defaultStage = this.httpApi.defaultStage?.node.defaultChild;
    if (defaultStage instanceof apigwv2.CfnStage) {
      defaultStage.defaultRouteSettings = {
        throttlingRateLimit: 20,
        throttlingBurstLimit: 40,
      };
      defaultStage.accessLogSettings = {
        destinationArn: this.apiAccessLogGroup.logGroupArn,
        format: JSON.stringify({
          requestId: '$context.requestId',
          ip: '$context.identity.sourceIp',
          requestTime: '$context.requestTime',
          httpMethod: '$context.httpMethod',
          routeKey: '$context.routeKey',
          status: '$context.status',
          protocol: '$context.protocol',
          responseLength: '$context.responseLength',
        }),
      };
    }

    // 5. Lambdas com roles customizadas de menor privilégio (sem AWSLambdaBasicExecutionRole)
    const sellerResources = this.createLambdaRoleAndLogs('Seller');
    this.sellerFunction = new NodejsFunction(this, 'SellerFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: resolve(REPO_ROOT, 'apps/seller/src/lambda.ts'),
      handler: 'handler',
      depsLockFilePath: LOCKFILE_PATH,
      role: sellerResources.role,
      logGroup: sellerResources.logGroup,
      timeout: Duration.seconds(20),
      memorySize: 256,
      bundling: {
        format: OutputFormat.ESM,
        target: 'node24',
        sourceMap: true,
        forceDockerBundling: false,
      },
      environment: {
        SELLER_PAY_TO: this.stackConfig.sellerPayTo,
        X402_NETWORK: BASE_SEPOLIA_NETWORK,
        X402_FACILITATOR_URL: this.stackConfig.facilitatorUrl,
        CATALOG_TABLE_NAME: this.tasksTable.tableName,
        COGNITO_USER_POOL_ID: this.userPool.userPoolId,
        COGNITO_CLIENT_ID: this.userPoolClient.userPoolClientId,
      },
    });
    this.acknowledgeNode24Runtime(this.sellerFunction);
    // Acesso DynamoDB do seller restrito somente ao item de catálogo promocional (nunca lê tarefas de usuários)
    sellerResources.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        resources: [this.tasksTable.tableArn],
        conditions: {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': ['CATALOG#PROMO_STORES'],
          },
        },
      }),
    );

    const buyerWorkerResources = this.createLambdaRoleAndLogs('BuyerWorker');
    this.buyerWorkerFunction = new NodejsFunction(this, 'BuyerWorkerFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: resolve(REPO_ROOT, 'apps/buyer/src/worker-lambda.ts'),
      handler: 'handler',
      depsLockFilePath: LOCKFILE_PATH,
      role: buyerWorkerResources.role,
      logGroup: buyerWorkerResources.logGroup,
      timeout: Duration.seconds(120),
      memorySize: 512,
      // Evita retries automáticos assíncronos da Lambda que poderiam duplicar compras x402 após timeout
      retryAttempts: 0,
      bundling: {
        format: OutputFormat.ESM,
        target: 'node24',
        sourceMap: true,
        forceDockerBundling: false,
      },
      environment: {
        TASKS_TABLE_NAME: this.tasksTable.tableName,
        PAYMENT_DECISIONS_TABLE_NAME: this.paymentDecisionsTable.tableName,
        BUYER_KMS_KEY_ID: this.buyerWalletKey.keyId,
        SELLER_API_URL: this.httpApi.apiEndpoint,
        SELLER_PAY_TO: this.stackConfig.sellerPayTo,
        X402_NETWORK: BASE_SEPOLIA_NETWORK,
        BEDROCK_MODEL_ID: this.stackConfig.bedrockModelId,
        DEFAULT_BUDGET_USDC: this.stackConfig.defaultBudgetUsdc,
        MAX_BUDGET_USDC: this.stackConfig.maxBudgetUsdc,
      },
    });
    this.acknowledgeNode24Runtime(this.buyerWorkerFunction);

    // Única role autorizada a assinar com a chave KMS do buyer (regra 1)
    buyerWorkerResources.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:Sign', 'kms:GetPublicKey'],
        resources: [this.buyerWalletKey.keyArn],
      }),
    );

    // Permissão Bedrock restrita exclusivamente ao modelId/profile configurado
    buyerWorkerResources.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: buildBedrockModelArns(
          this.stackConfig.bedrockModelId,
          Aws.PARTITION,
          Aws.REGION,
          Aws.ACCOUNT_ID,
        ),
      }),
    );

    this.tasksTable.grantReadWriteData(buyerWorkerResources.role);
    this.paymentDecisionsTable.grantReadWriteData(buyerWorkerResources.role);

    const buyerApiResources = this.createLambdaRoleAndLogs('BuyerApi');
    this.buyerApiFunction = new NodejsFunction(this, 'BuyerApiFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: resolve(REPO_ROOT, 'apps/buyer/src/api-lambda.ts'),
      handler: 'handler',
      depsLockFilePath: LOCKFILE_PATH,
      role: buyerApiResources.role,
      logGroup: buyerApiResources.logGroup,
      timeout: Duration.seconds(20),
      memorySize: 256,
      bundling: {
        format: OutputFormat.ESM,
        target: 'node24',
        sourceMap: true,
        forceDockerBundling: false,
      },
      environment: {
        TASKS_TABLE_NAME: this.tasksTable.tableName,
        PAYMENT_DECISIONS_TABLE_NAME: this.paymentDecisionsTable.tableName,
        BUYER_WORKER_FUNCTION_NAME: this.buyerWorkerFunction.functionName,
        BUYER_KMS_KEY_ARN: this.buyerWalletKey.keyArn,
        COGNITO_USER_POOL_ID: this.userPool.userPoolId,
        COGNITO_APP_CLIENT_ID: this.userPoolClient.userPoolClientId,
        DEFAULT_BUDGET_USDC: this.stackConfig.defaultBudgetUsdc,
        MAX_BUDGET_USDC: this.stackConfig.maxBudgetUsdc,
      },
    });
    this.acknowledgeNode24Runtime(this.buyerApiFunction);

    this.tasksTable.grantReadWriteData(buyerApiResources.role);
    this.paymentDecisionsTable.grantReadData(buyerApiResources.role);
    buyerApiResources.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['lambda:InvokeFunction'],
        resources: [this.buyerWorkerFunction.functionArn],
      }),
    );
    // Apenas leitura da chave pública para exibir endereço/saldo (nunca kms:Sign — regra 1)
    buyerApiResources.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:GetPublicKey'],
        resources: [this.buyerWalletKey.keyArn],
      }),
    );

    // 6. Rotas HTTP API v2: seller públicas (sem Cognito) e buyer protegidas por JWT Cognito
    const sellerIntegration = new HttpLambdaIntegration('SellerIntegration', this.sellerFunction);
    const buyerApiIntegration = new HttpLambdaIntegration(
      'BuyerApiIntegration',
      this.buyerApiFunction,
    );

    const buyerAuthorizer = new HttpJwtAuthorizer(
      'CognitoJwtAuthorizer',
      `https://cognito-idp.${Aws.REGION}.amazonaws.com/${this.userPool.userPoolId}`,
      {
        jwtAudience: [this.userPoolClient.userPoolClientId],
      },
    );

    const publicSellerRoutes: readonly {
      readonly path: string;
      readonly method: apigwv2.HttpMethod;
    }[] = [
      { path: '/health', method: apigwv2.HttpMethod.GET },
      { path: '/ofertas', method: apigwv2.HttpMethod.GET },
      { path: '/catalogo/lojas', method: apigwv2.HttpMethod.GET },
      { path: '/agregador/cupons', method: apigwv2.HttpMethod.GET },
      { path: '/loja/cupons/aplicaveis', method: apigwv2.HttpMethod.POST },
      { path: '/entregas/cotacoes', method: apigwv2.HttpMethod.POST },
    ];

    for (const routeDef of publicSellerRoutes) {
      const createdRoutes = this.httpApi.addRoutes({
        path: routeDef.path,
        methods: [routeDef.method],
        integration: sellerIntegration,
      });
      for (const route of createdRoutes) {
        Validations.of(route).acknowledge({
          id: 'AwsSolutions::AwsSolutions-APIG4',
          reason:
            'Seller public catalog (/ofertas, GET /catalogo/lojas) and x402 v2 paid routes intentionally do not use Cognito authorization (AGENTS.md rule 12).',
        });
      }
    }

    this.httpApi.addRoutes({
      path: '/catalogo/lojas',
      methods: [apigwv2.HttpMethod.POST],
      integration: sellerIntegration,
      authorizer: buyerAuthorizer,
    });

    this.httpApi.addRoutes({
      path: '/tasks',
      methods: [apigwv2.HttpMethod.POST],
      integration: buyerApiIntegration,
      authorizer: buyerAuthorizer,
    });

    this.httpApi.addRoutes({
      path: '/tasks/{id}',
      methods: [apigwv2.HttpMethod.GET],
      integration: buyerApiIntegration,
      authorizer: buyerAuthorizer,
    });

    this.httpApi.addRoutes({
      path: '/wallet/balance',
      methods: [apigwv2.HttpMethod.GET],
      integration: buyerApiIntegration,
      authorizer: buyerAuthorizer,
    });

    // 7. Outputs úteis para deploy manual e configuração do frontend/CLI
    new CfnOutput(this, 'ApiUrl', { value: this.httpApi.apiEndpoint });
    new CfnOutput(this, 'CognitoUserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'CognitoAppClientId', { value: this.userPoolClient.userPoolClientId });
    new CfnOutput(this, 'CognitoHostedUiUrl', {
      value: `https://${this.userPoolDomain.domainName}.auth.${Aws.REGION}.amazoncognito.com`,
    });
    new CfnOutput(this, 'BuyerKmsKeyArn', { value: this.buyerWalletKey.keyArn });
    new CfnOutput(this, 'TasksTableName', { value: this.tasksTable.tableName });
    new CfnOutput(this, 'PaymentDecisionsTableName', {
      value: this.paymentDecisionsTable.tableName,
    });
  }

  private createLambdaRoleAndLogs(prefix: string): {
    readonly role: iam.Role;
    readonly logGroup: logs.LogGroup;
  } {
    const logGroup = new logs.LogGroup(this, `${prefix}LogGroup`, {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const role = new iam.Role(this, `${prefix}LambdaRole`, {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });

    logGroup.grantWrite(role);

    return { role, logGroup };
  }

  private acknowledgeNode24Runtime(fn: NodejsFunction): void {
    Validations.of(fn).acknowledge({
      id: 'AwsSolutions::AwsSolutions-L1',
      reason:
        'Workspace toolchain and .nvmrc are pinned to Node.js 24 LTS; Lambda runtime nodejs24.x matches local and CI build targets.',
    });
  }
}
