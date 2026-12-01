/**
 * Datos del voucher de desembolso que el app de Power Apps (módulo "Desembolsos") necesita en cada gasto:
 *   cr168_fecha_desembolso            fecha en que se ejecutó la transferencia (solo fecha)
 *   cr168_banco_desembolso            BBVA | BCP | Interbank
 *   cr168_monto_desembolso            importe total del voucher
 *   cr168_voucher_desembolso_preview  primera página del voucher como imagen (el app no puede abrir un PDF)
 *
 * Regla: nunca se inventa un valor. Lo que no se pueda leer queda vacío y se reporta en `faltantes` para revisarlo.
 */
import crypto from 'crypto';
import sharp from 'sharp';
import { extractVoucherMetadata } from './kimiClient.js';
import { updateExpense, uploadFileToExpense } from './dataverseClient.js';
import { esGastoBuzon } from './voucherMatch.js';

export const COLUMNA_PREVIEW = 'cr168_voucher_desembolso_preview';
const ANCHO_PREVIEW = 1200;

const BANCOS = { BBVA: 'BBVA', BCP: 'BCP', INTERBANK: 'Interbank' };

/** Huella del contenido de un archivo: identifica un voucher sin depender de su nombre. */
export function huellaVoucher(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** Fecha YYYY-MM-DD válida y razonable (no futura ni anterior a 2024), o null. */
export function normalizarFecha(valor) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(valor || '').trim());
  if (!m) return null;
  const [anio, mes, dia] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const f = new Date(Date.UTC(anio, mes - 1, dia));
  if (f.getUTCFullYear() !== anio || f.getUTCMonth() !== mes - 1 || f.getUTCDate() !== dia) return null;
  if (anio < 2024) return null;
  if (f.getTime() > Date.now() + 2 * 24 * 3600 * 1000) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * Campos de Dataverse a partir de lo que leyó la IA. Solo incluye los que se pudieron leer.
 * @returns {{ campos: Object, faltantes: string[] }}
 */
export function construirCamposDesembolso(extracted) {
  const campos = {};
  const faltantes = [];

  const fecha = normalizarFecha(extracted?.fecha);
  if (fecha) campos.cr168_fecha_desembolso = fecha; else faltantes.push('fecha');

  const banco = BANCOS[String(extracted?.banco || '').toUpperCase()];
  if (banco) campos.cr168_banco_desembolso = banco; else faltantes.push('banco');

  const monto = Number(extracted?.monto);
  if (monto > 0) campos.cr168_monto_desembolso = Math.round(monto * 100) / 100; // opcional: no cuenta como faltante si no está

  return { campos, faltantes };
}

/**
 * Convierte la primera página de un voucher (PDF o imagen) a un JPG de ~1200 px de ancho, recortando el espacio en blanco.
 * @returns {Promise<Buffer|null>} null si el archivo no se puede convertir
 */
