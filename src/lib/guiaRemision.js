// Las guías de remisión (remitente / transportista) no son gastos: el buzón de proveedores las ignora.
// Un mismo correo puede traer la factura, su XML y una guía; solo la guía se descarta.

const sinSeparadores = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[_\-.]+/g, ' ');

/**
 * ¿El nombre del archivo corresponde a una guía de remisión?
 * Cubre "Guia de remision.pdf", "GRE-T001-123.pdf", "GUIA_REMISION_...", y los nombres SUNAT con tipo 09 (guía remitente) o 31 (guía transportista).
 */
export function esNombreDeGuiaRemision(nombre) {
  const crudo = String(nombre || '');
  if (/^\d{11}-(09|31)-/.test(crudo.trim())) return true;
  const n = sinSeparadores(crudo);
  return /\bremision\b/.test(n) || /\bguias?\b/.test(n) || /\bgr[et]\b/.test(n);
}

/** ¿El XML es una guía de remisión electrónica (UBL DespatchAdvice)? */
export function esXmlDeGuiaRemision(nombre, contenido) {
  if (/^\d{11}-(09|31)-/.test(String(nombre || '').trim())) return true;
  return /<(?:[a-zA-Z0-9]+:)?DespatchAdvice[\s>]/i.test(String(contenido || '').slice(0, 4000));
}
