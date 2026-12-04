// ── "Sí" y "no" a secas, escritos o dichos ───────────────────────────────
//
// Solo respuestas CORTAS y claras. Cualquier otra cosa ("sí, pero cámbiale el
// precio") va a la IA: no puede ejecutar lo que la persona quiso corregir.
// Hablando se dice más largo («sí, confírmalo», «sí, anótalo»): van también.

const pelar = (t) => String(t || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/[.,;:!¡¿?]/g, ' ').replace(/\s+/g, ' ').trim();

const SI = /^(si+|sip|sii+|ok|okey|okay|dale|ya|listo|confirmo|confirmar|confirmado|confirmalo|confirmala|correcto|exacto|perfecto|hazlo|adelante|de acuerdo|estoy seguro|estoy segura|obvio|claro)$/;
const SI_LARGO = /^(si+|sip|dale|ok|okey|ya|claro)( (si|dale|ok|seguro|segura|estoy seguro|estoy segura|por favor|porfa|confirmo|confirmar|correcto|hazlo|borralo|borrala|borra|eliminalo|eliminala|crealo|creala|crea|ingresalo|ingresala|registralo|registrala|aplicalo|es ese|ese mismo|adelante|gracias|confirmalo|confirmala|anotalo|anotala|guardalo|guardala|agendalo|agendala|perfecto))+$/;
const NO = /^(no|nop|nopo|cancela|cancelar|cancelalo|dejalo|olvidalo|mejor no|no gracias|todavia no|aun no|no no)$/;

/** 'si' | 'no' | null */
export function respuestaCorta(texto) {
    if (/[?¿]/.test(String(texto))) return null;   // "¿sí?" es una pregunta
    const t = pelar(texto);
    if (NO.test(t)) return 'no';
    if (SI.test(t) || SI_LARGO.test(t)) return 'si';
    return null;
}
