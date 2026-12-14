#!/usr/bin/env node
import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { AppStack } from '../lib/app-stack.js';
import { DEFAULT_AWS_REGION } from '../lib/config.js';

const app = new App();

const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION ?? (account ? DEFAULT_AWS_REGION : undefined);

new AppStack(app, 'AgenticShop', {
  ...(account !== undefined || region !== undefined
    ? {
        env: {
          ...(account !== undefined && { account }),
          ...(region !== undefined && { region }),
        },
      }
    : {}),
});

// cdk-nag v3 roda como plugin de validação: achado sem `acknowledge` quebra o `cdk synth`.
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
