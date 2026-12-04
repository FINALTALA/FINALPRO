import { BadRequestException, ConflictException } from '@nestjs/common';
import { LegalDocument, Prisma } from '../../generated/prisma/client';

/**
 * «الملف الشخصي، الموافقة، وإدارة إشعارات المتسوقة» (2026-12-04): the
 * CURRENT published version of each platform document a shopper must
 * accept. The documents' text lives on their own pages - never here, never
 * in the database.
 *
 * A document with NO version is not published: it is not shown, not asked
 * for, not recorded, and blocks nothing. Today only the terms of use
 * (/terms) are published. The privacy policy has no approved text yet, so it
 * stays unpublished (null) - nothing claims a policy exists. To publish it
 * later: add its page (/privacy) with the approved text and set
 * DEFAULT_PRIVACY_VERSION; the registration box appears and the server asks
 * every account for it, exactly like a new terms version.
 *
 * LEGAL_TERMS_VERSION / LEGAL_PRIVACY_VERSION override the defaults on a
 * development / review API only (to try a version change, or to try the
 * privacy policy published) - ignored under NODE_ENV=production.
 */
export const DEFAULT_TERMS_VERSION = '2026-10-v1';
export const DEFAULT_PRIVACY_VERSION: string | null = null;

export const LEGAL_DOCUMENTS: readonly LegalDocument[] = ['TERMS', 'PRIVACY'];

/** Where each document's text is shown (its own page). */
export const DOCUMENT_PAGES: Record<LegalDocument, string> = {
  TERMS: '/terms',
  PRIVACY: '/privacy',
};

export function currentLegalVersions(
  env: NodeJS.ProcessEnv = process.env,
): Record<LegalDocument, string | null> {
  const override = (v: string | undefined) =>
    env.NODE_ENV !== 'production' && v && v.trim() ? v.trim() : null;
  return {
    TERMS: override(env.LEGAL_TERMS_VERSION) ?? DEFAULT_TERMS_VERSION,
    PRIVACY: override(env.LEGAL_PRIVACY_VERSION) ?? DEFAULT_PRIVACY_VERSION,
  };
}

/** The published documents (those with a current version), in order. */
export function publishedDocuments(
  current = currentLegalVersions(),
): LegalDocument[] {
  return LEGAL_DOCUMENTS.filter((d) => current[d] !== null);
}

type Db = Pick<Prisma.TransactionClient, 'legalAcceptance'>;

/** The PUBLISHED documents whose current version this account has not accepted. */
export async function missingAcceptances(
  db: Db,
  userId: string,
): Promise<LegalDocument[]> {
  const current = currentLegalVersions();
  const published = publishedDocuments(current);
  if (published.length === 0) return [];
  const rows = await db.legalAcceptance.findMany({
    where: {
      userId,
      OR: published.map((document) => ({
        document,
        version: current[document]!,
      })),
    },
    select: { document: true },
  });
  const have = new Set(rows.map((r) => r.document));
  return published.filter((d) => !have.has(d));
}

/**
 * Checkout's server-side gate (reserve and confirm): an account must have
 * accepted the current version of every PUBLISHED document. 409
 * LEGAL_ACCEPTANCE_REQUIRED, details = the documents still missing.
 */
export async function assertCurrentAcceptances(
  db: Db,
  userId: string,
): Promise<void> {
  const missing = await missingAcceptances(db, userId);
  if (missing.length > 0) {
    throw new ConflictException({
      code: 'LEGAL_ACCEPTANCE_REQUIRED',
      message: 'Accept the current platform documents before checking out',
      details: [{ documents: missing }],
    });
  }
}

export interface AcceptanceInput {
  accept_terms?: boolean;
  accept_privacy?: boolean;
  terms_version?: string;
  privacy_version?: string;
}

/**
 * What a registration / an acceptance form sent, checked against the
 * PUBLISHED documents: each published one must be ticked (400
 * LEGAL_ACCEPTANCE_REQUIRED) with its current version (409
 * LEGAL_VERSION_CHANGED). An unpublished document is ignored (nothing is
 * asked, nothing recorded). Returns the versions to record.
 */
export function acceptedPublishedVersions(
  input: AcceptanceInput,
): Partial<Record<LegalDocument, string>> {
  const current = currentLegalVersions();
  const given: Record<LegalDocument, { ticked?: boolean; version?: string }> = {
    TERMS: { ticked: input.accept_terms, version: input.terms_version },
    PRIVACY: { ticked: input.accept_privacy, version: input.privacy_version },
  };
  const published = publishedDocuments(current);
  const unticked = published.filter((d) => given[d].ticked !== true);
  if (unticked.length > 0) {
    throw new BadRequestException({
      code: 'LEGAL_ACCEPTANCE_REQUIRED',
      message: 'Accept the current platform documents to continue',
      details: [{ documents: unticked }],
    });
  }
  const stale = published.filter((d) => given[d].version !== current[d]);
  if (stale.length > 0) {
    throw new ConflictException({
      code: 'LEGAL_VERSION_CHANGED',
      message:
        'A platform document changed since this page was loaded - reload and accept again',
      details: [{ documents: stale }],
    });
  }
  const versions: Partial<Record<LegalDocument, string>> = {};
  for (const d of published) versions[d] = current[d]!;
  return versions;
}

/** Records acceptance of the given (current) versions; already accepted is a no-op. */
export async function recordAcceptances(
  tx: Prisma.TransactionClient,
  userId: string,
  versions: Partial<Record<LegalDocument, string>>,
): Promise<{ document: LegalDocument; version: string }[]> {
  const recorded: { document: LegalDocument; version: string }[] = [];
  for (const document of LEGAL_DOCUMENTS) {
    const version = versions[document];
    if (!version) continue;
    await tx.legalAcceptance.upsert({
      where: { userId_document_version: { userId, document, version } },
      create: { userId, document, version },
      update: {},
    });
    recorded.push({ document, version });
  }
  return recorded;
}
