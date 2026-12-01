// Relleno retroactivo de los datos del desembolso (módulo "Desembolsos" del app de Power Apps).
//
// Recorre los gastos desembolsados que ya tienen voucher y N° de operación, lee cada voucher UNA sola vez (se identifica por la
// huella de su contenido, no por su nombre) y copia fecha, banco, monto y vista previa a todos los gastos de ese voucher.
//
//   node scripts/backfill-desembolsos.mjs            -> PRUEBA: lee y reporta, no escribe nada en Dataverse
//   node scripts/backfill-desembolsos.mjs --apply    -> escribe en Dataverse
//
// El buzón de proveedores NO entra: se excluyen sus facturas.
// Reglas: si el beneficiario del voucher no es el colaborador del gasto, no se escribe nada en ese gasto. Si no se puede leer la
// fecha o el banco, la columna queda vacía y el gasto va al reporte. Nunca se pisa el N° de operación ya registrado.
// El resultado de cada lectura se guarda en backups/backfill-desembolsos/cache.json, así la prueba y la corrida real no leen dos veces.
import dotenv from 'dotenv'; dotenv.config();
import axios from 'axios';
import fs from 'fs';
import { getAccessToken } from '../src/lib/tokenManager.js';
import { huellaVoucher, construirCamposDesembolso, renderizarPreview, leerMetadatosVerificados } from '../src/lib/voucherDesembolso.js';
import { voucherEsDelGasto, esGastoBuzon } from '../src/lib/voucherMatch.js';
import { updateExpense, uploadFileToExpense } from '../src/lib/dataverseClient.js';

const APPLY = process.argv.includes('--apply');
const BASE = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2/cr168_reportedegastoses';
const DIR = 'backups/backfill-desembolsos';
fs.mkdirSync(DIR, { recursive: true });
const CACHE_FILE = `${DIR}/cache.json`;
const cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {};

const token = await getAccessToken();
const auth = { Authorization: `Bearer ${token}` };

// 1) Gastos desembolsados con voucher y N° de operación
const SEL = 'cr168_reportedegastosid,cr168_vendedor,cr168_numerodecomprobante,cr168_montototalincluyendoigv,cr168_id_desembolso,cr168_voucher_desembolso_name,cr168_fecha_desembolso,cr168_banco_desembolso,cr168_monto_desembolso,cr168_voucher_desembolso_previewid,cr168_estado,cr168_detalle,cr168_nombrereporte,cr168_nombredelcomercio';
let url = `${BASE}?$select=${SEL}&$filter=(cr168_estado eq 553050001 or cr168_estado eq 553050002) and cr168_voucher_desembolso_name ne null&$top=5000`;
let gastos = [];
while (url) {
  const { data } = await axios.get(url, { headers: { ...auth, Accept: 'application/json', Prefer: 'odata.maxpagesize=5000' } });
  gastos = gastos.concat(data.value);
  url = data['@odata.nextLink'] || null;
}
const sinId = gastos.filter(g => !g.cr168_id_desembolso);
gastos = gastos.filter(g => g.cr168_id_desembolso);
const antesBuzon = gastos.length;
gastos = gastos.filter(g => !esGastoBuzon(g)); // el buzón de proveedores no entra al módulo Desembolsos
console.log(`Facturas del buzón excluidas: ${antesBuzon - gastos.length}`);
console.log(`Gastos desembolsados con voucher: ${gastos.length + sinId.length} (${gastos.length} con N° de operación, ${sinId.length} sin él)`);

// 2) Descargar cada voucher y agrupar por huella del contenido
const buffers = new Map(); // huella -> { buffer, nombre }
const grupos = new Map();  // huella -> gastos
const errores = [];
async function descargar(g) {
  try {
    const r = await axios.get(`${BASE}(${g.cr168_reportedegastosid})/cr168_voucher_desembolso/$value`, { headers: auth, responseType: 'arraybuffer', timeout: 60000 });
    const buffer = Buffer.from(r.data);
    const h = huellaVoucher(buffer);
    if (!buffers.has(h)) buffers.set(h, { buffer, nombre: g.cr168_voucher_desembolso_name });
    (grupos.get(h) || grupos.set(h, []).get(h)).push(g);
  } catch (e) {
    errores.push({ id: g.cr168_reportedegastosid, comprobante: g.cr168_numerodecomprobante, motivo: `No se pudo descargar el voucher: ${e.message}` });
  }
}
async function conConcurrencia(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}
await conConcurrencia(gastos, 6, descargar);
console.log(`Vouchers distintos (por contenido): ${grupos.size}`);

