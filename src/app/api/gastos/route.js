import { NextResponse } from 'next/server';
import { getExpenses, updateExpense, getExpense, uploadFileToExpense, fetchExpenseBinary } from '../../../lib/dataverseClient.js';
import { tipoDeConstanciaEnPdf } from '../../../lib/constanciaPago.js';
import { sendEmail } from '../../../lib/graphClient.js';
import { analizarVoucher, guardarDatosDesembolso } from '../../../lib/voucherDesembolso.js';
import { voucherEsDelGasto, esGastoBuzon } from '../../../lib/voucherMatch.js';
import { optimizePdfBuffer } from '../../../lib/pdfOptimizer.js';
import { getSupabaseAdmin } from '../../../lib/supabaseClient.js';
import { normalizeExpenseChoices } from '../../../lib/dataverseChoiceResolver.js';
import { isLowConfidence } from '../../../lib/iaAmountAlert.js';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET() {
  try {
    const expenses = await getExpenses();
    const normalizedExpenses = Array.isArray(expenses) ? expenses.map(normalizeExpenseChoices) : [];
    return NextResponse.json(normalizedExpenses);
  } catch (error) {
    console.error('Error in GET /api/gastos:', error);
    return NextResponse.json(
      { error: 'Error al obtener los gastos de Dataverse', details: error.message },
      { status: 500 }
    );
  }
}

/**
 * Sube el voucher bancario a cr168_voucher_desembolso asegurando que la factura PDF
 * previa del buzón se resguarde en cr168_voucher_propina si aún residía en voucher_desembolso.
 */
async function uploadVoucherSafely(expenseId, voucherBuffer, voucherName, knownExpense = null) {
  try {
    let exp = knownExpense;
    if (!exp) {
      try {
        exp = await getExpense(expenseId);
      } catch (e) {
        console.warn(`[uploadVoucherSafely] No se pudo obtener gasto ${expenseId}:`, e.message);
      }
    }

    const isBuzon = Boolean(
      exp && (
        (exp.cr168_detalle && exp.cr168_detalle.includes('[Factura Correo]')) ||
        (exp.cr168_nombrereporte && exp.cr168_nombrereporte.startsWith('[Factura]'))
      )
    );

    if (isBuzon && exp) {
      // Si cr168_voucher_desembolso tiene la factura PDF y cr168_voucher_propina no tiene la factura aún:
      if (exp.cr168_voucher_desembolso && !exp.cr168_voucher_propina_name) {
        const invoiceBuffer = await fetchExpenseBinary(expenseId, 'cr168_voucher_desembolso');
        // Se mira el contenido: si lo que hay es un voucher de pago no se guarda como si fuera la factura
        if (invoiceBuffer && invoiceBuffer.length > 0 && !(await tipoDeConstanciaEnPdf(invoiceBuffer))) {
          console.log(`[uploadVoucherSafely] Resguardando factura previa ${exp.cr168_voucher_desembolso_name} en cr168_voucher_propina...`);
          await uploadFileToExpense(expenseId, invoiceBuffer, exp.cr168_voucher_desembolso_name, 'cr168_voucher_propina');
          console.log(`[uploadVoucherSafely] Factura previa resguardada exitosamente en cr168_voucher_propina.`);
        }
      }
    }

    // Subir el voucher de desembolso bancario a su columna correspondiente
    await uploadFileToExpense(expenseId, voucherBuffer, voucherName, 'cr168_voucher_desembolso');
  } catch (err) {
    console.error(`[uploadVoucherSafely] Error al subir voucher seguro para ${expenseId}:`, err.message);
    throw err;
  }
}

