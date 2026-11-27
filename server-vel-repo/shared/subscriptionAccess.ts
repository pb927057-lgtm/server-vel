import * as crypto from 'crypto';
import type { SubscriptionRuntimeStatus } from '../contracts/velContracts';
import { inspectFirebaseAdminConfig } from './firebaseAdmin';
import { SubscriberStatus, SuscriptorAdminRecord } from './types';

export const GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SUBSCRIPTION_PASS_TTL_MS = 48 * 60 * 60 * 1000;

export interface SubscriberAccessEvaluation {
  active: boolean;
  estado: SubscriberStatus | 'no_registrado';
  venceEl: string | null;
  reason: string;
  shouldPersistEstado?: 'vencido' | 'suspendido';
}

export interface LiveSubscriptionLookupStore {
  getSubscriber?: (uid: string) => Promise<SuscriptorAdminRecord | null>;
  updateSubscriberStatus?: (uid: string, patch: Partial<SuscriptorAdminRecord>) => Promise<void>;
}

export interface PairSubscriptionVerificationResult {
  ok: boolean;
  statusCode: number;
  code?:
    | 'SUBSCRIPTION_REQUIRED'
    | 'SUBSCRIPTION_ACCOUNT_MISMATCH'
    | 'SUBSCRIPTION_EXPIRED'
    | 'SUBSCRIPTION_VERIFICATION_UNAVAILABLE';
  reason?: string;
  subscriptionUid?: string;
  subscriptionStatus: SubscriptionRuntimeStatus;
}

/**
 * Evalúa de forma única y determinista si una suscripción comercial tiene acceso vigente.
 * Compartida por download-package, device-session y el servidor Relay.
 */
export function evaluateSubscriberAccess(
  subData: SuscriptorAdminRecord | null | undefined,
  now: Date = new Date()
): SubscriberAccessEvaluation {
  if (!subData) {
    return {
      active: false,
      estado: 'no_registrado',
      venceEl: null,
      reason: 'No se encontró suscripción activa para esta cuenta. Contrata tu mes en Blogger con Mercado Pago.'
    };
  }

  const nowMs = now.getTime();
  const estado = subData.estado || 'pendiente_pago';

  if (estado === 'activo') {
    const venceMs = subData.venceEl ? Date.parse(subData.venceEl) : NaN;
    if (!Number.isNaN(venceMs) && venceMs > nowMs) {
      return {
        active: true,
        estado: 'activo',
        venceEl: subData.venceEl || null,
        reason: 'Suscripción mensual vigente.'
      };
    }

    const elapsedSinceExpiry = Number.isNaN(venceMs) ? GRACE_PERIOD_MS : nowMs - venceMs;
    const nextEstado: 'vencido' | 'suspendido' =
      elapsedSinceExpiry >= GRACE_PERIOD_MS ? 'suspendido' : 'vencido';

    return {
      active: false,
      estado: nextEstado,
      venceEl: subData.venceEl || null,
      shouldPersistEstado: nextEstado,
      reason:
        'Tu período mensual de 30 días venció. Tus copias locales siguen intactas; renueva en Blogger con Mercado Pago para reactivar el envío.'
    };
  }

  if (estado === 'en_gracia') {
    const graceStartMs = subData.fechaInicioGracia
      ? Date.parse(subData.fechaInicioGracia)
      : subData.venceEl
      ? Date.parse(subData.venceEl)
      : NaN;

    if (!Number.isNaN(graceStartMs) && nowMs - graceStartMs < GRACE_PERIOD_MS) {
      return {
        active: true,
        estado: 'en_gracia',
        venceEl: subData.venceEl || null,
        reason: 'Suscripción dentro del período de gracia de 7 días.'
      };
    }

    return {
      active: false,
      estado: 'suspendido',
      venceEl: subData.venceEl || null,
      shouldPersistEstado: 'suspendido',
      reason:
        'El período de gracia de 7 días ha finalizado. Renueva en Blogger con Mercado Pago para reactivar el envío entre tus teléfonos.'
    };
  }

  return {
    active: false,
    estado,
    venceEl: subData.venceEl || null,
    reason:
      estado === 'pendiente_pago'
        ? 'Tu suscripción está pendiente de pago en Mercado Pago.'
        : 'Tu suscripción mensual no está activa. Renueva 30 días en Blogger con Mercado Pago para reactivar el envío.'
  };
}

