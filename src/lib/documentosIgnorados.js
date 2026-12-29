// Memoria de los adjuntos ya revisados que no generan registro (guías, copias del mismo comprobante).
// Se guardan por la huella de su contenido, para no volver a leerlos con IA en cada sincronización.
// Es solo un ahorro: si Supabase falla, el documento se vuelve a revisar y el resultado es el mismo.
import { getSupabaseAdmin } from './supabaseClient.js';

const BUCKET = 'panel-rindegastos-buzon-documentos';
const ruta = (h) => `ignorados/${h}.json`;

export async function estaIgnorado(h) {
  try {
    const { data } = await getSupabaseAdmin().storage.from(BUCKET).download(ruta(h));
    return Boolean(data);
  } catch {
    return false;
  }
}

export async function recordarIgnorado(h, motivo) {
  try {
    const supabase = getSupabaseAdmin();
    const cuerpo = Buffer.from(JSON.stringify({ motivo, fecha: new Date().toISOString() }));
    const subir = () => supabase.storage.from(BUCKET).upload(ruta(h), cuerpo, { contentType: 'application/json', upsert: true });
    let { error } = await subir();
    if (error && /not.?found/i.test(error.message)) {
      await supabase.storage.createBucket(BUCKET, { public: false });
      ({ error } = await subir());
    }
    if (error) console.warn('[DocumentosIgnorados] No se pudo recordar el documento:', error.message);
  } catch (error) {
    console.warn('[DocumentosIgnorados] No se pudo recordar el documento:', error.message);
  }
}
