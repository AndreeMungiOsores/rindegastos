// Estandariza la razón social de los registros recientes de Dataverse (RindeGastos y buzón de proveedores) con el padrón de SUNAT.
// Pensado para engancharse al cron de enriquecimiento: es barato (una consulta por RUC distinto, con caché) y nunca rompe el proceso que lo llama.
import axios from 'axios';
import { getAccessToken } from './tokenManager.js';
import { updateExpense } from './dataverseClient.js';
import { resolverComercio } from './sunatRucClient.js';

const DATAVERSE_BASE_URL = 'https://org1123c726.api.crm2.dynamics.com/api/data/v9.2';

/**
 * Revisa los registros con RUC creados en los últimos `dias` días y reemplaza el nombre del comercio por el del padrón.
 * La ventana de varios días sirve de reintento si la API de RUC falló en una corrida anterior.
 * @param {{ dias?: number, maxRegistros?: number, presupuestoMs?: number, simular?: boolean }} [opts]
 */
export async function estandarizarRazonSocialReciente({ dias = 7, maxRegistros = 80, presupuestoMs = 15000, simular = false } = {}) {
  if (!process.env.SUNAT_RUC_API_URL || !process.env.SUNAT_RUC_API_KEY) return { omitido: 'SIN_CREDENCIALES_RUC' };

  const inicio = Date.now();
  const token = await getAccessToken();
  const desde = new Date(Date.now() - dias * 86400000).toISOString();
  const campos = 'cr168_reportedegastosid,cr168_nombredelcomercio,cr168_rucdelcomercio';
  const filtro = `createdon ge ${desde} and cr168_rucdelcomercio ne null`;
  const url = `${DATAVERSE_BASE_URL}/cr168_reportedegastoses?%24select=${campos}&%24filter=${encodeURIComponent(filtro)}&%24orderby=createdon desc&%24top=${maxRegistros}`;

  const lista = await axios.get(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'OData-MaxVersion': '4.0', 'OData-Version': '4.0' },
    timeout: 20000
  });
  const registros = lista.data?.value || [];

  const resumen = { revisados: 0, actualizados: 0, rucCorregidos: 0, omitidos: 0, errores: 0, simulado: simular, cambios: [] };
  for (let i = 0; i < registros.length; i += 5) {
    if (Date.now() - inicio > presupuestoMs) { resumen.cortadoPorTiempo = true; break; }
    await Promise.all(registros.slice(i, i + 5).map(async e => {
      resumen.revisados++;
      try {
        const nombre = String(e.cr168_nombredelcomercio ?? '').trim();
        const r = await resolverComercio({ ruc: e.cr168_rucdelcomercio, nombre });
        if (r.action === 'skip') { resumen.omitidos++; return; }
        if (r.action === 'keep') return;
        const patch = { cr168_nombredelcomercio: r.nombre };
        if (r.rucCorregido) patch.cr168_rucdelcomercio = r.ruc;
        if (!simular) await updateExpense(e.cr168_reportedegastosid, patch);
        resumen.actualizados++;
        if (r.rucCorregido) resumen.rucCorregidos++;
        resumen.cambios.push({ id: e.cr168_reportedegastosid, antes: nombre, despues: r.nombre });
      } catch (err) {
        resumen.errores++;
        console.error('[RazonSocial] Error con el registro', e.cr168_reportedegastosid, err.message);
      }
    }));
  }
  return resumen;
}

/**
 * Lo mismo para RindeViajes (tabla rin_gasto: rin_proveedor / rin_ruc). Esos gastos los registra la Power App,
 * así que el proveedor llega como lo leyó la foto ("anden health", "+ Holiday Inn...") y aquí se pasa a razón social SUNAT.
 * @param {{ dias?: number | null, maxRegistros?: number, presupuestoMs?: number, simular?: boolean }} [opts] `dias: null` revisa todo el histórico.
 */
export async function estandarizarRazonSocialRindeViajes({ dias = 7, maxRegistros = 80, presupuestoMs = 15000, simular = false } = {}) {
  if (!process.env.SUNAT_RUC_API_URL || !process.env.SUNAT_RUC_API_KEY) return { omitido: 'SIN_CREDENCIALES_RUC' };

  const inicio = Date.now();
  const token = await getAccessToken();
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'OData-MaxVersion': '4.0', 'OData-Version': '4.0' };
  const desde = dias == null ? null : new Date(Date.now() - dias * 86400000).toISOString();
  const filtro = `${desde ? `createdon ge ${desde} and ` : ''}rin_ruc ne null`;
  const url = `${DATAVERSE_BASE_URL}/rin_gastos?%24select=rin_gastoid,rin_proveedor,rin_ruc&%24filter=${encodeURIComponent(filtro)}&%24orderby=createdon desc&%24top=${maxRegistros}`;
  const registros = (await axios.get(url, { headers, timeout: 20000 })).data?.value || [];

  const resumen = { revisados: 0, actualizados: 0, rucCorregidos: 0, omitidos: 0, errores: 0, simulado: simular, cambios: [] };
  for (let i = 0; i < registros.length; i += 5) {
    if (Date.now() - inicio > presupuestoMs) { resumen.cortadoPorTiempo = true; break; }
    await Promise.all(registros.slice(i, i + 5).map(async g => {
      resumen.revisados++;
      try {
        const nombre = String(g.rin_proveedor ?? '').trim();
        const r = await resolverComercio({ ruc: g.rin_ruc, nombre });
        if (r.action === 'skip') { resumen.omitidos++; return; }
        if (r.action === 'keep') return;
        const patch = { rin_proveedor: r.nombre };
        if (r.rucCorregido) patch.rin_ruc = r.ruc;
        if (!simular) {
          await axios.patch(`${DATAVERSE_BASE_URL}/rin_gastos(${g.rin_gastoid})`, patch, {
            headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
            timeout: 20000
          });
        }
        resumen.actualizados++;
        if (r.rucCorregido) resumen.rucCorregidos++;
        resumen.cambios.push({ id: g.rin_gastoid, antes: nombre, despues: r.nombre, ruc_antes: g.rin_ruc, ruc_despues: patch.rin_ruc ?? g.rin_ruc });
      } catch (err) {
        resumen.errores++;
        console.error('[RazonSocial] Error con el gasto de RindeViajes', g.rin_gastoid, err.response?.data?.error?.message || err.message);
      }
    }));
  }
  return resumen;
}
