import axios from 'axios';
import { getAccessToken } from './tokenManager.js';
import { esXmlDeGuiaRemision } from './guiaRemision.js';
import { tipoDeArchivo, huella, textoDePdf, indiceDelXmlDelPdf } from './documentoContenido.js';
import { extractInvoiceFromXml } from './invoiceExtractor.js';

const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';
const DEFAULT_SHARED_MAILBOX = 'proveedores.pe@blisscorp.lat';

/**
 * Obtiene los correos con adjuntos en formato .PDF del buzón compartido 'proveedores.pe@blisscorp.lat'.
 * Por defecto incluye correos leídos y no leídos para no omitir correos abiertos en Outlook.
 * @param {Object} [options]
 * @param {boolean} [options.includeRead=true] - Si es true, incluye correos leídos y no leídos
 * @param {number} [options.lookbackDays=30] - Solo se leen correos recibidos en esos últimos días
 * @returns {Promise<Array>} Lista de correos filtrados con metadatos y adjuntos PDF
 */
export async function fetchUnreadInvoiceEmails({ includeRead = true, lookbackDays = 30 } = {}) {
  const targetMailbox = process.env.MICROSOFT_SHARED_MAILBOX || DEFAULT_SHARED_MAILBOX;
  console.log(`[GraphMailReader] Solicitando correos con adjuntos PDF de ${targetMailbox} (includeRead: ${includeRead}, últimos ${lookbackDays} días)...`);

  const token = await getAccessToken('https://graph.microsoft.com/.default');

  // Graph devuelve los correos del más antiguo al más nuevo si no se pide orden. Con un tope de 50, al pasar de 50 correos
  // con adjuntos los más recientes quedaban fuera y nunca llegaban al portal. Se pide el orden "más nuevo primero"
  // (Graph solo lo permite si receivedDateTime también está en el $filter) y se acota a una ventana de días.
  // El tope de 50 correos por lectura se mantiene a propósito.
  const desde = new Date(Date.now() - lookbackDays * 86400000).toISOString();
  const filterQuery = includeRead
    ? `$filter=receivedDateTime ge ${desde} and hasAttachments eq true&$orderby=receivedDateTime desc`
    : `$filter=receivedDateTime ge ${desde} and isRead eq false and hasAttachments eq true&$orderby=receivedDateTime desc`;

  const url = `${GRAPH_BASE_URL}/users/${encodeURIComponent(targetMailbox)}/messages?${filterQuery}&$expand=attachments&$top=50`;

  try {
    const response = await axios.get(url, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json'
      }
    });

    const messages = (response.data.value || []).sort(
      (a, b) => new Date(b.receivedDateTime || 0) - new Date(a.receivedDateTime || 0)
    );
    console.log(`[GraphMailReader] Se encontraron ${messages.length} correos con adjuntos en ${targetMailbox}.`);

    const filteredInvoices = [];
    const vistos = new Set(); // huellas de PDF ya tomados: el mismo archivo reenviado no se procesa dos veces

    for (const msg of messages) {
      const attachments = msg.attachments || [];
      if (attachments.length === 0) continue;

      // 1. Extraer archivos del mensaje. El tipo se decide por el contenido, no por la extensión ni el nombre.
      const pdfFiles = [];
      const xmlFiles = [];

      const clasificar = (name, buffer, tipo) => {
        if (tipo === 'pdf') pdfFiles.push({ name, buffer, base64: buffer.toString('base64') });
        else if (tipo === 'xml') {
          const contentStr = buffer.toString('utf-8');
          // Las guías de remisión electrónicas se reconocen por su XML (DespatchAdvice); no son gastos
          if (!esXmlDeGuiaRemision(contentStr)) xmlFiles.push({ name, buffer, contentStr });
        }
      };

      for (const att of attachments) {
        const attName = att.name || '';
        const contentBytes = att.contentBytes ? Buffer.from(att.contentBytes, 'base64') : null;
        if (!contentBytes) continue;

        const tipo = tipoDeArchivo(contentBytes);
        if (tipo !== 'zip') {
          clasificar(attName, contentBytes, tipo);
          continue;
        }
        // Paquete ZIP (SUNAT/Proveedor). Un Excel o Word también es un ZIP: no contiene PDF ni XML de comprobante.
        try {
          const JSZip = (await import('jszip')).default;
          const zip = await JSZip.loadAsync(contentBytes);
          if (zip.files['[Content_Types].xml']) continue;
          for (const [relativePath, zipEntry] of Object.entries(zip.files)) {
            if (zipEntry.dir) continue;
            const entryBuffer = await zipEntry.async('nodebuffer');
            clasificar(relativePath.split('/').pop() || relativePath, entryBuffer, tipoDeArchivo(entryBuffer));
          }
        } catch (zipErr) {
          console.warn(`[GraphMailReader] No se pudo descomprimir adjunto ZIP "${attName}":`, zipErr.message);
        }
      }

      if (pdfFiles.length === 0) {
        console.log(`[GraphMailReader] El correo "${msg.subject}" (ID: ${msg.id}) no contiene facturas en PDF, omitiendo...`);
        continue;
      }

      // 2. Datos de cada XML (número, RUC, importe y tipo)
      const availableXmls = xmlFiles.map(x => {
        const datos = extractInvoiceFromXml(x.contentStr) || {};
        const raiz = /<(?:[\w-]+:)?(Invoice|CreditNote|DebitNote|DespatchAdvice|ApplicationResponse)[\s>]/.exec(x.contentStr)?.[1] || null;
        return { ...x, raiz, numero: datos.numero_comprobante, ruc: datos.ruc_emisor, total: datos.total_factura };
      });

      // 3. Cada PDF recibe el XML cuyo comprobante figura escrito en él (nunca por parecido de nombres)
      for (const pdf of pdfFiles) {
        const h = huella(pdf.buffer);
        // Los correos vienen del más nuevo al más antiguo: se conserva la versión más reciente
        if (vistos.has(h)) {
          console.log(`[GraphMailReader] Archivo repetido (mismo contenido), se omite: "${pdf.name}" en "${msg.subject}"`);
          continue;
        }
        vistos.add(h);

        const texto = await textoDePdf(pdf.buffer);
        const xmlIndex = indiceDelXmlDelPdf(texto, availableXmls);
        const matchedXml = xmlIndex === -1 ? null : availableXmls.splice(xmlIndex, 1)[0];

        filteredInvoices.push({
          messageId: msg.id,
          conversationId: msg.conversationId || null,
          subject: msg.subject || 'Sin Asunto',
          senderName: msg.from?.emailAddress?.name || msg.from?.emailAddress?.address || 'Proveedor Desconocido',
          senderEmail: msg.from?.emailAddress?.address || '',
          receivedDateTime: msg.receivedDateTime || new Date().toISOString(),
          bodyPreview: msg.bodyPreview || '',
          pdfFileName: pdf.name,
          pdfBuffer: pdf.buffer,
          pdfBase64: pdf.base64,
          pdfHuella: h,
          pdfTexto: texto,
          xmlFileName: matchedXml ? matchedXml.name : null,
          xmlContent: matchedXml ? matchedXml.contentStr : null,
          xmlBuffer: matchedXml ? matchedXml.buffer : null
        });
      }
    }

    console.log(`[GraphMailReader] Total de facturas en PDF identificadas para procesar: ${filteredInvoices.length}`);
    return filteredInvoices;
  } catch (error) {
    const status = error.response?.status;
    const errMsg = error.response?.data?.error?.message || error.message;
    console.error(`[GraphMailReader] Error al consultar Microsoft Graph API para ${targetMailbox}:`, error.response?.data || error.message);

    if (status === 403 || status === 401 || (typeof errMsg === 'string' && errMsg.includes('Access is denied'))) {
      throw new Error(`Permisos insuficientes en Azure AD para el buzón '${targetMailbox}'. Se requiere agregar el permiso de aplicación 'Mail.Read' o 'Mail.ReadWrite' en Azure Portal (App Registrations -> API Permissions -> Microsoft Graph -> Application permissions) y hacer clic en 'Grant admin consent'.`);
    }

    throw new Error(`Error en lectura de buzón ${targetMailbox}: ${errMsg}`);
  }
}

/**
 * Marcar un correo como leído en Microsoft Graph para no volver a procesarlo.
 * @param {string} messageId - ID del mensaje en Microsoft Graph
 */
export async function markEmailAsRead(messageId) {
  const targetMailbox = process.env.MICROSOFT_SHARED_MAILBOX || DEFAULT_SHARED_MAILBOX;
  console.log(`[GraphMailReader] Marcando correo ${messageId} como leído en ${targetMailbox}...`);
  
  const token = await getAccessToken('https://graph.microsoft.com/.default');
  const url = `${GRAPH_BASE_URL}/users/${encodeURIComponent(targetMailbox)}/messages/${messageId}`;

  try {
    await axios.patch(url, { isRead: true }, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    });
    console.log(`[GraphMailReader] Correo ${messageId} marcado como leído exitosamente.`);
  } catch (error) {
    console.error(`[GraphMailReader] Error al marcar correo ${messageId} como leído:`, error.response?.data || error.message);
  }
}
