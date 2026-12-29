// ¿Qué registro del buzón corresponde a este adjunto? Se decide por el contenido; el nombre solo acota candidatos.
import { fetchExpenseBinary } from './dataverseClient.js';
import { extractInvoiceFromXml } from './invoiceExtractor.js';
import { getExpenseDocumentKind } from './providerMetadata.js';
import { etiquetaHuella, huella, esMismoDocumento } from './documentoContenido.js';

const soloNum = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(?<=[A-Z])0+(?=\d)|^0+(?=\d)/g, '');
const digitos = (v) => String(v || '').replace(/\D/g, '');

/**
 * @param {{pdfHuella: string, pdfTexto: string, pdfFileName: string, xmlContent: string|null}} item
 * @param {Array<object>} registros - Gastos existentes en Dataverse
 * @returns {Promise<object|null>}
 */
export async function buscarRegistroDelDocumento(item, registros) {
  const buzon = registros.filter(e => (e.cr168_detalle || '').startsWith('[Factura Correo]'));

  // 1. Mismo archivo, byte a byte
  const porHuella = buzon.find(e => e.cr168_detalle.includes(etiquetaHuella(item.pdfHuella)));
  if (porHuella) return porHuella;

  // 2. Mismo comprobante según su XML
  const xml = item.xmlContent ? extractInvoiceFromXml(item.xmlContent) : null;
  if (xml?.numero_comprobante) {
    const porXml = buzon.find(e => soloNum(e.cr168_numerodecomprobante) === soloNum(xml.numero_comprobante)
      && (!digitos(e.cr168_rucdelcomercio) || digitos(e.cr168_rucdelcomercio) === digitos(xml.ruc_emisor)));
    if (porXml) return porXml;
  } else {
    // 3. Mismo comprobante según el texto del PDF (número, importe, RUC y tipo)
    const porTexto = buzon.find(e => esMismoDocumento(item.pdfTexto, {
      numero: e.cr168_numerodecomprobante,
      monto: e.cr168_montototalincluyendoigv,
      ruc: e.cr168_rucdelcomercio,
      esNotaDeCredito: getExpenseDocumentKind(e) === 'NC'
    }));
    if (porTexto) return porTexto;
  }

  // 4. Registros sin huella (anteriores): los que mencionan ese nombre se confirman comparando el archivo guardado
  const nombre = String(item.pdfFileName || '').toLowerCase();
  const saneado = nombre.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9._-]/g, '_');
  const candidatos = buzon.filter(e => !/\[H:[0-9a-f]{16}\]/.test(e.cr168_detalle) && (
    e.cr168_detalle.toLowerCase().includes(nombre)
    || String(e.cr168_voucher_propina_name || '').toLowerCase() === saneado
    || String(e.cr168_voucher_desembolso_name || '').toLowerCase() === saneado));
  for (const e of candidatos) {
    const columna = e.cr168_voucher_propina_name ? 'cr168_voucher_propina' : 'cr168_voucher_desembolso';
    try {
      const guardado = await fetchExpenseBinary(e.cr168_reportedegastosid, columna);
      const buffer = Buffer.isBuffer(guardado) ? guardado : guardado?.buffer;
      if (buffer && huella(buffer) === item.pdfHuella) return e;
    } catch (error) {
      console.warn(`[RegistroDelDocumento] No se pudo leer el archivo de ${e.cr168_reportedegastosid}:`, error.message);
    }
  }
  return null;
}
