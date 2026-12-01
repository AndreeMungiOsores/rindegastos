/**
 * Módulo ligero para formateo y parseo de metadatos de facturas de proveedores
 * Apto tanto para el cliente (navegador/React) como para el servidor (Node.js/Next.js API).
 */

const DOC_KIND_LABELS = { NC: 'Nota de crédito', ND: 'Nota de débito' };

export function getDocumentKindLabel(kind) {
  return DOC_KIND_LABELS[kind] || null;
}

/**
 * Detecta si un comprobante es nota de crédito (NC) o nota de débito (ND).
 * Solo se acepta evidencia explícita: el tipo declarado por la extracción (código NC/ND o NOTA_CREDITO/NOTA_DEBITO)
 * o un tipo de comprobante que diga "Nota de crédito/débito". La serie del número NO es un criterio válido:
 * series como FC02 o FC01 también las usan facturas normales (ej. restaurantes, Blissfarma).
 * @param {{ tipo_comprobante?: string, tipo_documento?: string }} data
 * @returns {'NC'|'ND'|null}
 */
export function detectDocumentKind(data) {
  if (!data) return null;
  const norm = (v) => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().trim();
  const tipoDoc = norm(data.tipo_documento);
  const texto = `${tipoDoc} ${norm(data.tipo_comprobante)}`;
  if (tipoDoc === 'NC' || /NOTA[ _]+(DE[ _]+)?CREDITO|CREDIT[ _]?NOTE/.test(texto)) return 'NC';
  if (tipoDoc === 'ND' || /NOTA[ _]+(DE[ _]+)?DEBITO|DEBIT[ _]?NOTE/.test(texto)) return 'ND';
  return null;
}

/**
 * Tipo de documento (NC/ND) de un registro de Dataverse. Solo aplica a facturas del buzón de proveedores:
 * los gastos de rendición (RindeGastos) nunca son notas de crédito/débito.
 */
export function getExpenseDocumentKind(item) {
  if (!item) return null;
  if (!String(item.cr168_detalle || '').startsWith('[Factura Correo]')) return null;
  const tag = parseProviderMetadataTag(item.cr168_detalle) || {};
  return detectDocumentKind({
    tipo_documento: tag.tipo_documento,
    tipo_comprobante: item.cr168_tipodecomprobante
  });
}

/**
 * Genera el string estructurado de metadatos del proveedor para cr168_detalle
 * Manteniéndose compacto para no superar el límite estricto de 400 caracteres de Dataverse.
 * @param {Object} data 
 * @returns {string}
 */
export function formatProviderMetadataTag(data) {
  if (!data) return '';
  const parts = [];
  const kind = detectDocumentKind(data);
  if (kind) parts.push(`Doc:${kind}`);
  if (kind && data.documento_referencia) {
    parts.push(`Ref:${String(data.documento_referencia).replace(/[|\]]/g, '').trim().substring(0, 30)}`);
  }
  if (kind === 'NC' && data.nc_correccion) parts.push('Corr:1');
  if (data.fecha_vencimiento) parts.push(`Venc:${data.fecha_vencimiento}`);
  if (data.condicion_pago) parts.push(`Cond:${data.condicion_pago}`);
  if (data.aplica_detraccion && data.monto_detraccion > 0) {
    const detMontoStr = Number(data.monto_detraccion).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    parts.push(`SPOT:${data.porcentaje_detraccion}%(S/${detMontoStr})`);
    if (data.tipo_bien_servicio) {
      const cleanBien = String(data.tipo_bien_servicio).replace(/[|\]]/g, '').trim().substring(0, 50);
      parts.push(`Bien:${cleanBien}`);
    }
    const netoVal = data.monto_neto_proveedor != null ? Number(data.monto_neto_proveedor) : (Number(data.total_factura || 0) - Number(data.monto_detraccion));
    const netoStr = netoVal.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    parts.push(`Neto:S/${netoStr}`);
    if (data.cuenta_banco_nacion) parts.push(`BN:${data.cuenta_banco_nacion}`);
  } else {
    parts.push(`SPOT:0`);
    if (data.total_factura != null) {
      const totalStr = Number(data.total_factura).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      parts.push(`Neto:${data.moneda === 'USD' ? '$' : 'S/'}${totalStr}`);
    }
  }
  if (data.moneda) parts.push(`Mon:${data.moneda}`);

  return `\n[SPOT: ${parts.join(' | ')}]`;
}

