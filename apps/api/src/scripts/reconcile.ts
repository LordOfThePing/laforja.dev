import { createDb } from '../db/client.ts';
import { env } from '../env.ts';
import { createLemonSqueezy } from '../lib/lemonsqueezy.ts';
import { variantPlans } from '../lib/lemonsqueezy-sync.ts';
import { createMercadoPago } from '../lib/mercadopago.ts';
import { reconcileLemonSubscriptions, reconcileSubscriptions } from '../reconcile.ts';

const dryRun = process.argv.includes('--dry-run');
const verb = dryRun ? 'a corregir (dry run, no se escribió nada)' : 'corregidas';
const { db, close } = createDb(env.databaseUrl);
const mp = createMercadoPago(env.mpAccessToken);
const lemon = env.lemon ? createLemonSqueezy({ apiKey: env.lemon.apiKey, storeId: env.lemon.storeId }) : undefined;
try {
  const { checked, changes } = await reconcileSubscriptions(db, mp, { dryRun, lemon });
  console.log(`MP: ${checked} suscripciones revisadas, ${changes.length} ${verb}`);
  for (const c of changes) {
    console.log(`- usuario ${c.userId} (${c.preapprovalId}):`, c.before, '→', c.after);
  }
  if (env.lemon && lemon) {
    const ls = await reconcileLemonSubscriptions(db, lemon, variantPlans(env.lemon.variants), { dryRun, mp });
    console.log(`Lemon Squeezy: ${ls.checked} suscripciones revisadas, ${ls.changes.length} ${verb}`);
    for (const c of ls.changes) {
      console.log(`- usuario ${c.userId} (${c.subscriptionId}):`, c.before, '→', c.after);
    }
  }
} finally {
  await close();
}
