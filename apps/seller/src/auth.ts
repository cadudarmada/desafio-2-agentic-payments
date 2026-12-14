import { CognitoJwtVerifier } from 'aws-jwt-verify';

export interface VerifiedSellerToken {
  readonly sub: string;
}

export interface SellerAccessTokenVerifier {
  verify(token: string): Promise<VerifiedSellerToken>;
}

/** Extrai o Bearer token do cabeçalho Authorization sem jamais logar ou ecoar o valor. */
export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  const token = match?.[1];
  return token && token.length > 0 ? token : null;
}

/**
 * Valida access token do Cognito para mutações administrativas (`POST /catalogo/lojas`).
 * Rotas de consulta/pagamento x402 (`/ofertas` e 3 endpoints pagos) continuam públicas (regra 12).
 */
export function createSellerAccessTokenVerifier(params: {
  readonly userPoolId: string;
  readonly clientId: string;
}): SellerAccessTokenVerifier {
  const verifier = CognitoJwtVerifier.create({
    userPoolId: params.userPoolId,
    clientId: params.clientId,
    tokenUse: 'access',
  });

  return {
    async verify(token: string): Promise<VerifiedSellerToken> {
      const payload = await verifier.verify(token);
      return { sub: payload.sub };
    },
  };
}