/**
 * Parsea los metadatos estructurados desde cr168_detalle si ya existen
 * @param {string} detalle 
 * @returns {Object|null}
 */
export function parseProviderMetadataTag(detalle) {
  if (!detalle) return null;

  const result = {};

  // Formato compacto: [SPOT: Venc:YYYY-MM-DD | Cond:CREDITO | SPOT:4%(S/330.90) | Bien:022-Otros servicios | Neto:S/7,941.70 | Mon:PEN]
  const spotBlock = detalle.match(/\[SPOT:\s*([^\]]+)\]/i);
  if (spotBlock) {
    const content = spotBlock[1];
    const doc = content.match(/Doc:\s*(NC|ND)/i);
    if (doc) result.tipo_documento = doc[1].toUpperCase();

    const ref = content.match(/Ref:\s*([^|\]]+)/i);
    if (ref) result.documento_referencia = ref[1].trim();

    if (/Corr:\s*1/i.test(content)) result.es_correccion = true;

    const venc = content.match(/Venc:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
    if (venc) result.fecha_vencimiento = venc[1];

    const cond = content.match(/Cond:\s*([A-Z]+)/i);
    if (cond) result.condicion_pago = cond[1];

    const spot = content.match(/SPOT:\s*([0-9.]+)%\s*\(S\/\s*([0-9.,]+)\)/i);
    if (spot) {
      result.aplica_detraccion = true;
      result.porcentaje_detraccion = parseFloat(spot[1]);
      result.monto_detraccion = parseFloat(spot[2].replace(/,/g, ''));
    } else if (content.includes('SPOT:0')) {
      result.aplica_detraccion = false;
      result.porcentaje_detraccion = 0;
      result.monto_detraccion = 0;
    }

    const bien = content.match(/Bien:\s*([^|\]]+)/i);
    if (bien) {
      result.tipo_bien_servicio = bien[1].trim();
    }

    const neto = content.match(/Neto:\s*(?:S\/|\$)\s*([0-9.,]+)/i);
    if (neto) {
      result.monto_neto_proveedor = parseFloat(neto[1].replace(/,/g, ''));
    }

    const bn = content.match(/BN:\s*([0-9-]+)/i);
    if (bn) result.cuenta_banco_nacion = bn[1];

    const mon = content.match(/Mon:\s*([A-Z]{3})/i);
    if (mon) result.moneda = mon[1];

    return result;
  }

  // Formato legado o alternativo: --- METADATOS PROVEEDOR ---
  if (detalle.includes('--- METADATOS PROVEEDOR ---')) {
    const section = detalle.split('--- METADATOS PROVEEDOR ---')[1] || '';
    const vencMatch = section.match(/Vencimiento:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
    if (vencMatch) result.fecha_vencimiento = vencMatch[1];

    const condMatch = section.match(/Condición:\s*([A-Z]+)/i);
    if (condMatch) result.condicion_pago = condMatch[1];

    const detMatch = section.match(/Detracción:\s*([0-9.]+)%\s*\(S\/\s*([0-9.,]+)\)/i);
    if (detMatch) {
      result.aplica_detraccion = true;
      result.porcentaje_detraccion = parseFloat(detMatch[1]);
      result.monto_detraccion = parseFloat(detMatch[2].replace(/,/g, ''));
    }

    const netoMatch = section.match(/Neto Proveedor:\s*(?:S\/|\$)\s*([0-9.,]+)/i);
    if (netoMatch) result.monto_neto_proveedor = parseFloat(netoMatch[1].replace(/,/g, ''));

    const bnMatch = section.match(/Cta BN:\s*([0-9-]+)/i);
    if (bnMatch) result.cuenta_banco_nacion = bnMatch[1];

    const monMatch = section.match(/Moneda:\s*([A-Z]{3})/i);
    if (monMatch) result.moneda = monMatch[1];

    return result;
  }

  return null;
}

