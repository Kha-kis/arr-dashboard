import { createHash } from "node:crypto";
import type { OIDCProvider, Prisma } from "../prisma.js";
import type { SessionService } from "./session.js";

export const OIDC_FALLBACK_REQUIRED =
	"Verify your linked OIDC sign-in with Test Account in Settings > Authentication, then try again.";

export function oidcProviderAuthVersion(provider: OIDCProvider) {
	return {
		id: provider.id,
		enabled: true,
		clientId: provider.clientId,
		encryptedClientSecret: provider.encryptedClientSecret,
		clientSecretIv: provider.clientSecretIv,
		issuer: provider.issuer,
		redirectUri: provider.redirectUri,
		scopes: provider.scopes,
	};
}

interface Verification {
	accountId: string;
	providerUserId: string;
	provider: ReturnType<typeof oidcProviderAuthVersion>;
	providerCreatedAt: Date;
	providerUpdatedAt: Date;
	sessionDigest: string;
	expiresAt: Date;
}

// Each account can use its verified fallback from any active session while the
// proving session, provider and link remain current. Restart clears the proof.
const verifications = new WeakMap<SessionService, Map<string, Verification>>();
const MAX_OWNERS = 1000;

export function rememberVerifiedOidcFallback(
	sessions: SessionService,
	provider: OIDCProvider,
	providerUpdatedAt: Date,
	account: { id: string; userId: string; providerUserId: string },
	session: { token: string; expiresAt: Date },
) {
	let proofs = verifications.get(sessions);
	if (!proofs) {
		proofs = new Map();
		verifications.set(sessions, proofs);
	}
	proofs.delete(account.userId);
	if (proofs.size >= MAX_OWNERS) {
		const oldest = proofs.keys().next().value;
		if (oldest !== undefined) proofs.delete(oldest);
	}
	proofs.set(account.userId, {
		accountId: account.id,
		providerUserId: account.providerUserId,
		provider: oidcProviderAuthVersion(provider),
		providerCreatedAt: provider.createdAt,
		providerUpdatedAt,
		sessionDigest: createHash("sha256").update(session.token).digest("hex"),
		expiresAt: session.expiresAt,
	});
}

type VerificationReader = Pick<
	Prisma.TransactionClient,
	"oIDCProvider" | "oIDCAccount" | "session"
>;

function activeVerification(sessions: SessionService, userId: string) {
	const proof = verifications.get(sessions)?.get(userId);
	return proof && proof.expiresAt > new Date() ? proof : undefined;
}

async function matchesVerifiedSettings(
	db: VerificationReader,
	proof: Verification,
	userId: string,
): Promise<boolean> {
	const provider = await db.oIDCProvider.findFirst({
		where: proof.provider,
		select: { createdAt: true, updatedAt: true },
	});
	if (
		!provider ||
		provider.createdAt.getTime() !== proof.providerCreatedAt.getTime() ||
		provider.updatedAt.getTime() !== proof.providerUpdatedAt.getTime()
	) {
		return false;
	}

	const account = await db.oIDCAccount.findFirst({
		where: { id: proof.accountId, userId, providerUserId: proof.providerUserId },
		select: { id: true },
	});
	return Boolean(account);
}

async function hasProvingSession(
	db: VerificationReader,
	proof: Verification,
	userId: string,
): Promise<boolean> {
	const session = await db.session.findUnique({
		where: { id: proof.sessionDigest },
		select: { userId: true, expiresAt: true },
	});
	return session?.userId === userId && session.expiresAt > new Date();
}

/** Serialize provider-dependent writes without changing the settings timestamp. */
export async function lockOidcProviderRow(tx: Prisma.TransactionClient, providerId: number) {
	const locked = await tx.$executeRaw`
		UPDATE "oidc_providers" SET "id" = "id" WHERE "id" = ${providerId}
	`;
	return locked === 1;
}

/** Use the same provider lock order as link, password and provider removal. */
async function lockVerifiedSettings(
	tx: Prisma.TransactionClient,
	proof: Verification,
	userId: string,
): Promise<boolean> {
	return (
		(await lockOidcProviderRow(tx, proof.provider.id)) &&
		(await matchesVerifiedSettings(tx, proof, userId))
	);
}

export async function lockVerifiedOidcFallback(
	tx: Prisma.TransactionClient,
	sessions: SessionService,
	userId: string,
): Promise<boolean> {
	const proof = activeVerification(sessions, userId);
	return (
		proof !== undefined &&
		(await lockVerifiedSettings(tx, proof, userId)) &&
		(await hasProvingSession(tx, proof, userId))
	);
}

// This read establishes eligibility for conflict feedback only. The credential
// write still requires the provider lock and a fresh proof check in its transaction.
export async function observeVerifiedOidcFallback(
	db: VerificationReader,
	sessions: SessionService,
	userId: string,
): Promise<Verification | undefined> {
	const proof = activeVerification(sessions, userId);
	if (
		!proof ||
		!(await matchesVerifiedSettings(db, proof, userId)) ||
		!(await hasProvingSession(db, proof, userId)) ||
		activeVerification(sessions, userId) !== proof
	) {
		return undefined;
	}
	return proof;
}

export async function lockObservedOidcFallback(
	tx: Prisma.TransactionClient,
	sessions: SessionService,
	userId: string,
	proof: Verification,
): Promise<"verified" | "verification-required" | "changed"> {
	if (activeVerification(sessions, userId) !== proof) return "verification-required";

	const settingsMatch = await lockVerifiedSettings(tx, proof, userId);
	if (
		!(await hasProvingSession(tx, proof, userId)) ||
		activeVerification(sessions, userId) !== proof
	) {
		return "verification-required";
	}
	return settingsMatch ? "verified" : "changed";
}
