import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  serverTimestamp,
  Timestamp
} from 'firebase/firestore';
import { app } from './firebase';

export const db = getFirestore(app);

export interface SuscriptorDocument {
  uid: string;
  email: string;
  estado: 'pendiente_pago' | 'activo' | 'en_gracia' | 'suspendido' | 'vencido' | 'cancelado';
  plan: string | null;
  fechaAlta: Timestamp | any;
  venceEl: string | null;
  // Campos comerciales Mercado Pago y PerÃ­odo de Gracia
  modalidadComercial?: 'manual_30d' | 'preapproval' | null;
  mpPreapprovalId?: string | null;
  mpPreferenceId?: string | null;
  mpExternalReference?: string | null;
  ultimoPagoId?: string | null;
  ultimaTarifaConsultada?: number | null;
  ultimaSolicitudPagoEl?: string | null;
  fechaUltimoPago?: string | null;
  fechaProximoPago?: string | null;
  fechaInicioGracia?: string | null;
  precioContratado?: number | null;
  moneda?: string | null;
  canceladoEl?: string | null;
  ultimoReembolsoEl?: string | null;
  ultimoMotivoReversion?: string | null;
}

export interface AceptacionContratoDocument {
  uid: string;
  versionContrato: string;
  urlContrato: string;
  aceptado: boolean;
  fechaAceptacion: Timestamp | any;
}

export interface AceptacionResult {
  success: boolean;
  doc: AceptacionContratoDocument | null;
  error?: string;
  isPermissionError?: boolean;
}

export interface SyncResult {
  success: boolean;
  doc: SuscriptorDocument | null;
  alreadyExisted: boolean;
  error?: string;
  isPermissionError?: boolean;
}

/**
 * Traduce errores tÃ©cnicos de Firestore a explicaciones claras en espaÃ±ol.
 */
export function getFirestoreErrorMessage(error: any): { message: string; isPermissionError: boolean } {
  const code = error?.code || '';
  if (code === 'permission-denied') {
    return {
      message: 'Acceso denegado por las reglas de seguridad de Firestore. Debes aplicar las reglas de acceso en Firebase Console.',
      isPermissionError: true
    };
  }
  if (code === 'unavailable') {
    return {
      message: 'Servicio de base de datos no disponible temporalmente. Comprueba tu conexiÃ³n.',
      isPermissionError: false
    };
  }
  return {
    message: error?.message || 'Error al comunicar con Cloud Firestore.',
    isPermissionError: false
  };
}

/**
 * Obtiene el documento administrativo de un suscriptor a partir de su UID.
 */
export async function getSubscriberDocument(uid: string): Promise<SuscriptorDocument | null> {
  const docRef = doc(db, 'suscriptores', uid);
  const snap = await getDoc(docRef);
  if (snap.exists()) {
    return snap.data() as SuscriptorDocument;
  }
  return null;
}

/**
 * Asegura la existencia de la ficha administrativa del suscriptor en Firestore:
 * 1. Verifica si ya existe el documento suscriptores/{uid}.
 * 2. Si existe, no lo duplica ni sobreescribe sus campos, retornando los datos actuales.
 * 3. Si no existe, crea la ficha inicial:
 *    - uid: UID de Firebase Auth
 *    - email: Correo autenticado
 *    - estado: "pendiente_pago"
 *    - plan: null
 *    - fechaAlta: serverTimestamp()
 *    - venceEl: null
 */
