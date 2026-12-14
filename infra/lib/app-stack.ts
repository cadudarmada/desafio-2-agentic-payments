import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

/**
 * Esqueleto da stack. Por enquanto só o grupo de logs, para os portões de qualidade
 * (lint, tipos, testes, cdk-nag) terem infraestrutura real para vigiar.
 * Cognito (convite), KMS, DynamoDB, Lambdas e API entram nos próximos PRs.
 */
export class AppStack extends Stack {
  public readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    this.logGroup = new logs.LogGroup(this, 'AppLogGroup', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }
}
