/**
 * Detección de gastos de rendición duplicados.
 *
 * Los gastos los crea la app de Power Apps directo en Dataverse, así que el portal no puede impedir que alguien envíe dos veces el
 * mismo comprobante (por ejemplo, reenviarlo porque la primera lectura salió mal). Lo que sí puede hacer es avisarlo para que
 * finanzas no apruebe ni desembolse dos veces lo mismo.
 *
 * Regla: mismo RUC del comercio + mismo número de comprobante. El número se compara tolerando las confusiones típicas del
 * escaneo (8↔B, 0↔O, 1↔I, 5↔S): en un caso real el mismo comprobante llegó como "8001-00004825" y "B001-00004825".
 * No se usa "mismo colaborador + monto + fecha" porque da falsos positivos (varios estacionamientos de S/ 12 el mismo día).
 */

// Confusiones típicas de escaneo entre letras y números parecidos (se unifican para comparar)
const FOLD = { '8': 'B', '0': 'O', 'D': 'O', 'Q': 'O', '1': 'I', 'L': 'I', '5': 'S', '2': 'Z', '6': 'G' };

/** Número de comprobante normalizado para comparar (sin separadores y con las confusiones de escaneo unificadas). */
export function normalizarComprobante(numero) {
  return String(numero || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/[80DQ1L526]/g, (c) => FOLD[c]);
}

/** Clave de comparación de un gasto, o null si no tiene RUC y número de comprobante. */
export function claveComprobante(item) {
  const ruc = String(item?.cr168_rucdelcomercio || '').replace(/\D/g, '');
  const num = normalizarComprobante(item?.cr168_numerodecomprobante);
  if (ruc.length < 8 || num.length < 4) return null;
  return `${ruc}|${num}`;
}

/**
 * Índice de duplicados: id del gasto → lista de los otros gastos que parecen el mismo comprobante.
 * Solo incluye los gastos que sí tienen al menos un duplicado.
 * @param {Array<Object>} items gastos de rendición (registros de cr168_reportedegastos)
 * @returns {Map<string, Array<Object>>}
 */
export function buildDuplicateIndex(items) {
  const grupos = new Map();
  for (const item of items || []) {
    const key = claveComprobante(item);
    if (!key) continue;
    (grupos.get(key) || grupos.set(key, []).get(key)).push(item);
  }
  const index = new Map();
  for (const grupo of grupos.values()) {
    if (grupo.length < 2) continue;
    for (const item of grupo) {
      index.set(item.cr168_reportedegastosid, grupo.filter((o) => o !== item));
    }
  }
  return index;
}

/** Texto de ayuda para la pastilla: con quién se repite. */
export function describirDuplicados(otros, monto) {
  if (!otros || otros.length === 0) return '';
  const fmt = (o) => {
    const d = String(o.cr168_fechadelgasto || o.createdon || '').slice(0, 10).split('-').reverse().join('/');
    const estado = o.cr168_estado === 553050001 ? 'desembolsado' : 'pendiente';
    const m = Number(o.cr168_montototalincluyendoigv || 0);
    const mismoMonto = monto != null && Math.abs(m - Number(monto)) <= 0.01;
    return `${o.cr168_vendedor || 'Sin vendedor'} · ${o.cr168_numerodecomprobante || 'S/N'} · S/ ${m.toFixed(2)} (${mismoMonto ? 'mismo monto' : 'monto distinto'}) · ${d} · ${estado}`;
  };
  return `Mismo RUC y mismo comprobante que: ${otros.map(fmt).join(' | ')}. Verifica antes de aprobar o desembolsar para no pagar dos veces.`;
}