export async function ensureSubscriberDocument(uid: string, email: string): Promise<SyncResult> {
  const docRef = doc(db, 'suscriptores', uid);

  try {
    // 1. ComprobaciÃ³n previa para evitar duplicados y preservar estado
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      return {
        success: true,
        doc: snap.data() as SuscriptorDocument,
        alreadyExisted: true
      };
    }

    // 2. CreaciÃ³n del documento inicial con campos estrictos
    const newDocData: SuscriptorDocument = {
      uid,
      email: email.trim(),
      estado: 'pendiente_pago',
      plan: null,
      fechaAlta: serverTimestamp(),
      venceEl: null
    };

    await setDoc(docRef, newDocData);

    return {
      success: true,
      doc: newDocData,
      alreadyExisted: false
    };
  } catch (error: any) {
    const parsed = getFirestoreErrorMessage(error);
    return {
      success: false,
      doc: null,
      alreadyExisted: false,
      error: parsed.message,
      isPermissionError: parsed.isPermissionError
    };
  }
}

/**
 * Constantes oficiales del contrato de VEL.
 */
export const OFFICIAL_CONTRACT_URL = 'https://proyecto-vel.blogspot.com/2026/11/terminos-y-condiciones-y-contrato-de-uso.html';
export const CURRENT_CONTRACT_VERSION = '1.2';

/**
 * Identifica si la versiÃ³n actual es un borrador previo no apto para contrataciÃ³n comercial definitiva.
 */
export function isDraftContractVersion(version: string = CURRENT_CONTRACT_VERSION): boolean {
  return version.toLowerCase().includes('draft') || version.toLowerCase().includes('borrador');
}

/**
 * Consulta el registro de aceptaciÃ³n del contrato para una versiÃ³n especÃ­fica (por defecto la versiÃ³n vigente).
 * 1. Primero busca en la subcolecciÃ³n de historial 'suscriptores/{uid}/historial_contratos/{versionContrato}'
 *    para permitir conservar todas las versiones firmadas a lo largo del tiempo.
 * 2. Si no existe, consulta como compatibilidad directa 'aceptaciones_contrato/{uid}'.
 * 3. Valida estrictamente que el documento encontrado corresponda a la versiÃ³n requerida.
 */
export async function getContractAcceptance(
  uid: string,
  targetVersion: string = CURRENT_CONTRACT_VERSION
): Promise<AceptacionContratoDocument | null> {
  if (!uid) return null;

  // 1. Consulta en subcolecciÃ³n inmutable de historial
  const historyRef = doc(db, 'suscriptores', uid, 'historial_contratos', targetVersion);
  const historySnap = await getDoc(historyRef);
  if (historySnap.exists()) {
    const data = historySnap.data() as AceptacionContratoDocument;
    if (data.versionContrato === targetVersion && data.aceptado === true) {
      return data;
    }
  }

  // 2. Consulta en la colecciÃ³n raÃ­z de aceptaciÃ³n
  const legacyRef = doc(db, 'aceptaciones_contrato', uid);
  const legacySnap = await getDoc(legacyRef);
  if (legacySnap.exists()) {
    const data = legacySnap.data() as AceptacionContratoDocument;
    // ComprobaciÃ³n estricta de versiÃ³n vigente: una versiÃ³n draft nunca se equipara a final
    if (data.versionContrato === targetVersion && data.aceptado === true) {
      return data;
    }
  }

  return null;
}

/**
 * Registra formalmente la aceptaciÃ³n del contrato preservando el historial completo.
 * 
 * ARQUITECTURA DE ALMACENAMIENTO:
 * 1. REGISTRO PRINCIPAL (Historial Inmutable):
 *    Se almacena en 'suscriptores/{uid}/historial_contratos/{versionContrato}'.
 *    Al usar la versiÃ³n como ID de documento dentro de la subcolecciÃ³n del suscriptor,
 *    se garantiza que la aceptaciÃ³n de una versiÃ³n (ej: '1.0-draft') NO sobrescribe
 *    ni colisiona con la futura aceptaciÃ³n de otra versiÃ³n (ej: '1.0-final').
 * 
 * 2. REGISTRO DE COMPATIBILIDAD / ESTADO ACTUAL:
 *    Se intenta registrar en 'aceptaciones_contrato/{uid}'. Si ya existe porque las reglas
 *    impiden actualizar documentos (inmutabilidad), la operaciÃ³n principal no falla,
 *    asegurando que el historial del cliente siempre quede acreditado legalmente.
 * 
 * - NO altera el documento administrativo en 'suscriptores/{uid}'.
 */