// 3) Leer cada voucher una sola vez
const lecturaFallida = [];
await conConcurrencia([...grupos.keys()], 3, async (h) => {
  if (cache[h]) return;
  const { buffer, nombre } = buffers.get(h);
  try {
    cache[h] = await leerMetadatosVerificados(buffer, nombre);
  } catch (e) {
    lecturaFallida.push({ huella: h, voucher: nombre, motivo: e.message });
  }
});
fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));

// 4) Armar el resultado por gasto (y escribir si --apply)
const reporte = { modo: APPLY ? 'APLICADO' : 'PRUEBA', completados: [], yaCompletos: [], faltantes: [], beneficiarioNoCoincide: [], operacionDistinta: [], sinNumeroDeOperacion: sinId.map(g => ({ id: g.cr168_reportedegastosid, vendedor: g.cr168_vendedor, comprobante: g.cr168_numerodecomprobante, voucher: g.cr168_voucher_desembolso_name })), errores: [...errores, ...lecturaFallida] };
const resumenVouchers = [];

for (const [h, lote] of grupos) {
  const extracted = cache[h];
  if (!extracted) continue;
  const { campos, faltantes } = construirCamposDesembolso(extracted);
  const nombre = buffers.get(h).nombre;
  resumenVouchers.push({ voucher: nombre, op: extracted.id_desembolso, banco: extracted.banco, fecha: extracted.fecha, monto: extracted.monto, beneficiario: extracted.beneficiario, gastos: lote.length });
  let preview = null; // se genera solo si hace falta escribir
  for (const g of lote) {
    const id = g.cr168_reportedegastosid;
    const base = { id, vendedor: g.cr168_vendedor, comprobante: g.cr168_numerodecomprobante, op: g.cr168_id_desembolso, voucher: nombre };

    if (!voucherEsDelGasto(g, extracted.beneficiario)) {
      reporte.beneficiarioNoCoincide.push({ ...base, beneficiario: extracted.beneficiario });
      continue;
    }
    // El voucher que se leyó debe ser el de la operación registrada; si no, hay que revisarlo con Finanzas
    if (extracted.id_desembolso && String(extracted.id_desembolso).trim() !== String(g.cr168_id_desembolso).trim()) {
      reporte.operacionDistinta.push({ ...base, operacionEnVoucher: extracted.id_desembolso });
      continue;
    }
    const completo = g.cr168_fecha_desembolso && g.cr168_banco_desembolso && g.cr168_voucher_desembolso_previewid;
    if (completo) { reporte.yaCompletos.push(base); continue; }

    const faltaGasto = [...faltantes];
    if (APPLY) {
      try {
        if (Object.keys(campos).length) await updateExpense(id, campos);
        if (!g.cr168_voucher_desembolso_previewid) {
          preview ??= await renderizarPreview(buffers.get(h).buffer, nombre);
          if (preview) await uploadFileToExpense(id, preview, `voucher_${id.slice(0, 8)}.jpg`, 'cr168_voucher_desembolso_preview');
          else faltaGasto.push('preview');
        }
      } catch (e) {
        reporte.errores.push({ ...base, motivo: `Error al escribir: ${e.message}` });
        continue;
      }
    }
    if (faltaGasto.length) reporte.faltantes.push({ ...base, faltan: faltaGasto });
    else reporte.completados.push({ ...base, fecha: campos.cr168_fecha_desembolso, banco: campos.cr168_banco_desembolso, monto: campos.cr168_monto_desembolso });
  }
}

const archivo = `${DIR}/reporte-${APPLY ? 'aplicado' : 'prueba'}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
fs.writeFileSync(archivo, JSON.stringify({ ...reporte, vouchers: resumenVouchers }, null, 2));
console.log(`\n=== ${reporte.modo} ===`);
console.log(`Completados:                         ${reporte.completados.length}`);
console.log(`Ya estaban completos:                ${reporte.yaCompletos.length}`);
console.log(`Con datos faltantes (revisar):       ${reporte.faltantes.length}`);
console.log(`Beneficiario no coincide (revisar):  ${reporte.beneficiarioNoCoincide.length}`);
console.log(`Operación del voucher distinta:      ${reporte.operacionDistinta.length}`);
console.log(`Desembolsados con voucher sin N° op: ${reporte.sinNumeroDeOperacion.length}`);
console.log(`Errores:                             ${reporte.errores.length}`);
console.log(`Reporte: ${archivo}`);