export async function renderizarPreview(buffer, filename) {
  const ext = (String(filename || '').split('.').pop() || '').toLowerCase();
  try {
    let base;
    if (ext === 'pdf') {
      const mupdf = await import('mupdf');
      const doc = mupdf.Document.openDocument(buffer, 'application/pdf');
      const page = doc.loadPage(0);
      const [x0, , x1] = page.getBounds();
      const escala = ANCHO_PREVIEW / Math.max(1, x1 - x0);
      const pix = page.toPixmap(mupdf.Matrix.scale(escala, escala), mupdf.ColorSpace.DeviceRGB, false, true);
      base = sharp(Buffer.from(pix.asPNG()));
      // Los vouchers son una tarjeta arriba y el resto de la hoja en blanco: se recorta y se deja un margen
      const recortado = await base.trim({ threshold: 12 }).extend({ top: 24, bottom: 24, left: 24, right: 24, background: '#ffffff' }).toBuffer();
      base = sharp(recortado);
    } else if (['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
      base = sharp(buffer).rotate();
    } else {
      return null;
    }
    return await base
      .resize({ width: ANCHO_PREVIEW, withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82 })
      .toBuffer();
  } catch (err) {
    console.warn(`[VoucherDesembolso] No se pudo generar la vista previa de "${filename}": ${err.message}`);
    return null;
  }
}

/** Texto real de un PDF (si tiene capa de texto), o '' si no se puede leer. */
async function textoDePdf(buffer) {
  try {
    const mupdf = await import('mupdf');
    const doc = mupdf.Document.openDocument(buffer, 'application/pdf');
    return doc.loadPage(0).toStructuredText('preserve-whitespace').asText();
  } catch {
    return '';
  }
}

/**
 * Comprueba el N° de operación leído por la IA contra el texto real del PDF. La IA a veces pierde o inventa un dígito
 * (caso real: leyó 0013702 y el voucher decía 00137024), y un N° de operación equivocado es peor que uno vacío.
 *  - Si aparece tal cual en el texto: correcto.
 *  - Si no aparece pero hay UN solo código del PDF que empieza igual (o que es el mismo con un dígito menos), se usa ese.
 *  - Si no se puede confirmar, se descarta (null) para que lo revise una persona.
 * Si el archivo no es un PDF con texto (por ejemplo una captura), no hay con qué comprobar y se deja como está.
 * @returns {{ id: string|null, estado: 'confirmado'|'corregido'|'no_confirmado'|'sin_texto' }}
 */
export function confirmarOperacionEnTexto(texto, id) {
  const lectura = String(id || '').trim();
  if (!lectura) return { id: null, estado: 'sin_texto' };
  if (!texto || texto.trim().length < 20) return { id: lectura, estado: 'sin_texto' };
  const codigos = [...new Set(texto.match(/[A-Za-z0-9]{6,}/g) || [])];
  if (codigos.includes(lectura)) return { id: lectura, estado: 'confirmado' };
  const candidatos = codigos.filter((c) => /\d/.test(c) && (c.startsWith(lectura) || lectura.startsWith(c)) && Math.abs(c.length - lectura.length) <= 2);
  if (candidatos.length === 1) return { id: candidatos[0], estado: 'corregido' };
  return { id: null, estado: 'no_confirmado' };
}

/**
 * Importe del voucher leído directo del texto del PDF, solo si hay UN único importe "S/ 146.00" en todo el documento.
 * Respaldo para cuando la IA no devuelve el monto (pasa con los "Detalle de solicitud" de Interbank). Si hay varios importes
 * distintos (por ejemplo transferido y comisión) no se adivina: devuelve null.
 */
export function montoUnicoEnTexto(texto) {
  const montos = new Set();
  for (const m of String(texto || '').matchAll(/S\/\s*([0-9]{1,3}(?:,[0-9]{3})*|[0-9]+)\.([0-9]{2})(?![0-9])/g)) {
    montos.add(Number(m[1].replace(/,/g, '') + '.' + m[2]));
  }
  return montos.size === 1 ? [...montos][0] : null;
}

/**
 * Lee los metadatos del voucher con IA y verifica el N° de operación contra el texto del PDF.
 * `extracted.id_desembolso` queda en null si no se pudo confirmar; `extracted.verificacion_operacion` dice qué pasó.
 */
export async function leerMetadatosVerificados(buffer, filename) {
  const extracted = await extractVoucherMetadata(buffer, filename);
  const esPdf = /\.pdf$/i.test(filename || '');
  const texto = esPdf ? await textoDePdf(buffer) : '';
  if (extracted && !(Number(extracted.monto) > 0) && texto) {
    const monto = montoUnicoEnTexto(texto);
    if (monto) { extracted.monto = monto; extracted.monto_origen = 'texto_pdf'; }
  }
  if (extracted?.id_desembolso && esPdf) {
    const v = confirmarOperacionEnTexto(texto, extracted.id_desembolso);
    if (v.estado === 'corregido') console.warn(`[VoucherDesembolso] N° de operación corregido con el texto del PDF: ${extracted.id_desembolso} -> ${v.id}`);
    if (v.estado === 'no_confirmado') console.warn(`[VoucherDesembolso] El N° de operación "${extracted.id_desembolso}" no aparece en el PDF; se descarta.`);
    extracted.id_desembolso_leido = extracted.id_desembolso;
    extracted.id_desembolso = v.id;
    extracted.verificacion_operacion = v.estado;
  }
  return extracted;
}

/**
 * Lee un voucher una sola vez: metadatos con IA + imagen de vista previa.
 * @returns {Promise<{ huella: string, extracted: Object, campos: Object, faltantes: string[], preview: Buffer|null }>}
 */
export async function analizarVoucher(buffer, filename) {
  const extracted = await leerMetadatosVerificados(buffer, filename);
  const { campos, faltantes } = construirCamposDesembolso(extracted);
  const preview = await renderizarPreview(buffer, filename);
  if (!preview) faltantes.push('preview');
  return { huella: huellaVoucher(buffer), extracted, campos, faltantes, preview };
}

/**
 * Escribe en un gasto los datos del desembolso (y la vista previa). Devuelve lo que no se pudo completar.
 * @param {string} expenseId
 * @param {Object} analisis resultado de analizarVoucher()
 * @param {Object} [extra] campos adicionales a escribir en el mismo PATCH (por ejemplo cr168_id_desembolso)
 * @param {Object|null} [gasto] el gasto, si se tiene: las facturas del buzón de proveedores NO entran al módulo "Desembolsos",
 *   así que a ellas solo se les escribe `extra` (el N° de operación) y nunca las columnas nuevas ni la vista previa.
 * @returns {Promise<{ faltantes: string[] }>}
 */
export async function guardarDatosDesembolso(expenseId, analisis, extra = {}, gasto = null) {
  if (esGastoBuzon(gasto)) {
    if (Object.keys(extra).length > 0) await updateExpense(expenseId, extra);
    return { faltantes: [] };
  }
  const faltantes = [...analisis.faltantes];
  const datos = { ...analisis.campos, ...extra };
  if (Object.keys(datos).length > 0) await updateExpense(expenseId, datos);
  if (analisis.preview) {
    try {
      await uploadFileToExpense(expenseId, analisis.preview, `voucher_${expenseId.slice(0, 8)}.jpg`, COLUMNA_PREVIEW);
    } catch (err) {
      console.warn(`[VoucherDesembolso] No se pudo subir la vista previa del gasto ${expenseId}: ${err.message}`);
      if (!faltantes.includes('preview')) faltantes.push('preview');
    }
  }
  return { faltantes };
}
