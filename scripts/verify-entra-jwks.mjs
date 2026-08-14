// Live proof that the discovery-based signing-key lookup verifies a real Microsoft Entra ID token,
// and that the previous guessed path does not exist.
//
// Not part of the test suite — it needs a real token and network access. Run with:
//   az account get-access-token --resource https://graph.microsoft.com --query accessToken -o tsv \
//     | node scripts/verify-entra-jwks.mjs

import { createRemoteJWKSet, jwtVerify, decodeJwt, decodeProtectedHeader } from "jose";

const token = (await new Promise((resolve) => {
  let data = "";
  process.stdin.on("data", (c) => (data += c));
  process.stdin.on("end", () => resolve(data));
})).trim();

if (!token) {
  console.error("no token on stdin");
  process.exit(2);
}

const { iss: issuer } = decodeJwt(token);
const { kid } = decodeProtectedHeader(token);
console.log(`issuer : ${issuer}`);
console.log(`kid    : ${kid}`);

// The old behaviour: append /.well-known/jwks.json to the issuer.
const guessed = `${issuer.replace(/\/$/, "")}/.well-known/jwks.json`;
const guessedStatus = await fetch(guessed).then((r) => r.status, () => "network error");
console.log(`\nOLD guessed path -> ${guessed}`);
console.log(`  status: ${guessedStatus}${guessedStatus === 200 ? "" : "  <-- cannot fetch keys"}`);

// The new behaviour: read jwks_uri out of the discovery document.
const discoveryUrl = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
const discovery = await fetch(discoveryUrl);
if (!discovery.ok) {
  console.error(`discovery failed: ${discovery.status}`);
  process.exit(1);
}
const { jwks_uri: jwksUri } = await discovery.json();
console.log(`\nNEW discovery    -> ${discoveryUrl}`);
console.log(`  jwks_uri: ${jwksUri}`);

const jwks = createRemoteJWKSet(new URL(jwksUri));
try {
  const { payload } = await jwtVerify(token, jwks, { issuer });
  console.log(`\nsignature verified against the discovered key set`);
  console.log(`  aud: ${payload.aud}`);
  console.log(`  sub: ${payload.sub}`);
  console.log(`\nRESULT: PASS — discovery path verifies a real Entra token; guessed path returns ${guessedStatus}`);
} catch (error) {
  console.error(`\nRESULT: FAIL — ${error.message}`);
  process.exit(1);
}
