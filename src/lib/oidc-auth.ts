// src/lib/oidc-auth.ts
// OIDC Access Token verification for backend API authentication
// Resolves each issuer's signing keys from its OIDC discovery document

import { createRemoteJWKSet, jwtVerify, JWTPayload } from "jose";
import { prisma } from "./prisma";
import { UserAuthContext } from "@/types/auth";
import logger from "@/lib/logger";

// Cache for JWKS, and for the discovered jwks_uri, both keyed by issuer
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const jwksUriCache = new Map<string, string>();

// Resolve an issuer's jwks_uri from its OIDC discovery document.
//
// This used to be built by appending "/.well-known/jwks.json" to the issuer, which is a
// Cognito-specific convention and not part of OIDC Discovery. Providers are only required to
// advertise jwks_uri in /.well-known/openid-configuration, and several do not serve the guessed
// path at all — Microsoft Entra ID returns 404 for it and publishes its keys at
// <tenant>/discovery/v2.0/keys instead, which made every Entra token fail verification.
// Reading the discovery document works for Entra, Cognito, Auth0, Okta and Keycloak alike.
async function resolveJwksUri(issuer: string): Promise<string> {
  const cached = jwksUriCache.get(issuer);
  if (cached) return cached;

  const discoveryUrl = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  const response = await fetch(discoveryUrl);
  if (!response.ok) {
    throw new Error(
      `OIDC discovery failed for issuer ${issuer}: ${response.status} ${response.statusText}`
    );
  }

  const document = (await response.json()) as { jwks_uri?: unknown };
  const jwksUri = document.jwks_uri;
  if (typeof jwksUri !== "string" || jwksUri.length === 0) {
    throw new Error(`OIDC discovery document for issuer ${issuer} has no jwks_uri`);
  }

  jwksUriCache.set(issuer, jwksUri);
  return jwksUri;
}

// Get JWKS for an issuer
async function getJwks(issuer: string) {
  const cached = jwksCache.get(issuer);
  if (cached) return cached;

  const jwks = createRemoteJWKSet(new URL(await resolveJwksUri(issuer)));
  jwksCache.set(issuer, jwks);
  return jwks;
}

// OIDC token payload
export interface OidcTokenPayload extends JWTPayload {
  sub: string;
  email?: string;
  name?: string;
  "cognito:username"?: string;
  token_use?: string;
}

// Verify OIDC access token and return user context
export async function verifyOidcAccessToken(
  token: string
): Promise<UserAuthContext | null> {
  try {
    // First, decode the token to get the issuer (without verification)
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const payloadJson = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf-8")
    );
    const issuer = payloadJson.iss;

    if (!issuer) return null;

    // Get JWKS and verify the token
    const jwks = await getJwks(issuer);
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
    });

    const oidcPayload = payload as OidcTokenPayload;

    // Must be an access token (not id token)
    if (oidcPayload.token_use && oidcPayload.token_use !== "access") {
      return null;
    }

    // Find company by OIDC issuer
    const company = await prisma.company.findFirst({
      where: {
        oidcEnabled: true,
        oidcIssuer: issuer,
      },
    });

    if (!company) {
      return null;
    }

    // Find user by OIDC sub
    const user = await prisma.user.findFirst({
      where: {
        companyUuid: company.uuid,
        oidcSub: oidcPayload.sub,
      },
    });

    if (!user) {
      // User not found - they need to complete registration first
      return null;
    }

    return {
      type: "user",
      companyUuid: company.uuid,
      actorUuid: user.uuid,
      email: user.email || oidcPayload.email,
      name: user.name || oidcPayload.name,
    };
  } catch (error) {
    // Token verification failed
    logger.error({ err: error }, "OIDC token verification failed");
    return null;
  }
}

// Session-recovery verification (idea 3bf0819c): verify an OIDC access token whose
// `exp` may be in the past, for the sync-token `recoverSession` mode. iOS purges
// httpOnly cookies from backgrounded tabs; the only client-side copy of the session
// is the oidc-client-ts localStorage user, whose ACCESS token is typically expired by
// then. To rebuild the middleware's refresh materials we must identify the company
// from a signature-valid (but stale) token. Signature, issuer, and token_use are
// verified exactly as in verifyOidcAccessToken — only `exp` is tolerated, bounded by
// `maxExpiredSeconds`. This NEVER authenticates a request: the caller uses the result
// solely to decide which company's client_id/issuer cookies to write; actual session
// authentication still requires the middleware to exchange the refresh token at the
// IdP, which is the real gate.
export async function verifyOidcAccessTokenAllowExpired(
  token: string,
  maxExpiredSeconds: number
): Promise<{ companyUuid: string; issuer: string; clientId: string | null } | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const payloadJson = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
    const issuer = payloadJson.iss;
    if (!issuer) return null;

    const jwks = await getJwks(issuer);
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      // jose's clockTolerance stretches the exp check without weakening the signature
      // or issuer verification.
      clockTolerance: maxExpiredSeconds,
    });

    const oidcPayload = payload as OidcTokenPayload;
    if (oidcPayload.token_use && oidcPayload.token_use !== "access") {
      return null;
    }

    const company = await prisma.company.findFirst({
      where: { oidcEnabled: true, oidcIssuer: issuer },
    });
    if (!company) return null;

    return { companyUuid: company.uuid, issuer, clientId: company.oidcClientId };
  } catch (error) {
    logger.error({ err: error }, "OIDC stale-token verification failed");
    return null;
  }
}

// Check if a token looks like an OIDC JWT (for routing purposes)
export function isOidcToken(token: string): boolean {
  // OIDC tokens are JWTs, API keys start with "cho_"
  if (token.startsWith("cho_")) return false;

  // Check if it's a valid JWT structure
  const parts = token.split(".");
  if (parts.length !== 3) return false;

  try {
    // Try to decode the header
    const header = JSON.parse(
      Buffer.from(parts[0], "base64url").toString("utf-8")
    );
    // OIDC tokens typically have RS256 or RS384 algorithm
    return header.alg && (header.alg.startsWith("RS") || header.alg.startsWith("ES"));
  } catch {
    return false;
  }
}