// Lista de identificadores de cuentas tÃ©cnicas reservadas (identificadas por correo electrÃ³nico)
// NOTA: El UID alfanumÃ©rico generado por Firebase Auth para la cuenta tÃ©cnica no estÃ¡ hardcodeado
// en el cÃ³digo local para no inventar datos. Si se conoce el UID real de la cuenta tÃ©cnica,
// puede agregarse a la lista 'uids'. Mientras tanto, la exclusiÃ³n opera por email verificado.
export const TECHNICAL_ACCOUNTS = {
  emails: ['soporte@vel.com', 'admin@vel.com', 'pb927057@gmail.com'],
  uids: [] as string[]
};

/**
 * Comprueba si una cuenta corresponde a la cuenta tÃ©cnica de prueba de VEL.
 */
export function isTechnicalAccount(uid?: string | null, email?: string | null): boolean {
  if (uid && TECHNICAL_ACCOUNTS.uids.includes(uid)) {
    return true;
  }
  if (email) {
    const em = email.toLowerCase().trim();
    if (TECHNICAL_ACCOUNTS.emails.includes(em) || em.includes('soporte@vel') || em.includes('admin@vel')) {
      return true;
    }
  }
  return false;
}

/**
 * Registra formalmente la aceptaciÃ³n del contrato preservando el historial completo.
 * 
 * ARQUITECTURA DE ALMACENAMIENTO Y GARANTÃAS:
 * 1. PROTECCIÃ“N DE CUENTA TÃ‰CNICA:
 *    Comprueba la cuenta antes de cualquier mutaciÃ³n para evitar registros simulados.
 * 
 * 2. COMPROBACIÃ“N EXCLUSIVA EN EL HISTORIAL PRINCIPAL:
 *    Comprueba directamente 'suscriptores/{uid}/historial_contratos/{versionContrato}'.
 *    NO devuelve Ã©xito basÃ¡ndose en el documento raÃ­z secundario 'aceptaciones_contrato/{uid}'.
 * 
 * 3. DISTINCIÃ“N CLARA DE FECHA DEL SERVIDOR:
 *    Tras setDoc(), recupera el documento para obtener el Timestamp real del servidor.
 *    Si la lectura posterior no logra recuperar el Timestamp, retorna el registro confirmado
 *    con fechaAceptacion: null y dateNotRecovered: true, evitando presentar el centinela local
 *    serverTimestamp() como si fuera una fecha resuelta.
 * 
 * 4. CONCURRENCIA ESTRICTA (Carrera de creaciÃ³n):
 *    Solo si el error recibido corresponde especÃ­ficamente a una denegaciÃ³n por documento existente
 *    ('permission-denied' o 'already-exists'), consulta el historial y retorna Ã©xito si y solo si
 *    el documento existente coincide con UID, versiÃ³n, URL oficial y aceptaciÃ³n afirmativa.
 *    No enmascara errores reales de red ni desconexiones.
 * 
 * - NO altera el documento administrativo en 'suscriptores/{uid}'.
 */
