// Completa cr168_monto_desembolso en los gastos cuyo voucher es un "Detalle de solicitud" de Interbank (ATerceros_Detalle_*.pdf).
// El monto sale del texto del PDF (único importe "S/ x.xx" del documento). Solo escribe donde la columna está vacía.
import dotenv from 'dotenv'; dotenv.config();
import axios from 'axios';
import fs from 'fs';
import { getAccessToken } from '../src/lib/tokenManager.js';
const B = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2/cr168_reportedegastoses';
const plan = JSON.parse(fs.readFileSync('backups/backfill-desembolsos/interbank-monto-plan.json', 'utf8'));
const token = await getAccessToken();
const h = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' };
let n = 0;
for (const p of plan) {
  if (!(p.monto > 0)) { console.log('SIN MONTO', p.n); continue; }
  for (const id of p.ids) {
    const { data } = await axios.get(`${B}(${id})?$select=cr168_monto_desembolso`, { headers: h });
    if (data.cr168_monto_desembolso != null) continue;
    await axios.patch(`${B}(${id})`, { cr168_monto_desembolso: p.monto }, { headers: { ...h, 'If-Match': '*' } });
    n++;
  }
  console.log(`${p.n.padEnd(32)} S/ ${p.monto}${Math.abs(p.monto - p.suma) > 0.02 ? `  (los gastos suman S/ ${p.suma.toFixed(2)}: diferencia ${(p.monto - p.suma).toFixed(2)})` : ''}`);
}
console.log(`Gastos actualizados: ${n}`);
