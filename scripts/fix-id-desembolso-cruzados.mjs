// Corrige el N° de operación de gastos que lo heredaron de otro voucher con el mismo nombre de archivo.
// Verificado leyendo el PDF adjunto a cada gasto (N° de operación, importe y beneficiario).
import dotenv from 'dotenv'; dotenv.config();
import axios from 'axios';
import fs from 'fs';
import { getAccessToken } from '../src/lib/tokenManager.js';

const B = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2/cr168_reportedegastoses';
const FIX = [
  { id: 'f9edd938-c4a7-f111-aaac-7ced8da8c473', comp: 'FB03-00000933 (Gonzalo, S/ 44.50)', de: '000003298', a: '000000440' },
  { id: '12f5ee7b-daa7-f111-aaac-7ced8da8c473', comp: 'F201-00064919 (Adrián, S/ 77.00)', de: '000000289', a: '000003642' },
  { id: 'b67e5200-17b1-f111-aaac-7ced8da8c473', comp: 'FPY2-00001650 (Gonzalo, S/ 30.90)', de: '000003446', a: '000000474' },
];
const token = await getAccessToken();
const h = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' };
fs.mkdirSync('backups/voucher-cruzados', { recursive: true });
const respaldo = [];
for (const f of FIX) {
  const { data } = await axios.get(`${B}(${f.id})?$select=cr168_id_desembolso,cr168_numerodecomprobante`, { headers: h });
  if (data.cr168_id_desembolso !== f.de) { console.log(`OMITIDO ${f.comp}: tiene "${data.cr168_id_desembolso}", se esperaba "${f.de}"`); continue; }
  respaldo.push({ id: f.id, comprobante: data.cr168_numerodecomprobante, antes: data.cr168_id_desembolso, despues: f.a });
  await axios.patch(`${B}(${f.id})`, { cr168_id_desembolso: f.a }, { headers: { ...h, 'If-Match': '*' } });
  const { data: chk } = await axios.get(`${B}(${f.id})?$select=cr168_id_desembolso,cr168_estado`, { headers: h });
  console.log(`OK ${f.comp}: ${f.de} -> ${chk.cr168_id_desembolso} (estado ${chk.cr168_estado})`);
}
fs.writeFileSync('backups/voucher-cruzados/cambios.json', JSON.stringify(respaldo, null, 2));
