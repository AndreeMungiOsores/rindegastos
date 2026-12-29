export const dynamic = 'force-dynamic';
export const maxDuration = 60;
import { NextResponse } from 'next/server';
import { fetchUnreadInvoiceEmails, markEmailAsRead } from '../../../../lib/graphMailReader.js';
import { createExpense, getExpenses, uploadFileToExpense, updateExpense, deleteExpense } from '../../../../lib/dataverseClient.js';
import { extractInvoiceFromBuffer, extractInvoiceFromXml, formatProviderMetadataTag } from '../../../../lib/invoiceExtractor.js';
import { resolveVendorFromEmail } from '../../../../lib/vendorAreaMatcher.js';
import { tipoDeConstanciaEnPdf } from '../../../../lib/constanciaPago.js';
import { pdfYaRegistrado, esCopiaPosterior, buscarMismoComprobante, sePuedeDescartarRepetido } from '../../../../lib/buzonConcurrencia.js';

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
    
    // Normalizar nombres de archivos para comparar
    const safeFileName = (name) => (name || '')
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .toLowerCase()
      .trim();

    const registeredPdfs = new Set(
      existingExpenses.map(e => safeFileName(e.cr168_voucher_desembolso_name)).filter(Boolean)
    );

    // 2. Consultar correos con adjuntos .PDF desde el buzón compartido (incluyendo leídos y no leídos)
    const fetchedInvoices = await fetchUnreadInvoiceEmails({ includeRead: true });

    // Proveedores como Storepoint, Sleekflow o Novascent mandan en el mismo correo "Invoice-XXX.pdf" y "Receipt-NNNN.pdf":
    // el recibo es la constancia de pago de esa misma factura, no un comprobante aparte. Si el correo trae la factura,
    // el recibo se ignora (no crea registro, no gasta IA y no reaparece si alguien lo borra).
    const messagesWithInvoicePdf = new Set(
      fetchedInvoices.filter(i => /^invoice[-_ ]/i.test(i.pdfFileName || '')).map(i => i.messageId)
    );
    const invoiceEmails = fetchedInvoices.filter(i =>
      !(/^receipt[-_ ]/i.test(i.pdfFileName || '') && messagesWithInvoicePdf.has(i.messageId))
    );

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
        const itemPdfName = safeFileName(item.pdfFileName);
        const itemXmlName = safeFileName(item.xmlFileName);

        // 1. Extraer identificadores fiscales SUNAT (RUC y Serie-Número) del PDF o XML
        const sunatMatch = (item.pdfFileName || '').match(/([0-9]{11})-(?:01|03|07|08)-([a-z0-9]+-[0-9]+)/i) ||
                           (item.xmlFileName || '').match(/([0-9]{11})-(?:01|03|07|08)-([a-z0-9]+-[0-9]+)/i);
        const itemRuc = sunatMatch ? sunatMatch[1] : null;
        const itemNumero = sunatMatch ? sunatMatch[2].toUpperCase().trim() : null;

        // 2. Búsqueda exhaustiva multicapa de la factura en Dataverse:
        // Evita duplicaciones aun si cr168_voucher_desembolso fue reemplazado por un voucher de desembolso bancario
        const existingExpense = existingExpenses.find(e => {
          // A. Coincidencia por RUC y Número de Comprobante fiscal único
          if (itemRuc && itemNumero && e.cr168_rucdelcomercio && e.cr168_numerodecomprobante) {
            const eRuc = String(e.cr168_rucdelcomercio).replace(/[^0-9]/g, '');
            const eNum = String(e.cr168_numerodecomprobante).replace(/\s+/g, '').toUpperCase();
            if (eRuc === itemRuc && eNum === itemNumero) {
              return true;
            }
          }

          // B. Coincidencia por nombre de archivo original en el detalle (inmutable ante reemplazo de vouchers)
          const detalle = (e.cr168_detalle || '').toLowerCase();
          if (itemPdfName && detalle.includes(itemPdfName)) return true;
          if (item.pdfFileName && detalle.includes(item.pdfFileName.toLowerCase())) return true;
          if (item.xmlFileName && detalle.includes(item.xmlFileName.toLowerCase())) return true;

          // C. Coincidencia por nombre de archivo XML adjunto
          if (itemXmlName && e.cr168_archivo_xml_name && safeFileName(e.cr168_archivo_xml_name) === itemXmlName) {
            return true;
          }

          // D. Coincidencia por nombre en voucher_desembolso (si aún conserva la factura original)
          if (itemPdfName && e.cr168_voucher_desembolso_name && safeFileName(e.cr168_voucher_desembolso_name) === itemPdfName) {
            return true;
          }

          // E. Coincidencia por nombre en voucher_propina (factura PDF de buzón resguardada)
          if (itemPdfName && e.cr168_voucher_propina_name && safeFileName(e.cr168_voucher_propina_name) === itemPdfName) {
            return true;
          }

          return false;
        });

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
                    console.log(`[InvoiceCronSync] Comprobante ${invoiceData.numero_comprobante} ya existía (${original.cr168_reportedegastosid}): se descartó el repetido ${existingId}.`);
                    skippedInvoices.push({ subject: item.subject, reason: `Mismo comprobante que otro registro (${item.pdfFileName})` });
                    continue;
                  }

                  if (invoiceData && (invoiceData.total_factura || invoiceData.nombre_emisor)) {
                    const spotTag = formatProviderMetadataTag(invoiceData);
                    const xmlSuffix = item.xmlFileName ? ` (XML: ${item.xmlFileName})` : '';
                    const baseDetalle = `[Factura Correo] ${item.subject} (${item.pdfFileName}${xmlSuffix})`.trim();
                    const maxBaseLen = Math.max(20, 390 - spotTag.length);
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
                      cr168_detalle: `${safeBaseDetalle}${spotTag}`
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

        // Constancias de pago, estados de cuenta, avisos de llegada y documentos de embarque: no son comprobantes. Un PDF con XML sí lo es.
        const constancia = item.xmlContent ? null : await tipoDeConstanciaEnPdf(item.pdfBuffer);
        if (constancia) {
          const queEs = { estado_de_cuenta: 'un estado de cuenta', aviso_de_llegada: 'un aviso de llegada', documento_de_embarque: 'un documento de embarque' }[constancia] || `una constancia de ${constancia}`;
          console.log(`[InvoiceCronSync] "${item.pdfFileName}" es ${queEs}: se ignora.`);
          skippedInvoices.push({ subject: item.subject, reason: `Ignorado: es ${queEs} (${item.pdfFileName})` });
          continue;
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
        if (await pdfYaRegistrado(item.pdfFileName)) {
          console.log(`[InvoiceCronSync] "${item.pdfFileName}" ya fue registrado por otra sincronización en curso: se omite.`);
          skippedInvoices.push({ subject: item.subject, reason: `Ya registrado por otra sincronización (${item.pdfFileName})` });
          continue;
        }

        // Si el asunto es muy largo se recorta el asunto, no el nombre del archivo (con él se detectan los duplicados)
        const restoDetalle = `\nArchivo: ${item.pdfFileName}${item.xmlFileName ? ` (XML: ${item.xmlFileName})` : ''}\nRemitente: ${item.senderEmail}`;
        const safeDetalle = `${`[Factura Correo] ${item.subject}`.substring(0, Math.max(40, 380 - restoDetalle.length))}${restoDetalle}`.trim().substring(0, 380);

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
        const carrera = await esCopiaPosterior(expenseId, item.pdfFileName);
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
        let finalNumero = itemNumero;
        let finalRuc = itemRuc;
        let finalTotal = null;
        let finalNombre = cleanMerchant;
        // Si al leer el comprobante resulta ser el mismo que otro ya registrado (ej. el correo trae la factura y su recibo),
        // el registro recién creado se descarta y se conserva el que ya existía.
        let duplicateOf = null;
        // Guía de remisión que no se reconoció por el nombre del archivo: la IA la detecta por su título y se descarta.
        let esGuia = false;

        // Enriquecimiento automático: primero XML si existe (100% exacto), luego Kimi AI para PDF
        if (item.xmlContent || (item.pdfBuffer && item.pdfBuffer.length > 0)) {
          try {
            let invoiceData = null;
            if (item.xmlContent) {
              console.log(`[InvoiceCronSync] Parseando XML UBL SUNAT para "${item.xmlFileName || item.pdfFileName}"...`);
              invoiceData = extractInvoiceFromXml(item.xmlContent);
            }

            if (!invoiceData || !invoiceData.total_factura) {
              console.log(`[InvoiceCronSync] Ejecutando análisis tributario y detracciones con Kimi AI para "${item.pdfFileName}"...`);
              invoiceData = await extractInvoiceFromBuffer(item.pdfBuffer, item.pdfFileName);
            }

            if (invoiceData?.tipo_documento === 'GUIA_REMISION') {
              esGuia = true;
              throw new Error('GUIA_REMISION');
            }

            const spotTag = formatProviderMetadataTag(invoiceData);
            const xmlSuffix = item.xmlFileName ? ` (XML: ${item.xmlFileName})` : '';
            const baseDetalle = `[Factura Correo] ${item.subject} (${item.pdfFileName}${xmlSuffix})`.trim();
            const maxBaseLen = Math.max(20, 390 - spotTag.length);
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
              cr168_detalle: `${safeBaseDetalle}${spotTag}`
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
            if (!esGuia) console.warn(`[InvoiceCronSync] No se pudo auto-enriquecer con Kimi AI (se mantiene registro base):`, aiErr.message);
          }
        }

        if (esGuia) {
          try {
            await deleteExpense(expenseId);
            console.log(`[InvoiceCronSync] "${item.pdfFileName}" es una guía de remisión: se ignoró y se descartó el registro ${expenseId}.`);
            skippedInvoices.push({ subject: item.subject, reason: `Guía de remisión ignorada (${item.pdfFileName})` });
            continue;
          } catch (delErr) {
            console.warn(`[InvoiceCronSync] No se pudo eliminar el registro de la guía ${expenseId}:`, delErr.message);
          }
        }

        if (duplicateOf) {
          try {
            await deleteExpense(expenseId);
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

        // Agregar al set y lista local para evitar duplicados en la misma iteración
        registeredPdfs.add(itemPdfName);
        existingExpenses.push({
          cr168_reportedegastosid: expenseId,
          cr168_voucher_propina_name: item.pdfFileName,
          cr168_voucher_desembolso_name: null,
          cr168_archivo_xml_name: item.xmlFileName || null,
          cr168_numerodecomprobante: finalNumero,
          cr168_rucdelcomercio: finalRuc,
          cr168_montototalincluyendoigv: finalTotal,
          cr168_nombredelcomercio: finalNombre,
          cr168_detalle: newExpensePayload.cr168_detalle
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
