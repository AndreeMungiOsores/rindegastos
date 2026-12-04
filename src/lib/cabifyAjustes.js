// Ajustes de facturación de Cabify: no son viajes.
//
// Cuando Cabify corrige una venta (ej. "rectification of BXL2-0001081, sale issued without IGV") emite:
//   - una RECTIFICACIÓN (serie BRL…, monto negativo, sin datos de viaje) que anula la venta original;
//   - la venta original queda ANULADA (ya no cuenta: la rectificación la cancela);
//   - una REEMISIÓN con otra serie (ej. BXL1…) que repite el mismo viaje y es la que vale;
//   - a veces un AJUSTE en bloque (venta sin viaje, negativa y su reemisión positiva) que anula y reemplaza varias ventas juntas.
// Todo esto se separa de la lista de viajes (no cuenta en viajes, promedios, insights ni atribución) y se muestra aparte.
// Los montos siguen cuadrando: original + rectificación = 0 y el ajuste en bloque se anula consigo mismo.

const campos = (r) => ({
  ticket: String(r.ticketCode ?? r.ticket_code ?? ''),
  journeyId: r.journeyId ?? r.journey_id ?? '',
  startAt: r.startAt ?? r.start_at ?? '',
  description: String(r.description ?? ''),
  total: Number(r.totalPEN ?? r.total_pen ?? 0)
});

/** Ticket de la venta que rectifica una nota de rectificación, o null si la fila no es una rectificación. */
export function ticketRectificado(r) {
  const c = campos(r);
  const m = c.description.match(/rectification of\s+([A-Z0-9-]+)/i);
  if (m) return m[1].toUpperCase();
  if (/^BR[A-Z0-9]*-\d+$/i.test(c.ticket) && !c.journeyId && !c.startAt) return '';
  return null;
}

/** Venta sin viaje asociado (ajuste en bloque de Cabify): sin journey ni hora de inicio. Los viajes cargados desde Excel traen hora de inicio. */
const esVentaSinViaje = (r) => {
  const c = campos(r);
  return !c.journeyId && !c.startAt;
};

/** Grupo de servicio de una fila de ajuste, por la serie del ticket: las series BXL/BRL son de envíos (delivery). */
const grupoPorSerie = (ticket) => (/^B[XR]L/i.test(ticket) ? 'delivery' : 'taxi');

/**
 * Clasifica filas de viajes (formato del portal o filas crudas de Supabase).
 * @returns {Map<string, { tipo: 'rectificacion'|'anulada'|'ajuste'|'reemision', rectifica?: string, rectificadaPor?: string, reemplazaA?: string, conOriginal?: boolean }>} por ticket
 */
export function clasificarAjustesCabify(rows) {
  const out = new Map();
  const porTicket = new Map(rows.map(r => [campos(r).ticket, r]));

  for (const r of rows) {
    const c = campos(r);
    const rect = ticketRectificado(r);
    if (rect !== null) {
      const original = rect ? porTicket.get(rect) : null;
      out.set(c.ticket, { tipo: 'rectificacion', rectifica: rect || null, conOriginal: Boolean(original) });
      if (original) out.set(rect, { tipo: 'anulada', rectificadaPor: c.ticket });
    } else if (esVentaSinViaje(r)) {
      out.set(c.ticket, { tipo: 'ajuste' });
    }
  }

  // Reemisión: otra venta con el mismo viaje que una anulada
  const anuladasPorViaje = new Map();
  for (const [ticket, info] of out) {
    if (info.tipo !== 'anulada') continue;
    const j = campos(porTicket.get(ticket)).journeyId;
    if (j) anuladasPorViaje.set(j, ticket);
  }
  for (const r of rows) {
    const c = campos(r);
    if (out.has(c.ticket) || !c.journeyId) continue;
    const orig = anuladasPorViaje.get(c.journeyId);
    if (orig && orig !== c.ticket) out.set(c.ticket, { tipo: 'reemision', reemplazaA: orig });
  }
  return out;
}

const EXCLUIDOS = new Set(['rectificacion', 'anulada', 'ajuste']);

/** Filas crudas de Supabase sin los ajustes de facturación (para Insights). */
export function sinAjustesCabify(rows) {
  const clas = clasificarAjustesCabify(rows);
  return rows.filter(r => !EXCLUIDOS.has(clas.get(campos(r).ticket)?.tipo));
}

/**
 * Separa los viajes del portal en viajes reales y ajustes de facturación.
 * Los viajes reemitidos quedan en `viajes` con `reemplazaA`.
 * @template {{ ticketCode: string, serviceGroup?: string, totalPEN: number }} J
 * @param {J[]} journeys
 * @returns {{ viajes: J[], ajustes: (J & { ajuste: object })[] }}
 */
export function separarAjustesCabify(journeys) {
  const clas = clasificarAjustesCabify(journeys);
  const porTicket = new Map(journeys.map(j => [j.ticketCode, j]));
  const viajes = [];
  const ajustes = [];
  for (const j of journeys) {
    const info = clas.get(j.ticketCode);
    if (info && EXCLUIDOS.has(info.tipo)) {
      const base = info.tipo === 'rectificacion' && info.rectifica ? porTicket.get(info.rectifica) : null;
      ajustes.push({
        ...j,
        serviceGroup: base?.serviceGroup || grupoPorSerie(j.ticketCode),
        anomaly: { isAnomaly: false, reason: null },
        ajuste: info
      });
    } else if (info?.tipo === 'reemision') {
      viajes.push({ ...j, reemplazaA: info.reemplazaA });
    } else {
      viajes.push(j);
    }
  }
  return { viajes, ajustes };
}

/**
 * Monto de las rectificaciones cuya venta original no está en el período consultado (se anuló una venta de otro mes):
 * ese monto sí debe restarse del total para que el período cuadre. No cuenta como viaje.
 */
export function montoRectificacionesSinOriginal(ajustes) {
  return Math.round(ajustes
    .filter(a => a.ajuste?.tipo === 'rectificacion' && a.ajuste.rectifica && !a.ajuste.conOriginal)
    .reduce((s, a) => s + (Number(a.totalPEN) || 0), 0) * 100) / 100;
}
