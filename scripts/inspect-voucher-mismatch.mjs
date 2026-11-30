// Solo lectura: revisa los gastos ligados a operaciones de desembolso con posibles cruces entre colaboradores
import dotenv from 'dotenv';
dotenv.config();
import axios from 'axios';
import { getAccessToken } from '../src/lib/tokenManager.js';

const BASE = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2/cr168_reportedegastoses';
const OPS = ['000003298', '000000440', '000000289', '000003642', '000003446', '000000474', '02023845'];
const SEL = ['cr168_reportedegastosid','cr168_vendedor','cr168_numerodecomprobante','cr168_montototalincluyendoigv','cr168_fechadelgasto','cr168_estado','cr168_id_desembolso','cr168_voucher_desembolso_name','modifiedon'].join(',');

const token = await getAccessToken();
const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
for (const op of OPS) {
  const url = `${BASE}?$select=${SEL}&$filter=contains(cr168_id_desembolso,'${op}')&$top=200`;
  const { data } = await axios.get(url, { headers });
  const rows = data.value || [];
  const porVend = {};
  for (const r of rows) {
    const k = r.cr168_vendedor || 'Sin vendedor';
    (porVend[k] ||= []).push(r);
  }
  console.log(`\n=== Op ${op}: ${rows.length} gastos ===`);
  for (const [v, rs] of Object.entries(porVend)) {
    const tot = rs.reduce((s, r) => s + Number(r.cr168_montototalincluyendoigv || 0), 0);
    console.log(` ${v}: ${rs.length} gastos, S/ ${tot.toFixed(2)}`);
    if (rs.length <= 6) rs.forEach(r => console.log(`    ${r.cr168_numerodecomprobante} | S/ ${r.cr168_montototalincluyendoigv} | gasto ${String(r.cr168_fechadelgasto).slice(0,10)} | id_desemb=${r.cr168_id_desembolso} | voucher=${r.cr168_voucher_desembolso_name} | ${r.cr168_reportedegastosid}`));
  }
}
