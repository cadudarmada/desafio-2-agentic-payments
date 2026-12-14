import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { AppStack } from '../lib/app-stack.js';

/** @param envAgnostic sintetiza sem conta/região, como o `cdk synth` na CI. */
export function buildStack({ envAgnostic = false } = {}): { app: App; stack: AppStack } {
  const app = new App();
  const stack = new AppStack(app, 'TestStack', {
    ...(!envAgnostic && { env: { account: '123456789012', region: 'us-east-1' } }),
  });
  return { app, stack };
}

/** Mesmo pacote de regras que `bin/app.ts` registra: o teste falha exatamente quando o synth falharia. */
export function withNag(app: App): App {
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return app;
}
