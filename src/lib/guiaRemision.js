// Las guías de remisión (remitente / transportista) no son gastos: el buzón de proveedores las ignora.
// Un mismo correo puede traer la factura, su XML y una guía; solo la guía se descarta.

/** ¿El XML es una guía de remisión electrónica (UBL DespatchAdvice)? */
export function esXmlDeGuiaRemision(contenido) {
  return /<(?:[a-zA-Z0-9]+:)?DespatchAdvice[\s>]/i.test(String(contenido || '').slice(0, 4000));
}