export async function resolveLiveSubscriptionStatus(
  store: LiveSubscriptionLookupStore | null | undefined,
  subscriptionUid: string | null | undefined,
  now: Date = new Date()
): Promise<SubscriptionRuntimeStatus> {
  const cleanUid = typeof subscriptionUid === 'string' ? subscriptionUid.trim() : '';
  if (!cleanUid) {
    return {
      linked: false,
      active: false,
      estado: 'sin_vincular',
      venceEl: null,
      verification: 'verified',
      reason:
        'Este dispositivo aún no tiene una cuenta VEL con suscripción vinculada. Inicia sesión o activa tu suscripción para emparejar y transmitir.'
    };
  }

  if (!store?.getSubscriber) {
    return {
      linked: true,
      active: false,
      estado: 'desconocido',
      venceEl: null,
      verification: 'unavailable',
      reason: 'No se pudo verificar el estado de la suscripción en el servidor.'
    };
  }

  try {
    const sub = await store.getSubscriber(cleanUid);
    const evalRes = evaluateSubscriberAccess(sub, now);
    if (!evalRes.active && evalRes.shouldPersistEstado && store.updateSubscriberStatus) {
      try {
        await store.updateSubscriberStatus(cleanUid, {
          estado: evalRes.shouldPersistEstado,
          ultimaActualizacion: now.toISOString()
        });
      } catch {
        // Mejor esfuerzo; no anula el estado evaluado.
      }
    }
    return {
      linked: true,
      active: evalRes.active,
      estado: evalRes.estado,
      venceEl: evalRes.venceEl,
      reason: evalRes.reason,
      verification: 'verified'
    };
  } catch {
    return {
      linked: true,
      active: false,
      estado: 'desconocido',
      venceEl: null,
      verification: 'unavailable',
      reason:
        'No se pudo comprobar tu suscripción en Firestore en este momento. Las vinculaciones locales se conservan; reintenta manualmente.'
    };
  }
}

