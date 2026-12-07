// Planilla por gasto de movilidad (taxis de un viaje de Rinde Viajes) en el formato de contabilidad.
// Parte de una plantilla en blanco (plantillas/planilla-movilidad.xlsx) y copia su diseño a una hoja nueva,
// para que quepan todos los taxis del viaje aunque superen las 9 filas del formato.
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import path from 'path';
import { trabajadorDeViaje, EMPRESAS } from './viajeTrabajadores.js';

const PLANTILLA = path.join(process.cwd(), 'src', 'lib', 'plantillas', 'planilla-movilidad.xlsx');
const FILA_PRIMERA = 19;   // primera fila de gastos en la plantilla
const FILA_ULTIMA = 27;    // última
const FILAS_BASE = FILA_ULTIMA - FILA_PRIMERA + 1;
const MESES = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SETIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];

/**
 * Número de planilla: estable y único por viaje, para que no se registre dos veces el mismo gasto.
 * Año de inicio (2 dígitos) + correlativo del viaje (VJ-1008 → 261008).
 */
export function numeroDePlanilla(viaje) {
  const anio = String(viaje.fechaInicio || viaje.creado || '').slice(2, 4);
  const correlativo = String(viaje.codigo || '').replace(/\D/g, '');
  return `${anio}${correlativo || String(viaje.id || '').replace(/\W/g, '').slice(0, 6).toUpperCase()}`;
}

const periodoDe = (fechas) => {
  const meses = [...new Set(fechas.filter(Boolean).map(f => f.slice(0, 7)))].sort();
  return meses.map(m => MESES[Number(m.slice(5, 7)) - 1]).join(' - ');
};

/** Firma lista para pegar: fondo blanco, sin márgenes sobrantes, con sus proporciones. */
async function prepararFirma(buffer, maxAncho = 170, maxAlto = 70) {
  const base = await sharp(buffer).flatten({ background: '#ffffff' }).toBuffer();
  let recortada = base;
  try { recortada = await sharp(base).trim().toBuffer(); } catch { /* imagen uniforme: se usa tal cual */ }
  const png = await sharp(recortada).png().toBuffer();
  const { width, height } = await sharp(png).metadata();
  const escala = Math.min(maxAncho / width, maxAlto / height);
  return { png, ancho: Math.round(width * escala), alto: Math.round(height * escala) };
}

const clonarEstilo = (estilo) => JSON.parse(JSON.stringify(estilo || {}));

/**
 * @param {{ viaje: object, taxis: object[], firma: Buffer | null, hoy: string }} datos `hoy` en formato YYYY-MM-DD (Lima)
 * @returns {Promise<{ buffer: Buffer, nombreArchivo: string, avisos: string[] }>}
 */
