// Estandariza el proveedor de los gastos de RindeViajes (rin_gasto) con la razón social del padrón de SUNAT, según su RUC.
// Uso:
//   node scripts/normalize-razon-social-rindeviajes.mjs            → simula y muestra los cambios
//   node scripts/normalize-razon-social-rindeviajes.mjs --apply    → aplica (respaldo en backups/)
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { estandarizarRazonSocialRindeViajes } from '../src/lib/razonSocialSweep.js';

const APPLY = process.argv.includes('--apply');
const r = await estandarizarRazonSocialRindeViajes({ dias: null, maxRegistros: 1000, presupuestoMs: 120000, simular: !APPLY });
const { cambios, ...resto } = r;
console.log(resto);
for (const c of cambios) console.log(`  ${c.antes}  →  ${c.despues}  (${c.ruc_antes})`);
if (APPLY && cambios.length) {
  mkdirSync('backups', { recursive: true });
  const archivo = `backups/razon-social-rindeviajes-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(archivo, JSON.stringify(cambios, null, 2));
  console.log('Respaldo (valores anteriores) en', archivo);
} else if (!APPLY) console.log('\n(simulación; usa --apply para guardar)');
process.exit(0);
