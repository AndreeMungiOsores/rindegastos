// Dos sincronizaciones del buzón pueden correr a la vez (varias personas con el portal abierto, el botón Sincronizar, la tarea diaria)
// y cada una lee la lista de registros solo al empezar, así que ninguna ve lo que crea la otra. Estos controles evitan el duplicado.
import { findExpensesByHuella } from './dataverseClient.js';

const normNum = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const digits = (v) => String(v || '').replace(/[^0-9]/g, '');
const normName = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

/** Otro registro con el mismo comprobante: mismo número y mismo RUC (o, si falta algún RUC, mismo monto y proveedor). */
export function buscarMismoComprobante(registros, { id, numero, ruc, monto, comercio }) {
  if (!normNum(numero)) return null;
  return registros.find(e => {
    if (e.cr168_reportedegastosid === id) return false;
    if (normNum(e.cr168_numerodecomprobante) !== normNum(numero)) return false;
    const eRuc = digits(e.cr168_rucdelcomercio);
    if (eRuc && digits(ruc)) return eRuc === digits(ruc);
    const mismoMonto = Math.abs(Number(e.cr168_montototalincluyendoigv || 0) - Number(monto || 0)) < 0.01;
    return mismoMonto && normName(e.cr168_nombredelcomercio) === normName(comercio);
  }) || null;
}

/**
 * Un registro cuya lectura se completa en una pasada posterior solo se descarta si nadie lo ha trabajado
 * (sin lectura previa, sin aprobar, sin voucher ni ID de desembolso) y el otro es más antiguo.
 */
export function sePuedeDescartarRepetido(registro, original) {
  return Boolean(original)
    && registro.cr168_ia_procesado !== true
    && !registro.cr168_aprobado
    && !registro.cr168_voucher_desembolso_name
    && !registro.cr168_id_desembolso
    && String(original.createdon || '') < String(registro.createdon || '');
}

/** ¿Alguna otra sincronización ya registró este PDF mientras esta corría? */
export async function documentoYaRegistrado(huella) {
  try {
    return (await findExpensesByHuella(huella)).length > 0;
  } catch (error) {
    console.warn('[BuzonConcurrencia] No se pudo consultar si el PDF ya existía:', error.message);
    return false;
  }
}

/**
 * Se llama justo después de crear un registro. Si otra sincronización creó antes uno con el mismo archivo (misma huella), este es la copia sobrante.
 * Gana el más antiguo (a igual hora, el de menor ID), así dos ejecuciones simultáneas llegan siempre a la misma conclusión.
 * @returns {Promise<{esCopia: boolean, originalId: string|null}>}
 */
export async function esCopiaPosterior(expenseId, huella) {
  try {
    const registros = await findExpensesByHuella(huella);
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