export async function recordContractAcceptance(
  uid: string,
  versionContrato: string = CURRENT_CONTRACT_VERSION,
  urlContrato: string = OFFICIAL_CONTRACT_URL,
  userEmail?: string | null
): Promise<AceptacionResult & { dateNotRecovered?: boolean }> {
  // 1. ProtecciÃ³n de cuenta tÃ©cnica
  if (isTechnicalAccount(uid, userEmail)) {
    return {
      success: false,
      doc: null,
      error: 'OperaciÃ³n bloqueada: La cuenta tÃ©cnica reservada no puede registrarse como un cliente particular.'
    };
  }

  const historyRef = doc(db, 'suscriptores', uid, 'historial_contratos', versionContrato);

  try {
    // 2. ComprobaciÃ³n directa y exclusiva en el historial principal
    const existingSnap = await getDoc(historyRef);
    if (existingSnap.exists()) {
      const existingData = existingSnap.data() as AceptacionContratoDocument;
      if (
        existingData.uid === uid &&
        existingData.versionContrato === versionContrato &&
        existingData.urlContrato === urlContrato &&
        existingData.aceptado === true
      ) {
        return {
          success: true,
          doc: existingData
        };
      }
    }

    // 3. Payload estricto con timestamp de servidor
    const payloadParaGuardar = {
      uid,
      versionContrato,
      urlContrato,
      aceptado: true,
      fechaAceptacion: serverTimestamp()
    };

    // 4. Destino Principal: SubcolecciÃ³n inmutable de historial
    await setDoc(historyRef, payloadParaGuardar);

    // 5. Destino Secundario: Documento de compatibilidad en la raÃ­z (aislado)
    try {
      const legacyRef = doc(db, 'aceptaciones_contrato', uid);
      await setDoc(legacyRef, payloadParaGuardar);
    } catch {
      // Si el documento raÃ­z ya existÃ­a con otra versiÃ³n y las reglas bloquean update,
      // el registro oficial en historial persiste de forma independiente
    }

    // 6. RecuperaciÃ³n posterior para confirmar la fecha real generada por el servidor
    try {
      const snapConfirmado = await getDoc(historyRef);
      if (snapConfirmado.exists()) {
        const docConfirmado = snapConfirmado.data() as AceptacionContratoDocument;
        return {
          success: true,
          doc: docConfirmado
        };
      }
    } catch {
      // La lectura posterior no pudo completarse transitoriamente.
      // Se informa registro confirmado pero con fecha pendiente de recuperaciÃ³n (null).
      return {
        success: true,
        doc: {
          uid,
          versionContrato,
          urlContrato,
          aceptado: true,
          fechaAceptacion: null
        },
        dateNotRecovered: true
      };
    }

    // En caso de que el snap no existiera inmediatamente por latencia de replicaciÃ³n:
    return {
      success: true,
      doc: {
        uid,
        versionContrato,
        urlContrato,
        aceptado: true,
        fechaAceptacion: null
      },
      dateNotRecovered: true
    };
  } catch (error: any) {
    const errorCode = error?.code || '';

    // 7. Manejo especÃ­fico de concurrencia:
    // Solo cuando el error sea denegaciÃ³n por documento ya existente ('permission-denied')
    // se comprueba si la solicitud paralela ya creÃ³ el documento en el historial principal.
    if (errorCode === 'permission-denied' || errorCode === 'already-exists') {
      try {
        const verifySnap = await getDoc(historyRef);
        if (verifySnap.exists()) {
          const verifyData = verifySnap.data() as AceptacionContratoDocument;
          // Solo devolver Ã©xito si verifica coincidencia exacta en todos los parÃ¡metros requeridos
          if (
            verifyData.uid === uid &&
            verifyData.versionContrato === versionContrato &&
            verifyData.urlContrato === urlContrato &&
            verifyData.aceptado === true
          ) {
            return {
              success: true,
              doc: verifyData
            };
          }
        }
      } catch {
        // Si no se puede verificar, se mantiene el error original sin silenciarlo
      }
    }

    const parsed = getFirestoreErrorMessage(error);
    return {
      success: false,
      doc: null,
      error: parsed.message,
      isPermissionError: parsed.isPermissionError
    };
  }
}






Nuevo
v6.9.6

›
Next
Herramientas
APRENDER E INVESTIGAR

Mind map

Study Map

Book Map
ESCRITURA Y SEO

Product Description Writer

SEO Content Optimizer

Instant SEO Blog

The Humanizer

SEO Topic Cluster Map
AUDIO

Podcast Studio

Music Generator
