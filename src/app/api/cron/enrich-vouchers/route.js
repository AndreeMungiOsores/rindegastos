export const dynamic = 'force-dynamic';
export const maxDuration = 60;
import { NextResponse } from 'next/server';
import axios from 'axios';
import crypto from 'crypto';
import { voucherEsDelGasto } from '../../../../lib/voucherMatch.js';
import { getAccessToken } from '../../../../lib/tokenManager.js';
import { guardarDatosDesembolso, analizarVoucher } from '../../../../lib/voucherDesembolso.js';

const DATAVERSE_BASE_URL = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2';

export async function GET(request) {
  return await handleEnrichVouchers(request);
}

export async function POST(request) {
  return await handleEnrichVouchers(request);
}

async function downloadVoucher(expenseId, token) {
  const url = `${DATAVERSE_BASE_URL}/cr168_reportedegastoses(${expenseId})/cr168_voucher_desembolso/$value`;
  const res = await axios.get(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream' },
    responseType: 'arraybuffer',
    timeout: 30000
  });
  return Buffer.from(res.data);
}

async function handleEnrichVouchers(request) {
  const startTime = Date.now();
  console.log('[EnrichVouchersCron] Iniciando revisión de vouchers de desembolso pendientes...');

  try {
    let targetId = null;
    if (request) {
      try {
        const { searchParams } = new URL(request.url);
        targetId = searchParams.get('id');
        if (!targetId && request.method === 'POST') {
          try {
            const body = await request.clone().json();
            if (body && body.id) targetId = body.id;
          } catch (_) {}
        }
      } catch (_) {}
    }

    const token = await getAccessToken();

    // 1. Consultar gastos con voucher que aún NO tienen cr168_id_desembolso
    const campos = [
      'cr168_reportedegastosid',
      'cr168_vendedor',
      'cr168_montototalincluyendoigv',
      'cr168_voucher_desembolso_name',
      'cr168_id_desembolso',
      'cr168_estado',
      'cr168_detalle',
      'cr168_nombrereporte',
      'cr168_nombredelcomercio'
    ].join(',');

    let allRecords = [];
    if (targetId) {
      try {
        const singleRes = await axios.get(`${DATAVERSE_BASE_URL}/cr168_reportedegastoses(${targetId})?$select=${campos}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json'
          }
        });
        if (singleRes.data) {
          allRecords = [singleRes.data];
        }
      } catch (singleErr) {
        console.warn(`[EnrichVouchersCron] No se pudo obtener gasto puntual ${targetId}:`, singleErr.message);
      }
    } else {
      const queryUrl = `${DATAVERSE_BASE_URL}/cr168_reportedegastoses?%24select=${campos}&%24filter=cr168_voucher_desembolso_name ne null and cr168_id_desembolso eq null&%24top=50`;
      const listRes = await axios.get(queryUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'OData-MaxVersion': '4.0',
          'OData-Version': '4.0'
        }
      });
      allRecords = listRes.data?.value || [];
    }

    // Identificar comprobantes bancarios válidos para extraer ID desembolso
    const pending = allRecords.filter(g => {
      if (targetId) {
        return !!g.cr168_voucher_desembolso_name;
      }

      const fn = (g.cr168_voucher_desembolso_name || '').toLowerCase();
      const isBuzon = (g.cr168_detalle && g.cr168_detalle.includes('[Factura Correo]')) ||
                      (g.cr168_nombrereporte && g.cr168_nombrereporte.startsWith('[Factura]'));

      // Para gastos de rendiciones normales de vendedores, todo archivo en voucher_desembolso es un voucher bancario
      if (!isBuzon) return true;

      // Para facturas del buzón de proveedores:
      // Procesar si está marcado como Desembolsado (553050002) o tiene nombre de comprobante bancario
      const isDesembolsado = parseInt(g.cr168_estado, 10) === 553050002;
      const isBankFile = /bbva|bcp|interbank|scotiabank|operaci[oó]n|transferencia|voucher|constancia|consulta_de_operaciones|pago/i.test(fn);
      const isStrictFacturaSunat = /^[0-9]{11}-[0-9]{2}-[a-z0-9]+-[0-9]+\.pdf$/i.test(fn) ||
                                   /^pdf-doc-[a-z0-9]+-[0-9]+/i.test(fn) ||
                                   /^factura/i.test(fn);

      return (isDesembolsado || isBankFile) && (!isStrictFacturaSunat || isBankFile);
    });

    if (pending.length === 0) {
      return NextResponse.json({
        success: true,
        message: 'No hay nuevos vouchers de desembolso pendientes de procesar.',
        processedCount: 0,
        executionTimeMs: Date.now() - startTime
      });
    }

    console.log(`[EnrichVouchersCron] Se encontraron ${pending.length} voucher(s) pendiente(s).`);

    // Procesar hasta 5 comprobantes por invocación
    const batchToProcess = pending.slice(0, targetId ? 1 : 5);
    // Se identifica el voucher por el CONTENIDO del archivo, no por su nombre: los PDF del banco se llaman igual
    // ("_BBVA__consulta_de_operaciones__7_.pdf") aunque sean operaciones distintas de personas distintas.
    const voucherCache = new Map(); // huella del archivo -> metadatos leídos
    const procesados = new Set();   // gastos ya actualizados como "hermanos" en esta corrida
    const huellaDe = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const exitosos = [];
    const omitidos = [];
    const revisar = []; // vouchers cuyo beneficiario no coincide con el colaborador del gasto
    const errores = [];

    for (const item of batchToProcess) {
      const id = item.cr168_reportedegastosid;
      const vName = item.cr168_voucher_desembolso_name;
      if (procesados.has(id)) continue;

      console.log(`[EnrichVouchersCron] Procesando gasto ${id} | Vendedor: ${item.cr168_vendedor} | Voucher: ${vName}`);

      try {
        const buffer = await downloadVoucher(id, token);
        const huella = huellaDe(buffer);
        let analisis;
        if (voucherCache.has(huella)) {
          console.log(`[EnrichVouchersCron] ⚡ Reutilizando lectura de un voucher idéntico ("${vName}")`);
          analisis = voucherCache.get(huella);
        } else {
          analisis = await analizarVoucher(buffer, vName); // metadatos + vista previa, una sola vez por archivo
          voucherCache.set(huella, analisis);
        }
        const extracted = analisis.extracted;

        const rawId = extracted?.id_desembolso;
        const isInvalid = !rawId || rawId === 'null' || rawId === 'undefined' || String(rawId).trim() === '';

        if (isInvalid) {
          console.warn(`[EnrichVouchersCron] ⚠️ Sin ID de operación válido en ${vName}. Banco: ${extracted?.banco}`);
          omitidos.push({ id, voucher: vName, banco: extracted?.banco });
        } else if (!voucherEsDelGasto(item, extracted?.beneficiario)) {
          // El voucher es de otra persona: no se escribe el N° (finanzas lo revisa o lo ingresa a mano).
          console.warn(`[EnrichVouchersCron] ⚠️ El beneficiario del voucher "${extracted.beneficiario}" no coincide con "${item.cr168_vendedor}"; no se escribe la operación ${rawId}.`);
          revisar.push({ id, voucher: vName, vendedor: item.cr168_vendedor, beneficiario: extracted.beneficiario, id_desembolso: String(rawId).trim() });
        } else {
          const idDesembolsoFinal = String(rawId).trim();
          console.log(`[EnrichVouchersCron] ✅ Banco: ${extracted.banco} | ID: ${idDesembolsoFinal} (${extracted.campo_origen})`);

          // ID de operación + fecha, banco, monto y vista previa del voucher (los usa el módulo "Desembolsos" del app)
          const { faltantes } = await guardarDatosDesembolso(id, analisis, { cr168_id_desembolso: idDesembolsoFinal }, item);
          exitosos.push({ id, voucher: vName, banco: extracted.banco, id_desembolso: idDesembolsoFinal });
          if (faltantes.length > 0) revisar.push({ id, voucher: vName, motivo: `No se pudo leer: ${faltantes.join(', ')}` });

          // Si otros gastos pendientes tienen exactamente el mismo archivo (mismo nombre Y mismo contenido), se actualizan de inmediato.
          // Con el mismo nombre pero otro contenido es otra operación: se deja para que se lea por separado.
          const siblings = pending.filter(p => p.cr168_reportedegastosid !== id && p.cr168_voucher_desembolso_name === vName);
          for (const sib of siblings) {
            try {
              const sibBuffer = await downloadVoucher(sib.cr168_reportedegastosid, token);
              if (huellaDe(sibBuffer) !== huella) {
                console.log(`[EnrichVouchersCron] Gasto ${sib.cr168_reportedegastosid} tiene un voucher con el mismo nombre pero distinto contenido; se procesa aparte.`);
                continue;
              }
              if (!voucherEsDelGasto(sib, extracted?.beneficiario)) {
                console.warn(`[EnrichVouchersCron] ⚠️ Gasto ${sib.cr168_reportedegastosid} (${sib.cr168_vendedor}) comparte el archivo pero el beneficiario es "${extracted.beneficiario}"; no se escribe.`);
                revisar.push({ id: sib.cr168_reportedegastosid, voucher: vName, vendedor: sib.cr168_vendedor, beneficiario: extracted.beneficiario, id_desembolso: idDesembolsoFinal });
                continue;
              }
              const { faltantes: faltantesSib } = await guardarDatosDesembolso(sib.cr168_reportedegastosid, analisis, { cr168_id_desembolso: idDesembolsoFinal }, sib);
              if (faltantesSib.length > 0) revisar.push({ id: sib.cr168_reportedegastosid, voucher: vName, motivo: `No se pudo leer: ${faltantesSib.join(', ')}` });
              procesados.add(sib.cr168_reportedegastosid);
              exitosos.push({ id: sib.cr168_reportedegastosid, voucher: vName, banco: extracted.banco, id_desembolso: idDesembolsoFinal, parent: id });
              console.log(`[EnrichVouchersCron] ⚡ Gasto hermano ${sib.cr168_reportedegastosid} actualizado automáticamente con el mismo ID.`);
            } catch (sibErr) {
              console.warn(`[EnrichVouchersCron] Error actualizando gasto hermano ${sib.cr168_reportedegastosid}:`, sibErr.message);
            }
          }
        }
      } catch (err) {
        console.error(`[EnrichVouchersCron] ❌ Error procesando gasto ${id}:`, err.message);
        errores.push({ id, voucher: vName, error: err.message });
      }
    }

    return NextResponse.json({
      success: true,
      processedCount: exitosos.length,
      skippedCount: omitidos.length,
      reviewCount: revisar.length,
      errorCount: errores.length,
      hasMore: pending.length > batchToProcess.length,
      remainingCount: Math.max(0, pending.length - batchToProcess.length),
      exitosos,
      omitidos,
      revisar,
      errores,
      executionTimeMs: Date.now() - startTime
    });

  } catch (error) {
    console.error('[EnrichVouchersCron] Error general en el proceso:', error.message);
    return NextResponse.json({
      success: false,
      error: error.message,
      executionTimeMs: Date.now() - startTime
    }, { status: 500 });
  }
}
