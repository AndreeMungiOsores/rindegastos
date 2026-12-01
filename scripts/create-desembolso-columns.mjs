// Crea en cr168_reportedegastos las columnas que usa el módulo "Desembolsos" del app de Power Apps.
// Es idempotente: si la columna ya existe, la omite.
import dotenv from 'dotenv'; dotenv.config();
import axios from 'axios';
import { getAccessToken } from '../src/lib/tokenManager.js';

const BASE = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2';
const ENT = "EntityDefinitions(LogicalName='cr168_reportedegastos')/Attributes";
const label = (text, lcid) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.Label', LocalizedLabels: [{ '@odata.type': 'Microsoft.Dynamics.CRM.LocalizedLabel', Label: text, LanguageCode: lcid }] });
const common = (schema, nombre, desc, lcid) => ({ SchemaName: schema, DisplayName: label(nombre, lcid), Description: label(desc, lcid), RequiredLevel: { Value: 'None' } });

const COLUMNAS = (lcid) => [
  { ...common('cr168_fecha_desembolso', 'Fecha de desembolso', 'Fecha en que se ejecutó la transferencia, según el voucher.', lcid),
    '@odata.type': 'Microsoft.Dynamics.CRM.DateTimeAttributeMetadata', AttributeType: 'DateTime', AttributeTypeName: { Value: 'DateTimeType' },
    Format: 'DateOnly', DateTimeBehavior: { Value: 'DateOnly' } },
  { ...common('cr168_banco_desembolso', 'Banco del desembolso', 'Banco de la transferencia (BBVA, BCP, Interbank).', lcid),
    '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata', AttributeType: 'String', AttributeTypeName: { Value: 'StringType' },
    MaxLength: 50, FormatName: { Value: 'Text' } },
  { ...common('cr168_voucher_desembolso_preview', 'Vista previa del voucher', 'Primera página del voucher convertida a imagen, para mostrarla en el app.', lcid),
    '@odata.type': 'Microsoft.Dynamics.CRM.ImageAttributeMetadata', AttributeType: 'Virtual', AttributeTypeName: { Value: 'ImageType' },
    CanStoreFullImage: true, IsPrimaryImage: false, MaxSizeInKB: 10240 },
  { ...common('cr168_monto_desembolso', 'Monto del desembolso', 'Importe total de la transferencia que figura en el voucher.', lcid),
    '@odata.type': 'Microsoft.Dynamics.CRM.DecimalAttributeMetadata', AttributeType: 'Decimal', AttributeTypeName: { Value: 'DecimalType' },
    Precision: 2, MinValue: -100000000000, MaxValue: 100000000000 },
];

const token = await getAccessToken();
const h = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' };
const { data } = await axios.get(`${BASE}/${ENT}?$select=LogicalName`, { headers: h });
const existentes = new Set(data.value.map(a => a.LogicalName));

for (const lcid of [3082, 1033]) {
  let idiomaInvalido = false;
  for (const col of COLUMNAS(lcid)) {
    const logical = col.SchemaName.toLowerCase();
    if (existentes.has(logical)) { console.log('YA EXISTE', logical); continue; }
    try {
      await axios.post(`${BASE}/${ENT}`, col, { headers: h });
      existentes.add(logical);
      console.log('CREADA', logical, `(idioma ${lcid})`);
    } catch (e) {
      const msg = e.response?.data?.error?.message || e.message;
      console.log('ERROR', logical, e.response?.status, String(msg).slice(0, 300));
      if (/language|LanguageCode|1033|3082/i.test(msg)) { idiomaInvalido = true; break; }
      if (e.response?.status === 403 || e.response?.status === 401) process.exit(2);
    }
  }
  if (!idiomaInvalido) break;
}
const { data: fin } = await axios.get(`${BASE}/${ENT}?$select=LogicalName,AttributeType`, { headers: h });
console.log('\nVerificación:', fin.value.filter(a => /desembolso_(preview)|fecha_desembolso|banco_desembolso|monto_desembolso/.test(a.LogicalName)).map(a => `${a.LogicalName}:${a.AttributeType}`).join(', '));
