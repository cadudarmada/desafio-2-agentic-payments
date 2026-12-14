import { CognitoJwtVerifier } from 'aws-jwt-verify';

export interface VerifiedAccessToken {
  readonly sub: string;
  readonly username?: string;
}

export interface AccessTokenVerifier {
  verify(token: string): Promise<VerifiedAccessToken>;
}

/**
 * Extrai o token Bearer do cabeçalho Authorization sem jamais incluir seu valor em erros ou logs.
 */
export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  const token = match?.[1];
  return token && token.length > 0 ? token : null;
}

/**
 * Valida assinatura, `iss`, `client_id`, `token_use=access` e expiração via `aws-jwt-verify`
 * (AGENTS.md regra 11: sempre validar no código da Lambda, além do API Gateway).
 */
export function createCognitoAccessTokenVerifier(params: {
  readonly userPoolId: string;
  readonly clientId: string;
}): AccessTokenVerifier {
  const verifier = CognitoJwtVerifier.create({
    userPoolId: params.userPoolId,
    clientId: params.clientId,
    tokenUse: 'access',
  });

  return {
    async verify(token: string): Promise<VerifiedAccessToken> {
      const payload = await verifier.verify(token);
      return {
        sub: payload.sub,
        ...(typeof payload.username === 'string' ? { username: payload.username } : {}),
      };
    },
  };
}
