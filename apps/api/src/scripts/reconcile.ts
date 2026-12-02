import { createDb } from '../db/client.ts';
import { env } from '../env.ts';
import { createMercadoPago } from '../lib/mercadopago.ts';
import { reconcileSubscriptions } from '../reconcile.ts';

const dryRun = process.argv.includes('--dry-run');
const verb = dryRun ? 'a corregir (dry run, no se escribió nada)' : 'corregidas';
const { db, close } = createDb(env.databaseUrl);
const mp = createMercadoPago(env.mpAccessToken);
try {
  const { checked, changes } = await reconcileSubscriptions(db, mp, { dryRun });
  console.log(`MP: ${checked} suscripciones revisadas, ${changes.length} ${verb}`);
  for (const c of changes) {
    console.log(`- usuario ${c.userId} (${c.preapprovalId}):`, c.before, '→', c.after);
  }
} finally {
  await close();
}
