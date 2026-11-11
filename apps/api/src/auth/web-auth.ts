/**
 * Wallet sign in with SEP-10 challenge transactions. The server signs a
 * transaction that can never be submitted (sequence 0); the wallet adds its
 * own signature, which proves it holds the account's key.
 *
 * Only the account's master key is accepted for now. Accounts that moved
 * control to other signers (multisig) are not supported yet.
 */
import { type Keypair, StrKey, type Transaction, WebAuth } from "@stellar/stellar-sdk";

export class AuthError extends Error {
  override name = "AuthError";
}

/** Allowed clock difference with the client when checking minTime. */
const CLOCK_SKEW_SECONDS = 60;

// The SDK's readChallengeTx does not check the time bounds, so do it here.
function assertLive(tx: Transaction, now: number) {
  const min = Number(tx.timeBounds?.minTime ?? 0);
  const max = Number(tx.timeBounds?.maxTime ?? 0);
  if (max === 0) throw new AuthError("challenge has no expiry");
  if (now > max) throw new AuthError("challenge expired");
  if (now + CLOCK_SKEW_SECONDS < min) throw new AuthError("challenge is not valid yet");
}

export interface WebAuthConfig {
  /** Server signing key. It does not need to be funded. */
  signer: Keypair;
  networkPassphrase: string;
  /** Domain of the service, part of the challenge so it cannot be reused elsewhere. */
  homeDomain: string;
  /** Domain serving the auth endpoint. */
  webAuthDomain: string;
  /** How long a challenge stays valid. */
  timeoutSeconds?: number;
}

export function createWebAuth(cfg: WebAuthConfig) {
  const server = cfg.signer.publicKey();
  return {
    serverAccount: server,

    /** A challenge for `account` to sign, as base64 XDR. */
    challenge(account: string): string {
      if (!StrKey.isValidEd25519PublicKey(account)) {
        throw new AuthError("account must be a G... address");
      }
      return WebAuth.buildChallengeTx(
        cfg.signer,
        account,
        cfg.homeDomain,
        cfg.timeoutSeconds ?? 300,
        cfg.networkPassphrase,
        cfg.webAuthDomain,
      );
    },

    /** Checks a signed challenge and returns the account that signed it. */
    verify(signedXdr: string): string {
      try {
        const { tx, clientAccountID } = WebAuth.readChallengeTx(
          signedXdr,
          server,
          cfg.networkPassphrase,
          cfg.homeDomain,
          cfg.webAuthDomain,
        );
        assertLive(tx, Math.floor(Date.now() / 1000));
        WebAuth.verifyChallengeTxSigners(
          signedXdr,
          server,
          cfg.networkPassphrase,
          [clientAccountID],
          cfg.homeDomain,
          cfg.webAuthDomain,
        );
        return clientAccountID;
      } catch (error) {
        if (error instanceof AuthError) throw error;
        throw new AuthError(error instanceof Error ? error.message : "invalid challenge");
      }
    },
  };
}

export type WebAuthService = ReturnType<typeof createWebAuth>;
