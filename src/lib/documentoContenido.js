// Identificación de documentos POR SU CONTENIDO.
// Regla del proyecto: ningún proceso decide qué es un archivo, si es el mismo que otro o qué XML le corresponde
// guiándose solo por el nombre. Proveedores y bancos repiten nombres ("invoice_credit_note.pdf") para documentos distintos.
import crypto from 'crypto';

/** Tipo real del archivo según sus primeros bytes. */
export function tipoDeArchivo(buffer) {
  if (!buffer?.length) return null;
  const inicio = buffer.subarray(0, 8).toString('latin1');
  if (buffer.subarray(0, 1024).toString('latin1').includes('%PDF-')) return 'pdf';
  if (inicio.startsWith('PK\u0003\u0004')) return 'zip';
  if (inicio.startsWith('\u0089PNG')) return 'png';
  if (inicio.startsWith('ÿØÿ')) return 'jpg';
  if (inicio.startsWith('GIF8')) return 'gif';
  if (inicio.startsWith('RIFF') && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  const texto = buffer.subarray(0, 600).toString('utf-8').replace(/^﻿/, '').trimStart();
  if (/^<\?xml|^<([\w-]+:)?(Invoice|CreditNote|DebitNote|DespatchAdvice|ApplicationResponse)[\s>]/.test(texto)) return 'xml';
  return null;
}

/** Huella del contenido: el mismo archivo da la misma huella aunque cambie de nombre. */
export const huella = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);

/** Etiqueta que se guarda en el detalle del gasto para reconocer el archivo sin depender de su nombre. */
export const etiquetaHuella = (h) => `[H:${h}]`;

/** Texto de las primeras páginas del PDF ('' si es un escaneo o no se puede leer). */
export async function textoDePdf(buffer, paginas = 3) {
  if (tipoDeArchivo(buffer) !== 'pdf') return '';
  try {
    const mupdf = await import('mupdf');
    const doc = mupdf.Document.openDocument(buffer, 'application/pdf');
    let texto = '';
    for (let i = 0; i < Math.min(doc.countPages(), paginas); i++) texto += `${doc.loadPage(i).toStructuredText().asText()}\n`;
    return texto.trim();
  } catch (error) {
    console.warn('[DocumentoContenido] No se pudo leer el texto del PDF:', error.message);
    return '';
  }
}

export const normalizarTexto = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ');

/** ¿El número de comprobante figura en el texto? Tolera separadores y ceros a la izquierda ("F001-006581" = "F001 - 6581"). */
export function numeroEnTexto(texto, numero) {
  const partes = normalizarTexto(numero).match(/[A-Z0-9]+/g) || [];
  if (partes.join('').length < 5) return false; // demasiado corto para identificar nada
  const patron = partes
    .map(p => (/^\d+$/.test(p) ? `0*${p.replace(/^0+(?=\d)/, '')}` : p))
    .join('[^A-Z0-9]{0,4}');
  return new RegExp(`(?<![A-Z0-9])${patron}(?![0-9])`).test(normalizarTexto(texto));
}

/** ¿El importe figura en el texto? Acepta 1,234.56 · 1.234,56 · 1234.56 */
export function montoEnTexto(texto, monto) {
  const n = Math.abs(Number(monto));
  if (!n) return false;
  const [entero, decimales] = n.toFixed(2).split('.');
  const conMiles = entero.replace(/\B(?=(\d{3})+(?!\d))/g, '[ ,.]?');
  return new RegExp(`(?<!\\d)${conMiles}[.,]${decimales}(?!\\d)`).test(String(texto || ''));
}

/** ¿El documento se presenta como nota de crédito? Se mira el encabezado: muchas facturas mencionan las notas al pie. */
export const esTextoDeNotaDeCredito = (texto) =>
  /NOTA DE CREDITO|CREDIT NOTE|RECTIFICACION|FACTURA RECTIFICATIVA/.test(normalizarTexto(texto).slice(0, 700));

/**
 * ¿El PDF es el documento que este registro ya tiene cargado? Se exige su número, su importe, su RUC y que
 * ambos sean (o no) una nota de crédito: una nota cita el número y el importe de la factura que anula.
 * @param {string} texto - Texto del PDF
 * @param {{numero: string, monto: number, ruc: string, esNotaDeCredito: boolean}} registro
 */
export function esMismoDocumento(texto, { numero, monto, ruc, esNotaDeCredito }) {
  if (!texto || !numeroEnTexto(texto, numero)) return false;
  if (Number(monto) && !montoEnTexto(texto, monto)) return false;
  const rucRegistro = String(ruc || '').replace(/\D/g, '');
  const rucsDelTexto = texto.match(/(?<!\d)(10|15|17|20)\d{9}(?!\d)/g) || [];
  if (rucRegistro.length === 11 && rucsDelTexto.length && !rucsDelTexto.includes(rucRegistro)) return false;
  return esTextoDeNotaDeCredito(texto) === Boolean(esNotaDeCredito);
}

/**
 * De los XML de un correo, el que corresponde a este PDF: su número de comprobante tiene que figurar en el PDF
 * y el tipo (factura / nota de crédito) tiene que coincidir. El importe y el RUC desempatan.
 * @param {string} textoPdf
 * @param {Array<{raiz: string, numero: string, ruc: string, total: number}>} xmls
 * @returns {number} Índice del XML elegido, o -1
 */
export function indiceDelXmlDelPdf(textoPdf, xmls) {
  const pdfEsNota = esTextoDeNotaDeCredito(textoPdf);
  let mejor = -1;
  let puntos = -1;
  xmls.forEach((x, i) => {
    if (!['Invoice', 'CreditNote', 'DebitNote'].includes(x.raiz)) return; // constancias SUNAT (CDR), guías, etc.
    if ((x.raiz === 'CreditNote') !== pdfEsNota) return;
    if (!numeroEnTexto(textoPdf, x.numero)) return;
    const p = (montoEnTexto(textoPdf, x.total) ? 2 : 0) + (x.ruc && textoPdf.includes(x.ruc) ? 1 : 0);
    if (p > puntos) { mejor = i; puntos = p; }
  });
  return mejor;
}

/**
 * Recibo de pago que acompaña a una factura (Stripe y similares): devuelve el número de la factura que paga.
 * @returns {string|null}
 */
export function facturaDelRecibo(texto) {
  const t = normalizarTexto(texto);
  if (!/\b(RECEIPT|RECIBO)\b/.test(t.slice(0, 80))) return null;
  if (!/(DATE PAID|FECHA DE PAGO)/.test(t) || !/(RECEIPT NUMBER|NUMERO DE RECIBO)/.test(t)) return null;
  return /(?:INVOICE NUMBER|NUMERO DE FACTURA)[\s:]*([A-Z0-9][A-Z0-9-]{4,})/.exec(t)?.[1] || null;
}
