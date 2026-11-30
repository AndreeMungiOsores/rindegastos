/**
 * Verificación de que un voucher bancario corresponde al colaborador del gasto.
 *
 * El voucher dice a quién se transfirió ("MURAKAMI FUNG ADRIAN MARCEL") y el gasto tiene al colaborador ("Adrián Marcel Murakami Fung").
 * Si no coinciden, el N° de operación NO se escribe solo: un número equivocado es peor que un número vacío, porque finanzas
 * confiaría en él (caso real: gastos de otra persona quedaron con la operación de Adrián).
 */

const quitarTildes = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
const PARTICULAS = new Set(['DE', 'DEL', 'LA', 'LAS', 'LOS', 'Y', 'SAC', 'SA', 'EIRL']);

/** Palabras significativas de un nombre: sin tildes, en mayúsculas, sin partículas ni palabras de 1 letra. */
export function tokensDeNombre(nombre) {
  return quitarTildes(nombre)
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !PARTICULAS.has(t));
}

/**
 * ¿El beneficiario del voucher es el colaborador del gasto?
 * - Si el voucher no trae beneficiario (o el gasto no trae colaborador) no hay con qué comparar: se acepta.
 * - Si hay datos, deben compartir al menos 2 palabras del nombre (o 1, si algún nombre tiene una sola palabra).
 * @returns {{ coincide: boolean, comparable: boolean }}
 */
export function beneficiarioCoincide(vendedor, beneficiario) {
  const a = new Set(tokensDeNombre(vendedor));
  const b = new Set(tokensDeNombre(beneficiario));
  if (a.size === 0 || b.size === 0) return { coincide: true, comparable: false };
  let comunes = 0;
  for (const t of a) if (b.has(t)) comunes++;
  const necesarios = Math.min(2, a.size, b.size);
  return { coincide: comunes >= necesarios, comparable: true };
}
