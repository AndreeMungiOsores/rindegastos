// Quita las columnas del módulo "Desembolsos" de los gastos del buzón de proveedores (el buzón no entra en ese módulo).
// No toca el N° de operación ni el voucher. Idempotente.
import dotenv from 'dotenv'; dotenv.config();
import axios from 'axios';
import fs from 'fs';
import { getAccessToken } from '../src/lib/tokenManager.js';
import { esGastoBuzon } from '../src/lib/voucherMatch.js';
const B = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2/cr168_reportedegastoses';
const token = await getAccessToken();
const h = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' };
const { data } = await axios.get(`${B}?$select=cr168_reportedegastosid,cr168_numerodecomprobante,cr168_detalle,cr168_nombrereporte,cr168_fecha_desembolso,cr168_banco_desembolso,cr168_monto_desembolso,cr168_voucher_desembolso_previewid&$filter=cr168_fecha_desembolso ne null or cr168_banco_desembolso ne null or cr168_voucher_desembolso_previewid ne null`, { headers: h });
const buzon = data.value.filter(esGastoBuzon);
fs.writeFileSync('backups/backfill-desembolsos/buzon-antes-de-limpiar.json', JSON.stringify(buzon, null, 2));
let n = 0;
for (const g of buzon) {
  const id = g.cr168_reportedegastosid;
  await axios.patch(`${B}(${id})`, { cr168_fecha_desembolso: null, cr168_banco_desembolso: null, cr168_monto_desembolso: null }, { headers: { ...h, 'If-Match': '*' } });
  if (g.cr168_voucher_desembolso_previewid) await axios.delete(`${B}(${id})/cr168_voucher_desembolso_preview`, { headers: h });
  n++;
}
console.log(`Limpiados ${n} gastos del buzón.`);
const { data: chk } = await axios.get(`${B}?$select=cr168_reportedegastosid,cr168_detalle,cr168_nombrereporte,cr168_fecha_desembolso,cr168_voucher_desembolso_previewid&$filter=cr168_fecha_desembolso ne null or cr168_voucher_desembolso_previewid ne null`, { headers: h });
console.log('Con datos nuevos ahora:', chk.value.length, '| de buzón entre ellos:', chk.value.filter(esGastoBuzon).length);
