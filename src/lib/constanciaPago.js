// Las constancias de pago (depósito de detracción SUNAT, transferencia bancaria), los estados de cuenta, los avisos de
// llegada y los documentos de embarque no son comprobantes: el buzón de proveedores los ignora. Si se registraran,
// repetirían importes de facturas que ya están cargadas.
// La detección usa el texto del PDF; una constancia escaneada (sin texto) no se reconoce.

const normalizar = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ');

// Proforma: el documento SE TITULA así (puede ser "Proforma Invoice"). Una factura que solo cita "según proforma N°" no lo es.
function esProforma(t) {
  if (/(FACTURA|BOLETA)( DE VENTA)? ELECTRONICA/.test(t)) return false;
  const cabecera = t.slice(0, 300);
  const titulo = /\bPRO ?-?FORMA\b/.exec(cabecera);
  if (!titulo) return false;
  if (/\b(SEGUN|REF|REFERENCIA|AS PER|PER|DE LA)[\s:.]*$/.test(cabecera.slice(0, titulo.index))) return false;
  // "INVOICE" solo se admite como parte del título "PROFORMA INVOICE"
  return !/\bINVOICE\b/.test(cabecera.replace(/PRO ?-?FORMA INVOICE/g, ''));
}

// Si el documento se titula como comprobante fiscal, nunca se trata como constancia (muchas facturas mencionan la detracción)
const ES_COMPROBANTE = /(FACTURA|BOLETA)( DE VENTA)? ELECTRONICA|BOLETA DE VENTA|NOTA DE (CREDITO|DEBITO)|\bINVOICE\b/;

/**
 * @param {string} texto - Texto del documento
 * @returns {'detraccion'|'transferencia'|'estado_de_cuenta'|'aviso_de_llegada'|'documento_de_embarque'|'guia_de_remision'|'proforma'|null}
 */
export function tipoDeConstanciaPago(texto) {
  const t = normalizar(texto).trim();
  if (!t) return null;
  if (esProforma(t)) return 'proforma';
  if (ES_COMPROBANTE.test(t)) return null;

  // Constancia de depósito de detracciones (SPOT)
  if (/CONSTANCIA DE DEPOSITO/.test(t) && /NUMERO DE CONSTANCIA/.test(t)) return 'detraccion';

  // Voucher bancario: número de operación + cuenta desde la que se pagó
  if (/(NUMERO|N[°º.]|CODIGO) (DE )?OPERACION/.test(t) && /CUENTA (DE )?(CARGO|ORIGEN)/.test(t)) return 'transferencia';

  // Estado de cuenta / cartera del proveedor: lista facturas pendientes, no es una factura
  if (/ESTADO DE CUENTA/.test(t) && /(SALDO|TOTAL) PENDIENTE/.test(t) && /(DIAS DE MORA|CARTERA|FECHA DE CORTE)/.test(t)) return 'estado_de_cuenta';

  // Guía de remisión con texto (las escaneadas las reconoce la lectura con IA)
  if (/GUIA DE REMISION/.test(t) && /(REMITENTE|TRANSPORTISTA|PUNTO DE PARTIDA|MOTIVO DE(L)? TRASLADO)/.test(t)) return 'guia_de_remision';

  // Aviso de llegada del agente de carga: adelanta los gastos del embarque; las facturas llegan aparte
  if (/(AVISO|NOTIFICACION) DE (LLEGADA|ARRIBO)/.test(t) && /(DATOS DEL EMBARQUE|GASTOS (POR|A) PAGAR|\bHBL\b|\bB\/L\b|\bAWB\b|MANIFIESTO)/.test(t)) return 'aviso_de_llegada';

  // Documento de transporte (guía aérea o conocimiento de embarque): acompaña la carga, no se paga como factura
  if (/AIR WAYBILL|BILL OF LADING/.test(t) && /SHIPPER/.test(t) && /CONSIGNEE/.test(t)) return 'documento_de_embarque';

  return null;
}

/** Lee el texto de las primeras páginas del PDF y dice si es una constancia de pago. Ante cualquier error, null (se procesa normal). */
export async function tipoDeConstanciaEnPdf(buffer) {
  if (!buffer?.length) return null;
  try {
    const mupdf = await import('mupdf');
    const doc = mupdf.Document.openDocument(buffer, 'application/pdf');
    let texto = '';
    for (let i = 0; i < Math.min(doc.countPages(), 2); i++) {
      texto += `${doc.loadPage(i).toStructuredText().asText()}\n`;
    }
    return tipoDeConstanciaPago(texto);
  } catch (error) {
    console.warn('[ConstanciaPago] No se pudo leer el PDF:', error.message);
    return null;
  }
}