/**
 * ¿La nota de crédito solo corrige la descripción (o cualquier dato no monetario)? No resta nada de la factura.
 * Se reconoce por la marca "Corr:1" que guarda la lectura, o porque el importe de la nota es 0.
 */
export function esNotaCreditoDeCorreccion(item) {
  if (getExpenseDocumentKind(item) !== 'NC') return false;
  if ((parseProviderMetadataTag(item.cr168_detalle) || {}).es_correccion) return true;
  return Math.abs(Number(item.cr168_montototalincluyendoigv || 0)) < 0.01;
}

/**
 * Empareja cada nota de crédito (NC) del buzón con la factura que rectifica.
 * 1) por el comprobante de referencia guardado en la etiqueta (Ref:);
 * 2) si no hay referencia, por mismo RUC y mismo monto (la factura más cercana anterior a la nota).
 * Una factura queda "neteada" cuando las notas aplicadas cubren todo su monto.
 * @param {Array<Object>} expenses registros del buzón de proveedores
 * @returns {{ byInvoice: Map<string, { notes: Object[], applied: number, netted: boolean }>, byNote: Map<string, Object|null> }}
 */
export function buildCreditNoteLinks(expenses) {
  const normNum = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  const amountOf = (e) => Math.abs(Number(e.cr168_montototalincluyendoigv || 0));
  const rucOf = (e) => String(e.cr168_rucdelcomercio || '').trim();
  const dateOf = (e) => new Date(e.cr168_fechadelgasto || e.createdon || 0).getTime();

  const invoices = [];
  const notes = [];
  for (const e of expenses || []) {
    const kind = getExpenseDocumentKind(e);
    if (kind === 'NC') notes.push(e);
    else if (!kind) invoices.push(e);
  }

  const byInvoice = new Map();
  const byNote = new Map();

  for (const nc of notes) {
    const ref = normNum((parseProviderMetadataTag(nc.cr168_detalle) || {}).documento_referencia);
    const ruc = rucOf(nc);
    const correccion = esNotaCreditoDeCorreccion(nc);
    // Una nota de corrección no resta monto: se enlaza a su factura (por la referencia) pero no la netea
    const amount = correccion ? 0 : amountOf(nc);
    const sameSupplier = (inv) => !ruc || !rucOf(inv) || rucOf(inv) === ruc;

    let target = null;
    if (ref) {
      target = invoices.find(inv => normNum(inv.cr168_numerodecomprobante).endsWith(ref) && sameSupplier(inv)) || null;
    }
    if (!target && ruc && !correccion) {
      const candidates = invoices
        .filter(inv => rucOf(inv) === ruc && Math.abs(amountOf(inv) - amount) < 0.01 && !byInvoice.has(inv.cr168_reportedegastosid))
        .sort((a, b) => Math.abs(dateOf(nc) - dateOf(a)) - Math.abs(dateOf(nc) - dateOf(b)));
      target = candidates[0] || null;
    }

    byNote.set(nc.cr168_reportedegastosid, target);
    if (target) {
      const id = target.cr168_reportedegastosid;
      const entry = byInvoice.get(id) || { notes: [], applied: 0, netted: false };
      entry.notes.push(nc);
      entry.applied += amount;
      entry.netted = entry.applied > 0.01 && entry.applied >= amountOf(target) - 0.01;
      byInvoice.set(id, entry);
    }
  }

  return { byInvoice, byNote };
}
