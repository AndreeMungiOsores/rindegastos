export const dynamic = 'force-dynamic';
export const maxDuration = 60;
import { NextResponse } from 'next/server';
import { fetchUnreadInvoiceEmails, markEmailAsRead } from '../../../../lib/graphMailReader.js';
import { createExpense, getExpenses, uploadFileToExpense, updateExpense, deleteExpense } from '../../../../lib/dataverseClient.js';
import { etiquetaHuella, facturaDelRecibo, numeroEnTexto } from '../../../../lib/documentoContenido.js';
import { buscarRegistroDelDocumento } from '../../../../lib/registroDelDocumento.js';
import { estaIgnorado, recordarIgnorado } from '../../../../lib/documentosIgnorados.js';
import { extractInvoiceFromBuffer, extractInvoiceFromXml, formatProviderMetadataTag } from '../../../../lib/invoiceExtractor.js';
import { resolveVendorFromEmail } from '../../../../lib/vendorAreaMatcher.js';
import { tipoDeConstanciaEnPdf } from '../../../../lib/constanciaPago.js';
import { documentoYaRegistrado, esCopiaPosterior, buscarMismoComprobante, sePuedeDescartarRepetido } from '../../../../lib/buzonConcurrencia.js';

// Tipos que la lectura con IA puede reconocer y que no se registran
const NO_SON_COMPROBANTES = { GUIA_REMISION: 'Guía de remisión', PROFORMA: 'Proforma' };

export async function GET() {
  return await handleInvoiceSync();
}

export async function POST() {
  return await handleInvoiceSync();
}