export async function generarPlanillaMovilidad({ viaje, taxis, firma, hoy }) {
  const plantilla = new ExcelJS.Workbook();
  await plantilla.xlsx.readFile(PLANTILLA);
  const origen = plantilla.worksheets[0];

  const libro = new ExcelJS.Workbook();
  libro.creator = 'Portal Finanzas';
  const extra = Math.max(0, taxis.length - FILAS_BASE);
  const destinoDe = (fila) => (fila <= FILA_ULTIMA ? fila : fila + extra);

  const hoja = libro.addWorksheet('Planilla de movilidad', {
    pageSetup: { ...origen.pageSetup, printArea: `B3:N${40 + extra}` },
    views: origen.views
  });
  origen.columns.forEach((col, i) => { if (col.width) hoja.getColumn(i + 1).width = col.width; });

  // Copia de celdas (valor + estilo), desplazando lo que va debajo de la tabla
  for (let r = 1; r <= origen.rowCount; r++) {
    const fila = origen.getRow(r);
    const nueva = hoja.getRow(destinoDe(r));
    if (fila.height) nueva.height = fila.height;
    for (let c = 1; c <= origen.columnCount; c++) {
      const celda = fila.getCell(c);
      const destino = nueva.getCell(c);
      destino.style = clonarEstilo(celda.style);
      if (!(celda.isMerged && celda.master !== celda)) destino.value = celda.value;
    }
  }
  // Filas adicionales con el mismo diseño que una fila de gasto
  for (let i = 0; i < extra; i++) {
    const modelo = origen.getRow(FILA_ULTIMA - 1);
    const nueva = hoja.getRow(FILA_ULTIMA + 1 + i);
    if (modelo.height) nueva.height = modelo.height;
    for (let c = 1; c <= origen.columnCount; c++) nueva.getCell(c).style = clonarEstilo(modelo.getCell(c).style);
  }

  // Celdas combinadas (sin pisar el estilo de cada celda, para conservar los bordes del formato)
  const combinar = (rango) => (hoja.mergeCellsWithoutStyle ? hoja.mergeCellsWithoutStyle(rango) : hoja.mergeCells(rango));
  for (const rango of origen.model.merges || []) {
    const [, c1, r1, c2, r2] = rango.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
    if (Number(r1) >= FILA_PRIMERA && Number(r1) <= FILA_ULTIMA) continue; // las filas de gasto se combinan abajo
    combinar(`${c1}${destinoDe(Number(r1))}:${c2}${destinoDe(Number(r2))}`);
  }
  const ultimaFilaGasto = FILA_ULTIMA + extra;
  for (let r = FILA_PRIMERA; r <= ultimaFilaGasto; r++) {
    // La primera fila del formato trae letra más grande: se uniforman todas las filas de gasto
    for (const col of ['F', 'G', 'J']) {
      const celda = hoja.getCell(`${col}${r}`);
      celda.font = { ...(celda.font || {}), name: 'Arial', size: 9, bold: true };
    }
    combinar(`G${r}:I${r}`);
    combinar(`J${r}:K${r}`);
  }

  const avisos = [];
  const trabajador = trabajadorDeViaje(viaje.colaborador, viaje.colaboradorEmail);
  const empresa = trabajador?.empresa ? EMPRESAS[trabajador.empresa] : null;
  if (!empresa) avisos.push(`No se conoce la empresa de ${viaje.colaborador}: la razón social y el RUC quedaron vacíos.`);
  if (!trabajador?.dni) avisos.push(`No se conoce el DNI de ${viaje.colaborador}.`);
  if (!firma) avisos.push('Ningún taxi del viaje tiene firma guardada.');

  // Cabecera
  hoja.getCell('M6').value = numeroDePlanilla(viaje);
  hoja.getCell('F8').value = empresa?.razonSocial || '';
  hoja.getCell('F9').value = empresa ? Number(empresa.ruc) : '';
  const [a, m, d] = hoy.split('-').map(Number);
  hoja.getCell('J8').value = new Date(Date.UTC(a, m - 1, d));
  hoja.getCell('J8').numFmt = 'dd/mm/yyyy';
  hoja.getCell('F11').value = periodoDe(taxis.map(t => t.fecha));
  hoja.getCell('G14').value = trabajador?.nombre || String(viaje.colaborador || '').toUpperCase();
  hoja.getCell('G15').value = trabajador?.dni || '';

  // Detalle: un taxi por fila (Tope y Exceso se dejan como en el formato)
  taxis.forEach((t, i) => {
    const r = FILA_PRIMERA + i;
    const [anio, mes, dia] = String(t.fecha || '').split('-');
    hoja.getCell(`C${r}`).value = dia ? Number(dia) : '';
    hoja.getCell(`D${r}`).value = mes ? Number(mes) : '';
    hoja.getCell(`E${r}`).value = anio ? Number(anio.slice(2)) : '';
    hoja.getCell(`F${r}`).value = String(t.comentario || '').trim().toUpperCase();
    hoja.getCell(`G${r}`).value = String(t.ciudad && t.ciudad !== '—' ? t.ciudad : '').toUpperCase();
    hoja.getCell(`J${r}`).value = t.monto;
    hoja.getCell(`J${r}`).numFmt = '#,##0.00';
    hoja.getCell(`F${r}`).alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    if (String(t.comentario || '').length > 38) hoja.getRow(r).height = 27;
  });

  const total = Math.round(taxis.reduce((s, t) => s + (Number(t.monto) || 0), 0) * 100) / 100;
  hoja.getCell(`J${destinoDe(28)}`).value = { formula: `SUM(J${FILA_PRIMERA}:J${ultimaFilaGasto})`, result: total };

  // Firma sobre la línea "Firma del Trabajador"
  if (firma) {
    const { png, ancho, alto } = await prepararFirma(firma);
    const id = libro.addImage({ buffer: png, extension: 'png' });
    hoja.addImage(id, { tl: { col: 8.1, row: destinoDe(29) - 1 + 0.1 }, ext: { width: ancho, height: alto }, editAs: 'oneCell' });
  }

  const limpio = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9-]+/g, '_').replace(/^_+|_+$/g, '');
  return {
    buffer: Buffer.from(await libro.xlsx.writeBuffer()),
    nombreArchivo: `Planilla_Movilidad_${limpio(viaje.codigo || numeroDePlanilla(viaje))}_${limpio(viaje.colaborador)}.xlsx`,
    avisos
  };
}
