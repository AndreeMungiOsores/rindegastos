// Dos sincronizaciones del buzón pueden correr a la vez (varias personas con el portal abierto, el botón Sincronizar, la tarea diaria)
// y cada una lee la lista de registros solo al empezar, así que ninguna ve lo que crea la otra. Estos controles evitan el duplicado.
import { findExpensesByPdfName } from './dataverseClient.js';

/** ¿Alguna otra sincronización ya registró este PDF mientras esta corría? */
export async function pdfYaRegistrado(pdfFileName) {
  try {
    return (await findExpensesByPdfName(pdfFileName)).length > 0;
  } catch (error) {
    console.warn('[BuzonConcurrencia] No se pudo consultar si el PDF ya existía:', error.message);
    return false;
  }
}

/**
 * Se llama justo después de crear un registro. Si otra sincronización creó antes uno con el mismo PDF, este es la copia sobrante.
 * Gana el más antiguo (a igual hora, el de menor ID), así dos ejecuciones simultáneas llegan siempre a la misma conclusión.
 * @returns {Promise<{esCopia: boolean, originalId: string|null}>}
 */
export async function esCopiaPosterior(expenseId, pdfFileName) {
  try {
    const registros = await findExpensesByPdfName(pdfFileName);
    const mio = registros.find(r => r.id === expenseId);
    if (!mio) return { esCopia: false, originalId: null }; // no se puede comparar: se deja seguir
    const anterior = registros
      .filter(r => r.id !== expenseId && (r.createdon < mio.createdon || (r.createdon === mio.createdon && r.id < mio.id)))
      .sort((a, b) => (a.createdon < b.createdon ? -1 : a.createdon > b.createdon ? 1 : a.id < b.id ? -1 : 1))[0];
    return anterior ? { esCopia: true, originalId: anterior.id } : { esCopia: false, originalId: null };
  } catch (error) {
    console.warn('[BuzonConcurrencia] No se pudo comprobar si el registro es una copia:', error.message);
    return { esCopia: false, originalId: null };
  }
}
