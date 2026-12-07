export const dynamic = 'force-dynamic';
export const maxDuration = 30;
import { NextResponse } from 'next/server';
import { getRindeViajesData, getGastoImagen, isGuid } from '../../../../lib/rindeViajesClient.js';
import { generarPlanillaMovilidad } from '../../../../lib/planillaMovilidad.js';

const ORIGEN_TAXI = 683480003;

/** GET /api/rindeviajes/planilla?viajeId=… → Excel "Planilla por gasto de movilidad" con los taxis del viaje. */
export async function GET(request) {
  const viajeId = new URL(request.url).searchParams.get('viajeId');
  if (!isGuid(viajeId)) {
    return NextResponse.json({ success: false, error: 'Falta el viaje' }, { status: 400 });
  }
  try {
    const { viajes, gastos } = await getRindeViajesData();
    const viaje = viajes.find(v => v.id === viajeId);
    if (!viaje) return NextResponse.json({ success: false, error: 'No se encontró el viaje' }, { status: 404 });

    const taxis = gastos
      .filter(g => g.viajeId === viajeId && g.origenCodigo === ORIGEN_TAXI && g.estado !== 'Rechazado')
      .sort((a, b) => String(a.fecha || '').localeCompare(String(b.fecha || '')) || String(a.creado || '').localeCompare(String(b.creado || '')));
    if (taxis.length === 0) {
      return NextResponse.json({ success: false, error: 'Este viaje no tiene gastos de taxi' }, { status: 404 });
    }

    // Firma: la del último taxi reportado que la tenga
    let firma = null;
    const porReciente = taxis.filter(t => t.tieneImagen).sort((a, b) => String(b.creado || '').localeCompare(String(a.creado || '')));
    for (const t of porReciente) {
      firma = (await getGastoImagen(t.id))?.buffer || null;
      if (firma) break;
    }

    const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date());
    const { buffer, nombreArchivo, avisos } = await generarPlanillaMovilidad({ viaje, taxis, firma, hoy });

    return new NextResponse(buffer, {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${nombreArchivo}"`,
        'X-Planilla-Avisos': encodeURIComponent(avisos.join(' ')),
        'Cache-Control': 'no-store'
      }
    });
  } catch (error) {
    console.error('[RindeViajes/Planilla] Error:', error.response?.data || error.message);
    return NextResponse.json({ success: false, error: 'No se pudo generar la planilla de movilidad' }, { status: 500 });
  }
}
