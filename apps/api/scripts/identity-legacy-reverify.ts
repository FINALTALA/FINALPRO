/**
 * VIA Phase 5 batch 2 (D-1): explicit re-verification of LEGACY identity
 * links - offers linked to a shared model before the evidence gate
 * (vendor_offers."canonicalProductId" set, "identityTrust" NULL).
 *
 * For each such offer (IdentityGateService.reverifyLegacy, one
 * transaction per offer, idempotent - an offer already converted is
 * skipped):
 *   - the old link is recorded as SELLER_CONFIRM_LEGACY evidence and the
 *     data-derived facts are recomputed;
 *   - the link ends (the offer is shown on its own; price, stock, holds,
 *     carts and orders are never touched) - audited and revertible;
 *   - a LEGACY_LINK identity request keeps exactly what was linked: the
 *     store re-confirms (linked again at once with strong evidence) or
 *     the platform admin decides.
 *
 * NEVER run by a migration. Usage (apps/api as cwd, after `nest build`):
 *   Dry-run (default - writes nothing, lists the legacy links):
 *     node dist/scripts/identity-legacy-reverify.js
 *   Apply (the database name must be typed back):
 *     node dist/scripts/identity-legacy-reverify.js --apply \
 *       --confirm-db <database name> [--offer <uuid> ...] [--limit <n>]
 *
 * Local databases only (scripts/local-db-guard.ts). Back up first.
 */
import { randomUUID } from 'crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { AuditLogService } from '../src/audit/audit-log.service';
import { IdentityEvidenceService } from '../src/matching/identity-evidence.service';
import { IdentityGateService } from '../src/matching/identity-gate.service';
import { OfferIdentityService } from '../src/matching/offer-identity.service';
import { OutboxEventService } from '../src/outbox/outbox-event.service';
import { requireLocalDatabase } from './local-db-guard';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReverifyArgs {
  apply: boolean;
  confirmDb: string | null;
  offers: string[];
  limit: number | null;
}

export function parseReverifyArgs(argv: string[]): ReverifyArgs {
  const args: ReverifyArgs = {
    apply: false,
    confirmDb: null,
    offers: [],
    limit: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--confirm-db') args.confirmDb = argv[++i] ?? '';
    else if (arg === '--offer') {
      const v = argv[++i];
      if (!v || !UUID.test(v))
        throw new Error(`--offer needs a full UUID (got "${v ?? ''}")`);
      if (!args.offers.includes(v)) args.offers.push(v);
    } else if (arg === '--limit') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1)
        throw new Error('--limit needs a positive whole number');
      args.limit = n;
    } else throw new Error(`Unknown argument "${arg}"`);
  }
  return args;
}

export function gateFor(prisma: PrismaClient): IdentityGateService {
  const audit = new AuditLogService(prisma as never);
  const evidence = new IdentityEvidenceService();
  const identity = new OfferIdentityService(
    audit,
    new OutboxEventService(prisma as never),
    evidence,
  );
  return new IdentityGateService(prisma as never, evidence, identity, audit);
}

/** The part of the gate the CLI uses (a test can pass its own). */
export type LegacyReverifier = Pick<IdentityGateService, 'reverifyLegacy'>;

/**
 * The whole CLI minus process wiring - returns the exit code:
 * 0 = done (dry-run, or every legacy link converted / skipped),
 * 1 = --apply finished but one or more offers FAILED (each one rolled back
 *     on its own; the others are converted) - run again for those,
 * 2 = refused (bad arguments, or the database name not typed back).
 */
export async function runLegacyReverify(
  argv: string[],
  prisma: PrismaClient,
  databaseName: string,
  print: (line: string) => void,
  gate: LegacyReverifier = gateFor(prisma),
): Promise<number> {
  let args: ReverifyArgs;
  try {
    args = parseReverifyArgs(argv);
  } catch (err) {
    print(`Error: ${(err as Error).message}`);
    return 2;
  }
  const legacy = await prisma.vendorOffer.findMany({
    where: {
      canonicalProductId: { not: null },
      identityTrust: null,
      ...(args.offers.length ? { id: { in: args.offers } } : {}),
    },
    orderBy: { id: 'asc' },
    select: { id: true, vendorId: true, canonicalProductId: true },
    ...(args.limit ? { take: args.limit } : {}),
  });
  if (!args.apply) {
    print(`Dry-run on "${databaseName}": ${legacy.length} legacy link(s)`);
    for (const o of legacy)
      print(
        `  offer ${o.id}  store ${o.vendorId}  model ${o.canonicalProductId}`,
      );
    print('Nothing was written.');
    return 0;
  }
  if (args.confirmDb !== databaseName) {
    print(
      `Error: --apply needs --confirm-db ${databaseName} (the database name typed back)`,
    );
    return 2;
  }
  const correlationId = `identity-legacy-reverify-${randomUUID()}`;
  let converted = 0;
  let skipped = 0;
  const failed: string[] = [];
  for (const o of legacy) {
    try {
      const r = await prisma.$transaction((tx) =>
        gate.reverifyLegacy(tx, o.id, correlationId),
      );
      if (r.converted) {
        converted += 1;
        print(`  offer ${o.id}  -> request ${r.request_id}`);
      } else {
        skipped += 1;
        print(`  offer ${o.id}  skipped (no longer a legacy link)`);
      }
    } catch (err) {
      failed.push(o.id);
      print(
        `  offer ${o.id}  FAILED (nothing written for it): ${(err as Error).message}`,
      );
    }
  }
  print(
    `Converted ${converted}, skipped ${skipped}, FAILED ${failed.length} of ${legacy.length} legacy link(s) (correlation ${correlationId}).`,
  );
  if (failed.length > 0) {
    print(
      `Error: ${failed.length} offer(s) were NOT converted and are still legacy links: ${failed.join(', ')} - run again (--offer <id>) once the cause is fixed.`,
    );
    return 1;
  }
  return 0;
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  requireLocalDatabase(connectionString);
  const databaseName = decodeURIComponent(
    new URL(connectionString).pathname.replace(/^\//, ''),
  );
  const prisma = new PrismaClient({ adapter: new PrismaPg(connectionString) });
  try {
    process.exitCode = await runLegacyReverify(
      process.argv.slice(2),
      prisma,
      databaseName,
      (l) => console.log(l),
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
