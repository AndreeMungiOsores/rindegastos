// Corrige 6 gastos que heredaron el N° de operación de otro voucher con el mismo nombre de archivo.
// Verificado: cada voucher adjunto dice el N° nuevo y su importe es la suma exacta de los gastos.
import dotenv from 'dotenv'; dotenv.config();
import axios from 'axios';
import fs from 'fs';
import { getAccessToken } from '../src/lib/tokenManager.js';
const B = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2/cr168_reportedegastoses';
const FIX = [
  ['3ff77104-7875-f111-ab0e-7ced8da84f72', '0016811', '00168118'],
  ['51a5bdfa-e3a7-f111-aaac-7ced8da8c473', '000003345', '000003668'],
  ['c8c388d3-5ba9-f111-aaac-7ced8da8c473', '000003345', '000003668'],
  ['bd373b0c-d7aa-f111-aaac-7ced8da8c473', '000003345', '000003668'],
  ['8ba42a39-a6ac-f111-aaac-7ced8da8c473', '000003418', '000003704'],
  ['56bab49b-a6ac-f111-aaac-7ced8da8c473', '000003418', '000003704'],
];
const token = await getAccessToken();
const h = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' };
const resp = [];
for (const [id, de, a] of FIX) {
  const { data } = await axios.get(`${B}(${id})?$select=cr168_id_desembolso,cr168_numerodecomprobante,cr168_vendedor,cr168_estado`, { headers: h });
  if (data.cr168_id_desembolso !== de) { console.log(`OMITIDO ${data.cr168_numerodecomprobante}: tiene "${data.cr168_id_desembolso}", se esperaba "${de}"`); continue; }
  resp.push({ id, comprobante: data.cr168_numerodecomprobante, antes: de, despues: a });
  await axios.patch(`${B}(${id})`, { cr168_id_desembolso: a }, { headers: { ...h, 'If-Match': '*' } });
  console.log(`OK ${data.cr168_vendedor.split(' ')[0]} ${data.cr168_numerodecomprobante}: ${de} -> ${a}`);
}
fs.writeFileSync('backups/voucher-cruzados/cambios-2.json', JSON.stringify(resp, null, 2));