async function handleInvoiceSync() {
  const startTime = Date.now();
  console.log('[InvoiceCronSync] Iniciando proceso diario de sincronización de facturas desde proveedores.pe@blisscorp.lat...');

  try {
    // 1. Obtener gastos existentes en Dataverse para evitar duplicar facturas ya registradas
    const existingExpenses = await getExpenses();
    
    // 2. Consultar correos con adjuntos .PDF desde el buzón compartido (incluyendo leídos y no leídos)
    const fetchedInvoices = await fetchUnreadInvoiceEmails({ includeRead: true });

    // Proveedores como Storepoint, Sleekflow o Novascent mandan en el mismo correo la factura y el recibo de su pago.
    // El recibo (reconocido por su texto) se ignora si el correo trae la factura que dice pagar.
    const invoiceEmails = fetchedInvoices.filter(i => {
      const factura = facturaDelRecibo(i.pdfTexto);
      return !factura || !fetchedInvoices.some(o => o !== i && o.messageId === i.messageId
        && !facturaDelRecibo(o.pdfTexto) && numeroEnTexto(o.pdfTexto, factura));
    });

    if (invoiceEmails.length === 0) {
      console.log('[InvoiceCronSync] No se encontraron facturas en PDF en el buzón.');
      return NextResponse.json({
        success: true,
        message: 'No hay facturas en formato PDF para procesar.',
        processedCount: 0,
        executionTimeMs: Date.now() - startTime
      });
    }

    const processedInvoices = [];
    const skippedInvoices = [];
    const errors = [];

    // 3. Procesar cada factura individual e ingresarla en Dataverse asignada a Adrián Marcel Murakami Fung
    for (const item of invoiceEmails) {
      try {
        // 1. ¿Este documento ya está registrado? Se decide por su contenido (huella, XML o texto del PDF), no por el nombre
        const existingExpense = await buscarRegistroDelDocumento(item, existingExpenses);

        if (existingExpense) {
          const existingId = existingExpense.cr168_reportedegastosid;
            const hasXmlAttached = Boolean(existingExpense.cr168_archivo_xml && existingExpense.cr168_archivo_xml_name);
            const needsXmlUpload = Boolean((item.xmlContent || item.xmlBuffer) && !hasXmlAttached);
            const needsEnrichment = existingExpense.cr168_ia_procesado !== true || 
                                    !existingExpense.cr168_numerodecomprobante || 
                                    Number(existingExpense.cr168_montototalincluyendoigv || 0) === 0;

            if (needsXmlUpload || needsEnrichment) {
              console.log(`[InvoiceCronSync] Actualizando gasto existente ${existingId} ("${item.subject}") con XML/enriquecimiento pendiente...`);

              if (item.xmlContent || item.xmlBuffer) {
                const xmlBuffer = item.xmlBuffer || Buffer.from(item.xmlContent, 'utf-8');
                const xmlName = item.xmlFileName || `${item.pdfFileName.replace(/\.pdf$/i, '')}.xml`;

                // 1. Guardar en disco local para acceso ultrarrápido
                try {
                  const fs = (await import('fs')).default;
                  const path = (await import('path')).default;
                  const XML_CACHE_DIR = path.join(process.cwd(), '.cache', 'invoices', 'xml');
                  if (!fs.existsSync(XML_CACHE_DIR)) {
                    fs.mkdirSync(XML_CACHE_DIR, { recursive: true });
                  }
                  fs.writeFileSync(path.join(XML_CACHE_DIR, `${existingId}.xml`), xmlBuffer);
                } catch (cacheErr) {
                  console.warn('[InvoiceCronSync] No se pudo guardar XML en caché local:', cacheErr.message);
                }

                // 2. Subir a Dataverse en columna cr168_archivo_xml si falta
                if (needsXmlUpload) {
                  try {
                    await uploadFileToExpense(existingId, xmlBuffer, xmlName, 'cr168_archivo_xml');
                    console.log(`[InvoiceCronSync] Archivo XML "${xmlName}" adjuntado al gasto existente ${existingId} en cr168_archivo_xml.`);
                  } catch (xmlUploadErr) {
                    console.warn(`[InvoiceCronSync] No se pudo adjuntar XML en Dataverse para ${existingId}:`, xmlUploadErr.message);
                  }
                }
              }

              // 3. Enriquecer datos tributarios y comerciales si están incompletos
              if (needsEnrichment) {
                try {
                  let invoiceData = null;
                  if (item.xmlContent) {
                    console.log(`[InvoiceCronSync] Parseando XML UBL SUNAT para actualizar existente "${existingId}"...`);
                    invoiceData = extractInvoiceFromXml(item.xmlContent);
                  }
                  if (!invoiceData || !invoiceData.total_factura) {
                    invoiceData = await extractInvoiceFromBuffer(item.pdfBuffer, item.pdfFileName);
                  }

                  if (NO_SON_COMPROBANTES[invoiceData?.tipo_documento] && existingExpense.cr168_ia_procesado !== true && !existingExpense.cr168_aprobado) {
                    await deleteExpense(existingId);
                    await recordarIgnorado(item.pdfHuella, invoiceData.tipo_documento);
                    skippedInvoices.push({ subject: item.subject, reason: `${NO_SON_COMPROBANTES[invoiceData.tipo_documento]} ignorada (${item.pdfFileName})` });
                    continue;
                  }

                  // Si al leerlo resulta ser un comprobante que ya estaba registrado, se descarta (solo si nadie lo trabajó)
                  const original = invoiceData ? buscarMismoComprobante(existingExpenses, {
                    id: existingId,
                    numero: invoiceData.numero_comprobante,
                    ruc: invoiceData.ruc_emisor,
                    monto: invoiceData.total_factura,
                    comercio: invoiceData.nombre_emisor
                  }) : null;
                  if (sePuedeDescartarRepetido(existingExpense, original)) {
                    await deleteExpense(existingId);
                    await recordarIgnorado(item.pdfHuella, `mismo comprobante que ${original.cr168_reportedegastosid}`);
                    console.log(`[InvoiceCronSync] Comprobante ${invoiceData.numero_comprobante} ya existía (${original.cr168_reportedegastosid}): se descartó el repetido ${existingId}.`);
                    skippedInvoices.push({ subject: item.subject, reason: `Mismo comprobante que otro registro (${item.pdfFileName})` });
                    continue;
                  }

                  if (invoiceData && (invoiceData.total_factura || invoiceData.nombre_emisor)) {
                    const spotTag = formatProviderMetadataTag(invoiceData);
                    const xmlSuffix = item.xmlFileName ? ` (XML: ${item.xmlFileName})` : '';
                    const baseDetalle = `[Factura Correo] ${item.subject} (${item.pdfFileName}${xmlSuffix})`.trim();
                    const marcaH = etiquetaHuella(item.pdfHuella);
            const maxBaseLen = Math.max(20, 390 - spotTag.length - marcaH.length);
                    const safeBaseDetalle = baseDetalle.length > maxBaseLen ? baseDetalle.substring(0, maxBaseLen) : baseDetalle;

                    const assignedVendor = resolveVendorFromEmail(item.senderEmail);
                    let cleanMerchant = invoiceData.nombre_emisor || item.senderName || 'Proveedor General';
                    if (item.senderEmail && item.senderEmail.includes('cabify')) {
                      cleanMerchant = 'Cabify / Facturación Logistics';
                    } else if (cleanMerchant.toLowerCase().includes('facturacion logistics')) {
                      cleanMerchant = 'Facturación Logistics';
                    }

                    const enrichPayload = {
                      cr168_vendedor: assignedVendor,
                      cr168_montototalincluyendoigv: invoiceData.total_factura != null ? invoiceData.total_factura : undefined,
                      cr168_base_gravada: invoiceData.base_gravada != null ? invoiceData.base_gravada : undefined,
                      cr168_tasa_igv: invoiceData.tasa_igv != null ? invoiceData.tasa_igv : undefined,
                      cr168_igv_monto: invoiceData.igv_monto != null ? invoiceData.igv_monto : undefined,
                      cr168_inafecto: invoiceData.inafecto != null ? invoiceData.inafecto : undefined,
                      cr168_rucdelcomercio: invoiceData.ruc_emisor || undefined,
                      cr168_nombredelcomercio: cleanMerchant,
                      cr168_numerodecomprobante: invoiceData.numero_comprobante || undefined,
                      cr168_tipodecomprobante: invoiceData.tipo_comprobante || undefined,
                      cr168_empresa: invoiceData.cliente_empresa || 'BLISSCORP S.A.C',
                      cr168_ia_procesado: true,
                      cr168_ia_confianza: invoiceData.confianza,
                      cr168_detalle: `${safeBaseDetalle}${spotTag}${marcaH}`
                    };

                    if (invoiceData.fecha_emision) {
                      enrichPayload.cr168_fechadelgasto = `${invoiceData.fecha_emision}T05:00:00Z`;
                    }
                    if (invoiceData.fecha_vencimiento) {
                      enrichPayload.cr168_fecha = `${invoiceData.fecha_vencimiento}T05:00:00Z`;
                    }

                    await updateExpense(existingId, enrichPayload);
                    console.log(`[InvoiceCronSync] Factura existente ${existingId} enriquecida exitosamente con Kimi AI/XML.`);
                  }
                } catch (enrichErr) {
                  console.warn(`[InvoiceCronSync] Error enriqueciendo gasto existente ${existingId}:`, enrichErr.message);
                }
              }

              skippedInvoices.push({
                subject: item.subject,
                reason: `PDF ya existía (${item.pdfFileName}), actualizado con XML y enriquecimiento tributario`
              });
              continue;
            }

            console.log(`[InvoiceCronSync] Omitiendo factura duplicada en Dataverse: "${item.subject}" (PDF: ${item.pdfFileName})`);
            skippedInvoices.push({
              subject: item.subject,
              reason: `Factura ya existe en Dataverse (${item.pdfFileName})`
            });
            continue;
          }

        // Guías y copias ya revisadas antes (se reconocen por el contenido del archivo)
        if (await estaIgnorado(item.pdfHuella)) {
          skippedInvoices.push({ subject: item.subject, reason: `Ya revisado antes y descartado (${item.pdfFileName})` });
          continue;
        }

        // Constancias de pago, estados de cuenta, avisos de llegada, guías y documentos de embarque: no son comprobantes. Un PDF con XML sí lo es.
        const constancia = item.xmlContent ? null : await tipoDeConstanciaEnPdf(item.pdfBuffer);
        if (constancia) {
          const queEs = { estado_de_cuenta: 'un estado de cuenta', aviso_de_llegada: 'un aviso de llegada', documento_de_embarque: 'un documento de embarque', guia_de_remision: 'una guía de remisión', proforma: 'una proforma' }[constancia] || `una constancia de ${constancia}`;
          console.log(`[InvoiceCronSync] "${item.pdfFileName}" es ${queEs}: se ignora.`);
          skippedInvoices.push({ subject: item.subject, reason: `Ignorado: es ${queEs} (${item.pdfFileName})` });
          continue;
        }

        // Un escaneo sin texto se lee con IA ANTES de crear nada: si es una guía de remisión no llega a registrarse
        let lecturaPrevia = null;
        if (!item.xmlContent && !item.pdfTexto) {
          lecturaPrevia = await extractInvoiceFromBuffer(item.pdfBuffer, item.pdfFileName).catch(err => {
            console.warn(`[InvoiceCronSync] No se pudo leer el escaneo "${item.pdfFileName}":`, err.message);
            return null;
          });
          if (NO_SON_COMPROBANTES[lecturaPrevia?.tipo_documento]) {
            await recordarIgnorado(item.pdfHuella, lecturaPrevia.tipo_documento);
            skippedInvoices.push({ subject: item.subject, reason: `${NO_SON_COMPROBANTES[lecturaPrevia.tipo_documento]} ignorada (${item.pdfFileName})` });
            continue;
          }
        }

        console.log(`[InvoiceCronSync] Procesando factura "${item.pdfFileName}" del correo "${item.subject}" de ${item.senderName}...`);

        // Extraer un nombre de comercio limpio a partir del remitente o asunto
        let cleanMerchant = item.senderName || 'Proveedor General';
        if (item.senderEmail && item.senderEmail.includes('cabify')) {
          cleanMerchant = 'Cabify / Facturación Logistics';
        } else if (cleanMerchant.toLowerCase().includes('facturacion logistics')) {
          cleanMerchant = 'Facturación Logistics';
        }

        const assignedVendor = resolveVendorFromEmail(item.senderEmail);

        // Si otra sincronización que corre a la vez ya registró este PDF, no se crea otro
        if (await documentoYaRegistrado(item.pdfHuella)) {
          console.log(`[InvoiceCronSync] "${item.pdfFileName}" ya fue registrado por otra sincronización en curso: se omite.`);
          skippedInvoices.push({ subject: item.subject, reason: `Ya registrado por otra sincronización (${item.pdfFileName})` });
          continue;
        }

        // Si el asunto es muy largo se recorta el asunto, no el nombre del archivo (con él se detectan los duplicados)
        const restoDetalle = `\nArchivo: ${item.pdfFileName}${item.xmlFileName ? ` (XML: ${item.xmlFileName})` : ''}\nRemitente: ${item.senderEmail}`;
        const marca = `\n${etiquetaHuella(item.pdfHuella)}`;
        const safeDetalle = `${`[Factura Correo] ${item.subject}`.substring(0, Math.max(40, 380 - restoDetalle.length - marca.length))}${restoDetalle}`.trim().substring(0, 380 - marca.length) + marca;

        const newExpensePayload = {
          cr168_vendedor: assignedVendor,
          cr168_empresa: 'BLISSCORP S.A.C',
          cr168_nombredelcomercio: cleanMerchant,
          cr168_fechadelgasto: item.receivedDateTime,
          cr168_detalle: safeDetalle,
          cr168_aprobado: false,
          cr168_estado: 553050000 // Pendiente
        };

        // Crear registro en Dataverse
        const createdRecord = await createExpense(newExpensePayload);
        const expenseId = createdRecord.id || createdRecord.cr168_reportedegastosid;

        if (!expenseId) {
          throw new Error('No se obtuvo el ID del registro creado en Dataverse.');
        }

        console.log(`[InvoiceCronSync] Gasto registrado exitosamente en Dataverse con ID: ${expenseId} (Vendedor: ${assignedVendor})`);

        // Dos sincronizaciones a la vez pueden crear el mismo PDF: se queda el registro más antiguo y este se descarta antes de gastar IA
        const carrera = await esCopiaPosterior(expenseId, item.pdfHuella);
        if (carrera.esCopia) {
          try {
            await deleteExpense(expenseId);
            console.log(`[InvoiceCronSync] "${item.pdfFileName}" ya lo había creado otra sincronización (${carrera.originalId}): se descartó la copia ${expenseId}.`);
            skippedInvoices.push({ subject: item.subject, reason: `Copia de una sincronización simultánea (${item.pdfFileName})` });
            continue;
          } catch (delErr) {
            console.warn(`[InvoiceCronSync] No se pudo eliminar la copia ${expenseId}:`, delErr.message);
          }
        }

        // Subir factura PDF del emisor a cr168_voucher_propina (resguardo de factura fiscal para proveedores)
        if (item.pdfBuffer && item.pdfBuffer.length > 0) {
          await uploadFileToExpense(expenseId, item.pdfBuffer, item.pdfFileName, 'cr168_voucher_propina');
          console.log(`[InvoiceCronSync] Archivo PDF "${item.pdfFileName}" adjuntado al gasto ${expenseId} en cr168_voucher_propina.`);
        }

        // Subir y almacenar archivo XML si existe (en Dataverse cr168_archivo_xml y caché local)
        if (item.xmlContent || item.xmlBuffer) {
          const xmlBuffer = item.xmlBuffer || Buffer.from(item.xmlContent, 'utf-8');
          const xmlName = item.xmlFileName || `${item.pdfFileName.replace(/\.pdf$/i, '')}.xml`;

          // 1. Guardar en disco local para acceso ultrarrápido
          try {
            const fs = (await import('fs')).default;
            const path = (await import('path')).default;
            const XML_CACHE_DIR = path.join(process.cwd(), '.cache', 'invoices', 'xml');
            if (!fs.existsSync(XML_CACHE_DIR)) {
              fs.mkdirSync(XML_CACHE_DIR, { recursive: true });
            }
            fs.writeFileSync(path.join(XML_CACHE_DIR, `${expenseId}.xml`), xmlBuffer);
          } catch (cacheErr) {
            console.warn('[InvoiceCronSync] No se pudo guardar XML en caché local:', cacheErr.message);
          }

          // 2. Subir a Dataverse en columna de archivo cr168_archivo_xml
          try {
            await uploadFileToExpense(expenseId, xmlBuffer, xmlName, 'cr168_archivo_xml');
            console.log(`[InvoiceCronSync] Archivo XML "${xmlName}" adjuntado al gasto ${expenseId} en cr168_archivo_xml.`);
          } catch (xmlUploadErr) {
            console.warn(`[InvoiceCronSync] No se pudo adjuntar XML en Dataverse:`, xmlUploadErr.message);
          }
        }

        // Número y RUC definitivos del comprobante (los del nombre de archivo solo sirven si es un archivo SUNAT estándar)
        let finalNumero = null;
        let finalRuc = null;
        let finalTotal = null;
        let finalNombre = cleanMerchant;
        // Si al leer el comprobante resulta ser el mismo que otro ya registrado (ej. el correo trae la factura y su recibo),
        // el registro recién creado se descarta y se conserva el que ya existía.
        let duplicateOf = null;
        // Guía o proforma que solo se reconoce al leerla con IA (PDF escaneado o con XML): se descarta.
        let descarte = null;

        // Enriquecimiento automático: primero XML si existe (100% exacto), luego Kimi AI para PDF
        if (item.xmlContent || (item.pdfBuffer && item.pdfBuffer.length > 0)) {
          try {
            let invoiceData = lecturaPrevia;
            if (item.xmlContent) {
              console.log(`[InvoiceCronSync] Parseando XML UBL SUNAT para "${item.xmlFileName || item.pdfFileName}"...`);
              invoiceData = extractInvoiceFromXml(item.xmlContent);
            }

            if (!invoiceData || !invoiceData.total_factura) {
              console.log(`[InvoiceCronSync] Ejecutando análisis tributario y detracciones con Kimi AI para "${item.pdfFileName}"...`);
              invoiceData = await extractInvoiceFromBuffer(item.pdfBuffer, item.pdfFileName);
            }

            if (NO_SON_COMPROBANTES[invoiceData?.tipo_documento]) {
              descarte = invoiceData.tipo_documento;
              throw new Error(descarte);
            }

            const spotTag = formatProviderMetadataTag(invoiceData);
            const xmlSuffix = item.xmlFileName ? ` (XML: ${item.xmlFileName})` : '';
            const baseDetalle = `[Factura Correo] ${item.subject} (${item.pdfFileName}${xmlSuffix})`.trim();
            const marcaH = etiquetaHuella(item.pdfHuella);
            const maxBaseLen = Math.max(20, 390 - spotTag.length - marcaH.length);
            const safeBaseDetalle = baseDetalle.length > maxBaseLen ? baseDetalle.substring(0, maxBaseLen) : baseDetalle;

            let finalMerchant = invoiceData.nombre_emisor || cleanMerchant;
            if (invoiceData.nombre_emisor) {
              finalMerchant = invoiceData.nombre_emisor;
            }

            const enrichPayload = {
              cr168_vendedor: assignedVendor,
              cr168_montototalincluyendoigv: invoiceData.total_factura != null ? invoiceData.total_factura : undefined,
              cr168_base_gravada: invoiceData.base_gravada != null ? invoiceData.base_gravada : undefined,
              cr168_tasa_igv: invoiceData.tasa_igv != null ? invoiceData.tasa_igv : undefined,
              cr168_igv_monto: invoiceData.igv_monto != null ? invoiceData.igv_monto : undefined,
              cr168_inafecto: invoiceData.inafecto != null ? invoiceData.inafecto : undefined,
              cr168_rucdelcomercio: invoiceData.ruc_emisor || undefined,
              cr168_nombredelcomercio: finalMerchant,
              cr168_numerodecomprobante: invoiceData.numero_comprobante || undefined,
              cr168_tipodecomprobante: invoiceData.tipo_comprobante || undefined,
              cr168_empresa: invoiceData.cliente_empresa || 'BLISSCORP S.A.C',
              cr168_ia_procesado: true,
              cr168_ia_confianza: invoiceData.confianza,
              cr168_detalle: `${safeBaseDetalle}${spotTag}${marcaH}`
            };

            if (invoiceData.fecha_emision) {
              enrichPayload.cr168_fechadelgasto = `${invoiceData.fecha_emision}T05:00:00Z`;
            }
            if (invoiceData.fecha_vencimiento) {
              enrichPayload.cr168_fecha = `${invoiceData.fecha_vencimiento}T05:00:00Z`;
            }

            if (invoiceData.numero_comprobante) finalNumero = String(invoiceData.numero_comprobante).toUpperCase().trim();
            if (invoiceData.ruc_emisor) finalRuc = String(invoiceData.ruc_emisor).replace(/[^0-9]/g, '');
            if (invoiceData.total_factura != null) finalTotal = Number(invoiceData.total_factura);
            finalNombre = finalMerchant;

            // ¿Ya hay otro registro con el mismo comprobante? Mismo número y (mismo RUC, o RUC ausente en alguno + mismo monto y proveedor)
            duplicateOf = buscarMismoComprobante(existingExpenses, {
              id: expenseId,
              numero: finalNumero,
              ruc: finalRuc,
              monto: invoiceData.total_factura,
              comercio: finalMerchant
            });

            if (!duplicateOf) {
              await updateExpense(expenseId, enrichPayload);
              console.log(`[InvoiceCronSync] Factura ${expenseId} enriquecida exitosamente con Kimi AI/XML.`);
            }
          } catch (aiErr) {
            if (!descarte) console.warn(`[InvoiceCronSync] No se pudo auto-enriquecer con Kimi AI (se mantiene registro base):`, aiErr.message);
          }
        }

        if (descarte) {
          try {
            await deleteExpense(expenseId);
            await recordarIgnorado(item.pdfHuella, descarte);
            console.log(`[InvoiceCronSync] "${item.pdfFileName}" (${NO_SON_COMPROBANTES[descarte]}) no es un comprobante: se descartó el registro ${expenseId}.`);
            skippedInvoices.push({ subject: item.subject, reason: `${NO_SON_COMPROBANTES[descarte]} ignorada (${item.pdfFileName})` });
            continue;
          } catch (delErr) {
            console.warn(`[InvoiceCronSync] No se pudo eliminar el registro descartado ${expenseId}:`, delErr.message);
          }
        }

        if (duplicateOf) {
          try {
            await deleteExpense(expenseId);
            await recordarIgnorado(item.pdfHuella, `mismo comprobante que ${duplicateOf.cr168_reportedegastosid}`);
            console.log(`[InvoiceCronSync] Comprobante ${finalNumero} ya existía (${duplicateOf.cr168_reportedegastosid}): se descartó el duplicado ${expenseId}.`);
            await markEmailAsRead(item.messageId);
            skippedInvoices.push({
              subject: item.subject,
              reason: `Mismo comprobante ${finalNumero} que otro registro ya existente (${item.pdfFileName}): no se duplicó`
            });
            continue;
          } catch (delErr) {
            console.warn(`[InvoiceCronSync] No se pudo eliminar el duplicado ${expenseId}:`, delErr.message);
          }
        }

        // Marcar correo como leído en Microsoft Graph
        await markEmailAsRead(item.messageId);

        // Agregar a la lista local para evitar duplicados en la misma ejecución
        existingExpenses.push({
          cr168_reportedegastosid: expenseId,
          cr168_voucher_propina_name: item.pdfFileName,
          cr168_voucher_desembolso_name: null,
          cr168_archivo_xml_name: item.xmlFileName || null,
          cr168_numerodecomprobante: finalNumero,
          cr168_rucdelcomercio: finalRuc,
          cr168_montototalincluyendoigv: finalTotal,
          cr168_nombredelcomercio: finalNombre,
          cr168_detalle: newExpensePayload.cr168_detalle,
          // Sin estos datos el registro recién creado parecía pendiente de lectura y otro documento podía sobrescribirlo
          cr168_ia_procesado: true,
          createdon: new Date().toISOString()
        });

        processedInvoices.push({
          expenseId,
          subject: item.subject,
          sender: item.senderEmail,
          pdfFileName: item.pdfFileName
        });
      } catch (itemError) {
        console.error(`[InvoiceCronSync] Error procesando la factura "${item.subject}":`, itemError.message);
        errors.push({
          subject: item.subject,
          error: itemError.message
        });
      }
    }

    const executionTimeMs = Date.now() - startTime;
    console.log(`[InvoiceCronSync] Finalizado. Exitosos: ${processedInvoices.length}, Errores: ${errors.length}. Tiempo: ${executionTimeMs}ms`);

    return NextResponse.json({
      success: true,
      processedCount: processedInvoices.length,
      errorCount: errors.length,
      processedInvoices,
      errors,
      executionTimeMs
    });
  } catch (error) {
    console.error('[InvoiceCronSync] Error fatal durante la sincronización de facturas:', error.message);
    return NextResponse.json(
      {
        success: false,
        error: 'Error al sincronizar facturas desde el buzón de correo',
        details: error.message
      },
      { status: 500 }
    );
  }
}