export async function verifyPairSubscriptionAccess(
  store: LiveSubscriptionLookupStore | null | undefined,
  params: {
    coreSubscriptionUid?: string | null;
    terminalSubscriptionUid?: string | null;
    linkSubscriptionUid?: string | null;
    authorizationSubscriptionUid?: string | null;
  },
  now: Date = new Date()
): Promise<PairSubscriptionVerificationResult> {
  const coreUid =
    typeof params.coreSubscriptionUid === 'string' ? params.coreSubscriptionUid.trim() : '';
  const terminalUid =
    typeof params.terminalSubscriptionUid === 'string'
      ? params.terminalSubscriptionUid.trim()
      : '';

  if (!coreUid || !terminalUid) {
    const reason =
      'Tanto VEL CORE como VEL MÓVIL deben estar asociados a la misma cuenta VEL con suscripción activa para emparejar y transmitir.';
    return {
      ok: false,
      statusCode: 403,
      code: 'SUBSCRIPTION_REQUIRED',
      reason,
      subscriptionStatus: {
        linked: false,
        active: false,
        estado: 'sin_vincular',
        venceEl: null,
        verification: 'verified',
        reason
      }
    };
  }

  if (coreUid !== terminalUid) {
    const reason =
      'VEL CORE y VEL MÓVIL pertenecen a cuentas VEL distintas. Vincula ambos teléfonos con la misma suscripción.';
    return {
      ok: false,
      statusCode: 403,
      code: 'SUBSCRIPTION_ACCOUNT_MISMATCH',
      reason,
      subscriptionStatus: {
        linked: true,
        active: false,
        estado: 'conflicto_cuenta',
        venceEl: null,
        verification: 'verified',
        reason
      }
    };
  }

  if (params.linkSubscriptionUid !== undefined) {
    const linkUid =
      typeof params.linkSubscriptionUid === 'string' ? params.linkSubscriptionUid.trim() : '';
    if (!linkUid || linkUid !== coreUid) {
      const reason =
        'La vinculación no coincide con la cuenta autorizada actual de ambos dispositivos.';
      return {
        ok: false,
        statusCode: 403,
        code: 'SUBSCRIPTION_ACCOUNT_MISMATCH',
        reason,
        subscriptionStatus: {
          linked: true,
          active: false,
          estado: 'conflicto_cuenta',
          venceEl: null,
          verification: 'verified',
          reason
        }
      };
    }
  }

  if (params.authorizationSubscriptionUid !== undefined) {
    const authUid =
      typeof params.authorizationSubscriptionUid === 'string'
        ? params.authorizationSubscriptionUid.trim()
        : '';
    if (!authUid || authUid !== coreUid) {
      const reason =
        'La autorización operativa no coincide con la cuenta autorizada actual de ambos dispositivos.';
      return {
        ok: false,
        statusCode: 403,
        code: 'SUBSCRIPTION_ACCOUNT_MISMATCH',
        reason,
        subscriptionStatus: {
          linked: true,
          active: false,
          estado: 'conflicto_cuenta',
          venceEl: null,
          verification: 'verified',
          reason
        }
      };
    }
  }

  const subscriptionStatus = await resolveLiveSubscriptionStatus(store, coreUid, now);

  if (subscriptionStatus.verification === 'unavailable') {
    return {
      ok: false,
      statusCode: 503,
      code: 'SUBSCRIPTION_VERIFICATION_UNAVAILABLE',
      reason: subscriptionStatus.reason,
      subscriptionUid: coreUid,
      subscriptionStatus
    };
  }

  if (!subscriptionStatus.active) {
    const code =
      subscriptionStatus.estado === 'pendiente_pago' ||
      subscriptionStatus.estado === 'no_registrado'
        ? 'SUBSCRIPTION_REQUIRED'
        : 'SUBSCRIPTION_EXPIRED';
    return {
      ok: false,
      statusCode: 403,
      code,
      reason: subscriptionStatus.reason,
      subscriptionUid: coreUid,
      subscriptionStatus
    };
  }

  return {
    ok: true,
    statusCode: 200,
    subscriptionUid: coreUid,
    subscriptionStatus
  };
}

/**
 * Resuelve un secreto HMAC estable en servidor sin exigir variables de entorno adicionales.
 */
export function resolveSubscriptionSigningSecret(): string | null {
  const explicit = String(process.env.VEL_ACTIVATION_SECRET || '').trim();
  if (explicit.length >= 16) {
    return crypto.createHash('sha256').update(`vel-pass|${explicit}`).digest('hex');
  }

  const mpSecret = String(process.env.MP_WEBHOOK_SECRET || '').trim();
  if (mpSecret.length >= 12) {
    return crypto.createHash('sha256').update(`vel-pass|${mpSecret}`).digest('hex');
  }

  const fbDiag = inspectFirebaseAdminConfig();
  if (fbDiag.ok && fbDiag.credentials?.privateKey) {
    return crypto
      .createHash('sha256')
      .update(`vel-pass|${fbDiag.credentials.clientEmail}|${fbDiag.credentials.privateKey}`)
      .digest('hex');
  }

  return null;
}

export interface CreateSubscriptionPassOptions {
  deviceId?: string;
  jti?: string;
}

/**
 * Emite un pase de activación firmado (HMAC-SHA256) con expiración, jti anti-repetición
 * y vinculación opcional a un dispositivo específico.
 */
