// Trabajadores que usan Rinde Viajes y su empresa (fuente: LISTA.xlsx de Finanzas, 07/12/2026).
// El DNI no se repite aquí: sale de employeeDni.js.
// Para agregar a alguien: nombre como "NOMBRES APELLIDOS" y la empresa.
import { resolveEmployeeDni } from './employeeDni.js';

export const EMPRESAS = {
  BLISSCORP: { razonSocial: 'BLISSCORP S.A.C.', ruc: '20609292785' },
  SKINBLISS: { razonSocial: 'SKINBLISS S.A.C.', ruc: '20609797488' }
};

const TRABAJADORES = [
  { nombre: 'JOHANA CECILIA JAVIER TRONCOS', empresa: 'SKINBLISS' },
  { nombre: 'LUIS MIGUEL SOLIS CUBAS', empresa: 'SKINBLISS' },
  { nombre: 'SHAARON TYNE ORE ROSARIO', empresa: 'BLISSCORP' },
  { nombre: 'YAHAIRA CASTRO ITURREGUI', empresa: 'BLISSCORP' },
  { nombre: 'ELLEN ESTRELLA VILLEGAS VILLALOBOS', empresa: 'BLISSCORP' },
  { nombre: 'GIULIANA GIORGI ZUSANIBAR CARRASCO', empresa: 'BLISSCORP' }
];

const tokens = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().split(/[^A-Z]+/).filter(t => t.length > 2);

/**
 * Datos del trabajador de un viaje: nombre completo, empresa y DNI.
 * Se reconoce por el nombre (al menos dos palabras en común) o, para Giuliana y similares, por el apellido del correo.
 * @returns {{ nombre: string, empresa: string | null, dni: string | null } | null}
 */
export function trabajadorDeViaje(colaborador, email = '') {
  const buscado = tokens(colaborador);
  const usuario = String(email || '').split('@')[0].toLowerCase();
  const hallado = TRABAJADORES.find(t => {
    const propios = tokens(t.nombre);
    if (buscado.filter(x => propios.includes(x)).length >= 2) return true;
    // correo corporativo: inicial del nombre + primer apellido (ej. gzusanibar, lsolis)
    return propios.length >= 3 && usuario === `${propios[0][0]}${propios[propios.length - 2]}`.toLowerCase();
  });
  if (hallado) {
    // employeeDni.js guarda "APELLIDOS NOMBRES": coincide por palabras, en cualquier orden
    return { nombre: hallado.nombre, empresa: hallado.empresa, dni: resolveEmployeeDni(hallado.nombre)?.dni || null };
  }
  const dni = resolveEmployeeDni(colaborador);
  return dni ? { nombre: dni.nombre, empresa: null, dni: dni.dni } : null;
}