export async function PATCH(request) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    // Leer los datos del request como FormData
    const formData = await request.formData();
    
    const idsRaw = formData.get('ids');
    const cr168_estadoRaw = formData.get('cr168_estado');
    const cr168_aprobadoRaw = formData.get('cr168_aprobado');
    const cr168_nombredelcomercioRaw = formData.get('cr168_nombredelcomercio');
    const cr168_rucdelcomercioRaw = formData.get('cr168_rucdelcomercio');
    const cr168_numerodecomprobanteRaw = formData.get('cr168_numerodecomprobante');
    const cr168_montototalincluyendoigvRaw = formData.get('cr168_montototalincluyendoigv');
    const cr168_fechadelgastoRaw = formData.get('cr168_fechadelgasto');
    const cr168_monto_propinaRaw = formData.get('cr168_monto_propina');
    const cr168_empresaRaw = formData.get('cr168_empresa');
    const cr168_rucempresaRaw = formData.get('cr168_rucempresa');
    const cr168_id_desembolsoRaw = formData.get('cr168_id_desembolso');
    const voucherFile = formData.get('voucher'); // Archivo de tipo File o null
    const voucherStoragePath = formData.get('voucherStoragePath');
    const voucherNameParam = formData.get('voucherName');

    // Procesar campos comunes
    const cr168_estado = cr168_estadoRaw ? parseInt(cr168_estadoRaw, 10) : undefined;
    const cr168_aprobado = cr168_aprobadoRaw !== null ? (cr168_aprobadoRaw === 'true') : undefined;

    // Procesar el voucher si viene adjunto directamente o vía Supabase Storage
    let attachments = [];
    let voucherBuffer = null;
    let voucherName = '';
    
    if (voucherFile && voucherFile.size > 0) {
      voucherName = voucherFile.name;
      const arrayBuffer = await voucherFile.arrayBuffer();
      voucherBuffer = Buffer.from(arrayBuffer);
    } else if (voucherStoragePath) {
      voucherName = voucherNameParam || 'comprobante_desembolso.pdf';
      try {
        console.log(`[API PATCH] Descargando comprobante de gran tamaño desde Supabase (${voucherStoragePath})...`);
        const supabase = getSupabaseAdmin();
        const { data: fileData, error: downloadError } = await supabase.storage
          .from('panel-rindegastos-vouchers')
          .download(voucherStoragePath);

        if (downloadError) throw downloadError;
        const arrayBuffer = await fileData.arrayBuffer();
        voucherBuffer = Buffer.from(arrayBuffer);
        console.log(`[API PATCH] Voucher descargado exitosamente de Supabase (${(voucherBuffer.length / 1024 / 1024).toFixed(2)} MB).`);

        // Limpieza asíncrona del archivo temporal en Supabase
        supabase.storage.from('panel-rindegastos-vouchers').remove([voucherStoragePath]).catch(() => {});
      } catch (sErr) {
        console.error('[API PATCH] Error al descargar voucher de Supabase:', sErr.message);
      }
    }

    // Si es un archivo PDF, optimizarlo automáticamente si contiene mapas de bits pesados
    if (voucherBuffer && voucherName.toLowerCase().endsWith('.pdf')) {
      voucherBuffer = await optimizePdfBuffer(voucherBuffer, voucherName);
    }

    // Adjuntar al correo solo si es <= 3 MB (límite de Microsoft Graph API para adjuntos simples)
    if (voucherBuffer) {
      if (voucherBuffer.length <= 3 * 1024 * 1024) {
        const base64Content = voucherBuffer.toString('base64');
        attachments.push({
          '@odata.type': '#microsoft.graph.fileAttachment',
          name: voucherName,
          contentType: voucherFile?.type || 'application/pdf',
          contentBytes: base64Content
        });
      } else {
        console.warn(`[API PATCH] Comprobante optimizado (${(voucherBuffer.length / 1024 / 1024).toFixed(2)} MB) supera 3 MB. Se omite como adjunto inline para evitar fallo en Graph API.`);
      }
    }

    // --- CASO 1: ACTUALIZACIÓN MASIVA (DESEMBOLSO GRUPAL) ---
    if (!id && idsRaw) {
      const ids = JSON.parse(idsRaw);

      if (!Array.isArray(ids) || ids.length === 0) {
        return NextResponse.json({ error: 'Lista de ids vacía o inválida' }, { status: 400 });
      }

      console.log(`[API PATCH] Iniciando actualización masiva para ${ids.length} registros...`);

      // Si se adjunta un voucher en lote, leerlo UNA sola vez con IA: ID de operación, fecha, banco, monto y vista previa
      let autoIdDesembolso = null;
      let analisis = null;
      if (voucherBuffer) {
        try {
          analisis = await analizarVoucher(voucherBuffer, voucherName);
          const extracted = analisis.extracted;
          if (extracted?.id_desembolso) {
            autoIdDesembolso = extracted.id_desembolso;
            console.log(`[API PATCH Masivo] ID Desembolso auto-extraído para lote: ${autoIdDesembolso} (${extracted.banco})`);
          }
        } catch (aiErr) {
          console.warn(`[API PATCH Masivo] No se pudo auto-extraer ID de desembolso: ${aiErr.message}`);
        }
      }

      // Resolver ID de Desembolso: prioridad al manual si el usuario lo ingresó, luego al auto-extraído por IA
      const resolvedIdDesembolso = (cr168_id_desembolsoRaw && String(cr168_id_desembolsoRaw).trim())
        || autoIdDesembolso
        || null;

      // 1. Actualizar secuencialmente cada gasto en Dataverse y subir voucher si existe
      const revisar = []; // gastos que quedaron sin completar o cuyo voucher no es de ese colaborador
      for (const expenseId of ids) {
        const updateData = {};
        if (cr168_estado !== undefined) updateData.cr168_estado = cr168_estado;
        if (cr168_aprobado !== undefined) updateData.cr168_aprobado = cr168_aprobado;

        // El voucher debe ser del colaborador del gasto: si el beneficiario no coincide, no se escribe nada de lo leído por la IA
        let datosPermitidos = Boolean(analisis);
        let gasto = null;
        if (analisis) {
          try {
            gasto = await getExpense(expenseId);
            if (!voucherEsDelGasto(gasto, analisis.extracted?.beneficiario)) {
              datosPermitidos = false;
              revisar.push({ id: expenseId, vendedor: gasto?.cr168_vendedor, beneficiario: analisis.extracted?.beneficiario, motivo: 'El beneficiario del voucher no coincide con el colaborador' });
            }
          } catch (e) {
            console.warn(`[API PATCH Masivo] No se pudo verificar el beneficiario del gasto ${expenseId}: ${e.message}`);
          }
        }

        // Un ID escrito a mano manda sobre el leído por la IA
        const idFinal = (cr168_id_desembolsoRaw && String(cr168_id_desembolsoRaw).trim()) || (datosPermitidos ? autoIdDesembolso : null);
        if (idFinal) {
          updateData.cr168_id_desembolso = idFinal;
        }

        await updateExpense(expenseId, updateData);

        if (voucherBuffer) {
          try {
            await uploadVoucherSafely(expenseId, voucherBuffer, voucherName);
          } catch (uploadErr) {
            console.error(`Error al subir voucher para gasto ${expenseId}:`, uploadErr.message);
          }
        }

        // Fecha, banco, monto y vista previa del voucher (los lee el módulo "Desembolsos" del app de Power Apps)
        if (analisis && datosPermitidos) {
          try {
            const { faltantes } = await guardarDatosDesembolso(expenseId, analisis, {}, gasto);
            if (faltantes.length > 0) revisar.push({ id: expenseId, motivo: `No se pudo leer: ${faltantes.join(', ')}` });
          } catch (e) {
            console.error(`[API PATCH Masivo] Error al guardar los datos del desembolso del gasto ${expenseId}:`, e.message);
            revisar.push({ id: expenseId, motivo: `Error al guardar los datos del desembolso: ${e.message}` });
          }
        }
      }

      // 2. Si el nuevo estado es "Desembolsado" (553050001), enviar correo resumen con adjunto
      if (cr168_estado === 553050001) {
        try {
          const expensesDetails = await Promise.all(
            ids.map(async (expenseId) => {
              try {
                return await getExpense(expenseId);
              } catch (e) {
                console.error(`Error al obtener detalle de gasto ${expenseId} para correo masivo:`, e);
                return null;
              }
            })
          );

          // Las facturas del buzón de proveedores no avisan por correo: no las reportó un colaborador
          // (su "creador" es la propia aplicación y el mensaje rebotaba)
          const validDetails = expensesDetails.filter(Boolean).filter(d => !esGastoBuzon(d));

          if (validDetails.length > 0) {
            const recipientEmail = validDetails[0].createdby?.internalemailaddress;
            const vendorName = validDetails[0].cr168_vendedor || 'Colaborador';

            if (recipientEmail) {
              let tableRows = '';
              let totalAmount = 0;

              for (const detail of validDetails) {
                const commerce = detail.cr168_nombredelcomercio || 'Sin Comercio';
                const amount = detail.cr168_montototalincluyendoigv || 0;
                totalAmount += amount;

                tableRows += `
                  <tr style="border-bottom: 1px solid #cbd5e1;">
                    <td style="padding: 10px 12px; color: #1e293b; font-size: 0.95rem; font-family: sans-serif;">🏢 ${commerce}</td>
                    <td style="padding: 10px 12px; text-align: right; color: #1e293b; font-weight: bold; font-family: sans-serif; font-size: 0.95rem;">S/ ${amount.toFixed(2)}</td>
                  </tr>
                `;
              }

              const htmlBody = `
                <div style="font-family: Arial, sans-serif; color: #334155; max-width: 600px; line-height: 1.6;">
                  <p>Hola <strong>${vendorName}</strong>,</p>
                  <p>Te confirmamos que los gastos que reportaste han sido revisados y el dinero ya figura como desembolsado. Adjuntamos a este correo el comprobante de desembolso correspondiente.</p>
                  <p>Aquí tienes el resumen de la operación:</p>
                  
                  <table style="border-collapse: collapse; width: 100%; max-width: 500px; margin: 20px 0; border: 1px solid #cbd5e1; border-radius: 8px; overflow: hidden;">
                    <thead>
                      <tr style="background-color: #f1f5f9; border-bottom: 2px solid #cbd5e1;">
                        <th style="padding: 10px 12px; text-align: left; font-size: 0.9rem; color: #475569; font-family: sans-serif;">Comercio</th>
                        <th style="padding: 10px 12px; text-align: right; font-size: 0.9rem; color: #475569; font-family: sans-serif;">Monto (IGV Inc.)</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${tableRows}
                      <tr style="border-top: 2px solid #cbd5e1; font-weight: bold; background-color: #f8fafc;">
                        <td style="padding: 12px 10px; color: #1e293b; font-family: sans-serif;">💵 Monto total desembolsado</td>
                        <td style="padding: 12px 10px; text-align: right; color: #2563eb; font-size: 1.1rem; font-family: sans-serif;">S/ ${totalAmount.toFixed(2)}</td>
                      </tr>
                    </tbody>
                  </table>
                  
                  <p>Si tienes alguna duda sobre este depósito, puedes responder a este correo.</p>
                  <br>
                  <p>Saludos,<br>El equipo de Blisscorp</p>
                </div>
              `;

              await sendEmail({
                to: recipientEmail,
                subject: 'Confirmación de Desembolso de Gastos - Blisscorp',
                htmlBody,
                attachments
              });
            } else {
              console.warn('[API PATCH] No se pudo enviar el correo de desembolso masivo porque el destinatario no tiene correo configurado.');
            }
          }
        } catch (emailErr) {
          console.error('[API PATCH] Error al enviar el correo masivo de desembolso:', emailErr);
        }
      }

      return NextResponse.json({ success: true, count: ids.length, revisar });
    }

    // --- CASO 2: ACTUALIZACIÓN INDIVIDUAL (DETAIL DRAWER) ---
    if (id) {
      console.log(`[API PATCH] Actualizando registro individual ${id}...`);
      
      const updateData = {};
      if (cr168_estado !== undefined) updateData.cr168_estado = cr168_estado;
      if (cr168_aprobado !== undefined) updateData.cr168_aprobado = cr168_aprobado;
      if (cr168_nombredelcomercioRaw !== null) updateData.cr168_nombredelcomercio = cr168_nombredelcomercioRaw;
      if (cr168_rucdelcomercioRaw !== null) updateData.cr168_rucdelcomercio = cr168_rucdelcomercioRaw;
      if (cr168_numerodecomprobanteRaw !== null) updateData.cr168_numerodecomprobante = cr168_numerodecomprobanteRaw;
      if (cr168_fechadelgastoRaw !== null && cr168_fechadelgastoRaw !== '') updateData.cr168_fechadelgasto = cr168_fechadelgastoRaw;
      // Fecha de vencimiento de la factura (misma hora que guarda la sincronización del buzón)
      const fechaVencRaw = formData.get('cr168_fecha');
      if (fechaVencRaw && /^\d{4}-\d{2}-\d{2}$/.test(String(fechaVencRaw))) updateData.cr168_fecha = `${fechaVencRaw}T05:00:00Z`;
      if (cr168_montototalincluyendoigvRaw !== null && cr168_montototalincluyendoigvRaw !== '') {
        const parsedAmount = parseFloat(cr168_montototalincluyendoigvRaw);
        if (!isNaN(parsedAmount)) {
          updateData.cr168_montototalincluyendoigv = parsedAmount;
        }
      }
      if (cr168_monto_propinaRaw !== null && cr168_monto_propinaRaw !== '') {
        const parsedTip = parseFloat(cr168_monto_propinaRaw);
        if (!isNaN(parsedTip)) {
          updateData.cr168_monto_propina = parsedTip;
        }
      }
      if (cr168_empresaRaw !== null) updateData.cr168_empresa = cr168_empresaRaw;
      if (cr168_rucempresaRaw !== null) updateData.cr168_rucempresa = cr168_rucempresaRaw;
      if (cr168_id_desembolsoRaw !== null) updateData.cr168_id_desembolso = cr168_id_desembolsoRaw || null;

      if (Object.keys(updateData).length === 0) {
        return NextResponse.json({ error: 'Debes proporcionar datos para actualizar' }, { status: 400 });
      }

      // Obtener el detalle del gasto antes de actualizar para verificar su estado actual
      let previousExpense = null;
      try {
        previousExpense = await getExpense(id);
      } catch (err) {
        console.warn(`[API PATCH] No se pudo obtener el estado previo del gasto ${id}:`, err.message);
      }

      // Si se corrige a mano el monto de un gasto que la IA dejó como dudoso, se limpia esa marca: así el siguiente ciclo de
      // la IA lo reprocesa enseguida (y completa el desglose) en vez de esperar las 6 horas de descanso.
      if (
        previousExpense &&
        updateData.cr168_montototalincluyendoigv !== undefined &&
        previousExpense.cr168_ia_procesado !== true &&
        isLowConfidence(previousExpense.cr168_ia_confianza) &&
        Number(previousExpense.cr168_montototalincluyendoigv) !== Number(updateData.cr168_montototalincluyendoigv)
      ) {
        updateData.cr168_ia_confianza = null;
      }

      // Ejecutar la actualización en Dataverse
      const result = await updateExpense(id, updateData);

      // Subir el voucher de desembolso si se proporcionó y auto-extraer ID
      const revisar = [];
      if (voucherBuffer) {
        try {
          await uploadVoucherSafely(id, voucherBuffer, voucherName, previousExpense);
          try {
            const analisis = await analizarVoucher(voucherBuffer, voucherName);
            const extracted = analisis.extracted;
            if (!voucherEsDelGasto(previousExpense, extracted?.beneficiario)) {
              console.warn(`[API PATCH Individual] El beneficiario del voucher "${extracted?.beneficiario}" no coincide con "${previousExpense?.cr168_vendedor}"; no se escriben los datos leídos por la IA.`);
              revisar.push({ id, vendedor: previousExpense?.cr168_vendedor, beneficiario: extracted?.beneficiario, motivo: 'El beneficiario del voucher no coincide con el colaborador' });
            } else {
              // Un ID escrito a mano en esta misma edición manda sobre el leído por la IA
              const extra = (extracted?.id_desembolso && updateData.cr168_id_desembolso === undefined) ? { cr168_id_desembolso: extracted.id_desembolso } : {};
              const { faltantes } = await guardarDatosDesembolso(id, analisis, extra, previousExpense);
              if (faltantes.length > 0) revisar.push({ id, motivo: `No se pudo leer: ${faltantes.join(', ')}` });
              console.log(`[API PATCH Individual] Datos del desembolso guardados para gasto ${id}: operación ${extracted?.id_desembolso} (${extracted?.banco})`);
            }
          } catch (aiErr) {
            console.warn(`[API PATCH Individual] No se pudo auto-extraer ID de desembolso: ${aiErr.message}`);
          }
        } catch (uploadErr) {
          console.error(`Error al subir voucher para gasto individual ${id}:`, uploadErr.message);
        }
      }

      // Enviar correo si:
      // 1. El estado cambia a Desembolsado y no estaba desembolsado previamente, O
      // 2. Ya estaba desembolsado pero se está subiendo un nuevo voucher
      const isDesembolsado = cr168_estado === 553050001 || (previousExpense && previousExpense.cr168_estado === 553050001);
      const isNewVoucher = voucherBuffer !== null;
      const isTransition = cr168_estado === 553050001 && (!previousExpense || previousExpense.cr168_estado !== 553050001);

      if (isDesembolsado && (isTransition || isNewVoucher)) {
        try {
          const detail = previousExpense || await getExpense(id);
          // Buzón de proveedores: sin correo de confirmación
          const recipientEmail = esGastoBuzon(detail) ? null : detail.createdby?.internalemailaddress;
          const vendorName = detail.cr168_vendedor || 'Colaborador';
          const commerce = detail.cr168_nombredelcomercio || 'Sin Comercio';
          const amount = detail.cr168_montototalincluyendoigv || 0;

          if (recipientEmail) {
            const htmlBody = `
              <div style="font-family: Arial, sans-serif; color: #334155; max-width: 600px; line-height: 1.6;">
                <p>Hola <strong>${vendorName}</strong>,</p>
                <p>Te confirmamos que el gasto que reportaste en campo ha sido revisado y el dinero ya figura como desembolsado. Adjuntamos el comprobante correspondiente a esta operación.</p>
                <p>Aquí tienes el resumen de la operación:</p>
                
                <div style="background-color: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 15px; margin: 20px 0; max-width: 450px;">
                  <p style="margin: 5px 0; font-size: 0.95rem;">🏢 <strong>Comercio:</strong> ${commerce}</p>
                  <p style="margin: 5px 0; font-size: 0.95rem;">💵 <strong>Monto total desembolsado:</strong> <span style="color: #2563eb; font-weight: bold; font-size: 1.05rem;">S/ ${amount.toFixed(2)}</span></p>
                </div>
                
                <p>Si tienes alguna duda sobre este depósito, puedes responder a este correo.</p>
                <br>
                <p style="margin-top: 15px;">Saludos,<br>El equipo de Blisscorp</p>
              </div>
            `;

            await sendEmail({
              to: recipientEmail,
              subject: `Confirmación de Desembolso - Gasto ${commerce}`,
              htmlBody,
              attachments
            });
          } else if (!esGastoBuzon(detail)) {
            console.warn(`[API PATCH] El gasto ${id} no tiene un correo de creador configurado.`);
          }
        } catch (emailErr) {
          console.error('[API PATCH] Error al enviar el correo individual:', emailErr);
        }
      }

      return NextResponse.json({ ...result, revisar });
    }

    return NextResponse.json({ error: 'Se requiere el parámetro id o una lista de ids' }, { status: 400 });

  } catch (error) {
    console.error(`Error in PATCH /api/gastos:`, error);
    return NextResponse.json(
      { error: 'Error al actualizar el gasto en Dataverse', details: error.message },
      { status: 500 }
    );
  }
}
