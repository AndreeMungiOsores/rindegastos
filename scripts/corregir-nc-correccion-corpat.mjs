// Caso puntual: la nota de crédito E001-229 (CORPAT → Skinbliss) solo corrige la descripción de la factura E001-5184
// y su importe total es S/ 0.00, pero se había guardado con S/ 472.00 y por eso "neteaba" la factura. Se deja en 0 y marcada como corrección.
// Uso: node scripts/corregir-nc-correccion-corpat.mjs [--apply]
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { getExpenses, updateExpense } from '../src/lib/dataverseClient.js';
import { buildCreditNoteLinks } from '../src/lib/providerMetadata.js';

const APPLY = process.argv.includes('--apply');
const ID = '99591baa-b3de-f111-84ea-7ced8da8c473';
const all = await getExpenses();
const nc = all.find(e => e.cr168_reportedegastosid === ID);
if (!nc || nc.cr168_numerodecomprobante !== 'E001-229') { console.error('No se encontró la nota E001-229'); process.exit(1); }

const detalle = nc.cr168_detalle
  .replace('Ref:E001-5184 |', 'Ref:E001-5184 | Corr:1 |')
  .replace('Neto:S/472.00', 'Neto:S/0.00');
const patch = { cr168_montototalincluyendoigv: 0, cr168_base_gravada: 0, cr168_igv_monto: 0, cr168_detalle: detalle };
console.log('Antes:', { monto: nc.cr168_montototalincluyendoigv, base: nc.cr168_base_gravada, igv: nc.cr168_igv_monto });
console.log('Detalle nuevo:', detalle.split('\n').pop());

const previo = buildCreditNoteLinks(all.filter(e => String(e.cr168_detalle || '').startsWith('[Factura Correo]')));
const fac = all.find(e => e.cr168_numerodecomprobante === 'E001-5184');
console.log('Factura E001-5184 neteada antes:', previo.byInvoice.get(fac.cr168_reportedegastosid)?.netted ?? false);

if (!APPLY) { console.log('(simulación; usa --apply)'); process.exit(0); }
mkdirSync('backups', { recursive: true });
writeFileSync('backups/nc-E001-229-antes.json', JSON.stringify({ id: ID, antes: { monto: nc.cr168_montototalincluyendoigv, base: nc.cr168_base_gravada, igv: nc.cr168_igv_monto, detalle: nc.cr168_detalle } }, null, 2));
await updateExpense(ID, patch);
const despues = (await getExpenses()).filter(e => String(e.cr168_detalle || '').startsWith('[Factura Correo]'));
const links = buildCreditNoteLinks(despues);
const entry = links.byInvoice.get(fac.cr168_reportedegastosid);
console.log('✓ Actualizada. Factura E001-5184: notas enlazadas =', entry?.notes.length ?? 0, '| neteada =', entry?.netted ?? false);
process.exit(0);