export function createSubscriptionPass(
  uid: string,
  now: Date = new Date(),
  ttlMs: number = DEFAULT_SUBSCRIPTION_PASS_TTL_MS,
  secretOverride?: string,
  options?: CreateSubscriptionPassOptions
): string | null {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return null;

  const secret = secretOverride || resolveSubscriptionSigningSecret();
  if (!secret) return null;

  const jti = String(options?.jti || crypto.randomUUID()).trim();
  const cleanDeviceId = options?.deviceId ? String(options.deviceId).trim() : '';

  const payloadObj: Record<string, any> = {
    u: cleanUid,
    jti,
    exp: now.getTime() + ttlMs
  };
  if (cleanDeviceId) {
    payloadObj.did = cleanDeviceId;
  }

  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sigB64 = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

export interface VerifySubscriptionPassResult {
  valid: boolean;
  uid?: string;
  jti?: string;
  deviceId?: string;
  expiresAt?: number;
  code?:
    | 'INVALID_FORMAT'
    | 'NO_SECRET'
    | 'INVALID_SIGNATURE'
    | 'INVALID_PAYLOAD'
    | 'EXPIRED'
    | 'PASS_DEVICE_MISMATCH';
  reason?: string;
}

export function verifySubscriptionPass(
  token: string,
  now: Date = new Date(),
  secretOverride?: string,
  expectedDeviceId?: string
): VerifySubscriptionPassResult {
  const raw = String(token || '').trim();
  const dotIdx = raw.indexOf('.');
  if (!raw || dotIdx <= 0) {
    return {
      valid: false,
      code: 'INVALID_FORMAT',
      reason: 'Formato de pase de activación inválido.'
    };
  }

  const secret = secretOverride || resolveSubscriptionSigningSecret();
  if (!secret) {
    return {
      valid: false,
      code: 'NO_SECRET',
      reason: 'No hay secreto de servidor disponible para validar el pase de suscripción.'
    };
  }

  const payloadB64 = raw.slice(0, dotIdx);
  const sigB64 = raw.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) {
    return {
      valid: false,
      code: 'INVALID_FORMAT',
      reason: 'Pase de activación incompleto.'
    };
  }

  const expectedSigB64 = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const providedBuf = Buffer.from(sigB64);
  const expectedBuf = Buffer.from(expectedSigB64);

  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return {
      valid: false,
      code: 'INVALID_SIGNATURE',
      reason: 'Firma de pase de activación inválida.'
    };
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const uid = typeof parsed?.u === 'string' ? parsed.u.trim() : '';
    const jti = typeof parsed?.jti === 'string' ? parsed.jti.trim() : '';
    const deviceId = typeof parsed?.did === 'string' ? parsed.did.trim() : undefined;
    const exp = Number(parsed?.exp || 0);

    if (!uid || !jti || jti.length < 8 || !Number.isFinite(exp) || exp <= 0) {
      return {
        valid: false,
        code: 'INVALID_PAYLOAD',
        reason: 'Contenido del pase de activación inválido.'
      };
    }

    if (now.getTime() > exp) {
      return {
        valid: false,
        code: 'EXPIRED',
        reason: 'El pase de activación expiró. Vuelve a abrir VEL desde Blogger.'
      };
    }

    if (deviceId) {
      const cleanExpected = expectedDeviceId ? expectedDeviceId.trim() : '';
      if (!cleanExpected || deviceId !== cleanExpected) {
        return {
          valid: false,
          code: 'PASS_DEVICE_MISMATCH',
          reason: 'El pase de activación está emitido para otro dispositivo.'
        };
      }
    }

    return { valid: true, uid, jti, deviceId, expiresAt: exp };
  } catch {
    return {
      valid: false,
      code: 'INVALID_PAYLOAD',
      reason: 'No se pudo decodificar el pase de activación.'
    };
  }
}
