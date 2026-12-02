import WebSocket from 'ws';
import fs from 'fs';
import path from 'path';
import { VelRelayServer } from './relay-server';
import {
  AuthorizationRecord,
  DeviceLinkRecord,
  DeviceRecord,
  SuscriptorAdminRecord
} from '../server-vel-repo/shared/types';
import {
  DeviceTransactionContext,
  DeviceTransactionStore
} from '../server-vel-repo/shared/deviceAuthService';
import {
  generateDeviceCryptoMaterial,
  generateRandomDeviceId
} from '../src/crypto/deviceCrypto';

function withTimeout<T>(promise: Promise<T>, ms: number, errorMsg: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout (${ms}ms): ${errorMsg}`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function createMemoryDeviceStore() {
  const devices = new Map<string, DeviceRecord>();
  const links = new Map<string, DeviceLinkRecord>();
  const authorizations = new Map<string, AuthorizationRecord>();
  const subscribers = new Map<string, SuscriptorAdminRecord>();
  let getDeviceGate: { match: (id: string) => boolean; wait: () => Promise<void> } | null = null;
  let getLinkGate: { match: (id: string) => boolean; wait: () => Promise<void> } | null = null;
  let getSubscriberGate: { match: (uid: string) => boolean; wait: () => Promise<void> } | null = null;

  const store: DeviceTransactionStore = {
    async runTransaction<T>(fn: (ctx: DeviceTransactionContext) => Promise<T>): Promise<T> {
      const ctx: DeviceTransactionContext = {
        async getDevice(id) {
          if (getDeviceGate && getDeviceGate.match(id)) {
            const gate = getDeviceGate;
            getDeviceGate = null;
            await gate.wait();
          }
          const d = devices.get(id);
          return d ? { ...d } : null;
        },
        createDevice(rec) {
          devices.set(rec.deviceId, { ...rec });
        },
        updateDevice(id, patch) {
          const cur = devices.get(id);
          if (cur) devices.set(id, { ...cur, ...patch });
        },
        async getLink(id) {
          if (getLinkGate && getLinkGate.match(id)) {
            const gate = getLinkGate;
            getLinkGate = null;
            await gate.wait();
          }
          const l = links.get(id);
          return l ? { ...l } : null;
        },
        createLink(rec) {
          links.set(rec.linkId, { ...rec });
        },
        updateLink(id, patch) {
          const cur = links.get(id);
          if (cur) links.set(id, { ...cur, ...patch });
        },
        async getAuthorizationByLink(id) {
          const a = authorizations.get(id);
          return a ? { ...a } : null;
        },
        createAuthorization(rec) {
          authorizations.set(rec.authorizationId, { ...rec });
        },
        updateAuthorization(id, patch) {
          const cur = authorizations.get(id);
          if (cur) authorizations.set(id, { ...cur, ...patch });
        }
      };
      return fn(ctx);
    },
    async getSubscriber(uid) {
      if (getSubscriberGate && getSubscriberGate.match(uid)) {
        const gate = getSubscriberGate;
        getSubscriberGate = null;
        await gate.wait();
      }
      const sub = subscribers.get(uid);
      return sub ? { ...sub } : null;
    },
    async updateSubscriberStatus(uid, patch) {
      const sub = subscribers.get(uid);
      if (sub) subscribers.set(uid, { ...sub, ...patch });
    }
  };

  return {
    store,
    devices,
    links,
    authorizations,
    subscribers,
    setGetDeviceGate(match: (id: string) => boolean, wait: () => Promise<void>) {
      getDeviceGate = { match, wait };
    },
    setGetLinkGate(match: (id: string) => boolean, wait: () => Promise<void>) {
      getLinkGate = { match, wait };
    },
    setGetSubscriberGate(match: (uid: string) => boolean, wait: () => Promise<void>) {
      getSubscriberGate = { match, wait };
    }
  };
}

async function authenticateDirectSocket(
  serverUrl: string,
  device: DeviceRecord,
  token: string,
  pairedCoreId?: string | null,
  headers?: Record<string, string>
): Promise<WebSocket> {
  const ws = new WebSocket(serverUrl, headers ? { headers } : undefined);
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'AUTH_CHALLENGE') {
          ws.send(
            JSON.stringify({
              type: 'AUTH',
              deviceId: device.deviceId,
              role: device.role,
              pairedCoreId: pairedCoreId ?? null,
              firebaseIdToken: token,
              timestamp: Date.now()
            })
          );
        } else if (msg.type === 'AUTH_SUCCESS') {
          resolve();
        } else if (msg.type === 'AUTH_ERROR') {
          reject(new Error(`AUTH_ERROR: ${msg.error}`));
        }
      });
      ws.on('error', reject);
    }),
    3000,
    `Autenticación directa de ${device.deviceId}`
  );
  return ws;
}

async function runAllRelayTests() {
  console.log('=== PRUEBAS UNITARIAS DEL SERVIDOR RELAY SIMPLIFICADO (VEL 0.1) ===\n');

  const testDataDir = path.join(process.cwd(), 'server-vel', 'test-data');
  if (fs.existsSync(testDataDir)) {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }

  const db = createMemoryDeviceStore();
  const verifyToken = async (authHeader?: string) => {
    if (!authHeader?.startsWith('Bearer tok-')) {
      return { authenticated: false as const, reason: 'invalid_token' as const, message: 'Token inválido' };
    }
    return { authenticated: true as const, uid: authHeader.replace('Bearer tok-', '').trim(), email: '' };
  };

  const server = new VelRelayServer({
    port: 0,
    storageDir: testDataDir,
    deviceStore: db.store,
    verifyToken,
    hasDbCredentials: () => true,
    allowedOrigins: ['https://vel-core-cloudflare-01.pb927057.workers.dev'],
    heartbeatIntervalMs: 60_000
  });
  const port = await server.start();
  const serverUrl = `ws://127.0.0.1:${port}`;
  const validHeaders = { Origin: 'https://vel-core-cloudflare-01.pb927057.workers.dev' };

  const activeSubUid = 'sub-relay-active-1';
  db.subscribers.set(activeSubUid, {
    uid: activeSubUid,
    email: 'relay-activo@vel.com',
    estado: 'activo',
    plan: 'Suscripción mensual VEL',
    modalidadComercial: 'manual_30d',
    fechaAlta: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    venceEl: new Date(Date.now() + 25 * 86_400_000).toISOString()
  });

  const coreMat = await generateDeviceCryptoMaterial('CORE');
  const termMat = await generateDeviceCryptoMaterial('TERMINAL');
  const nowIso = new Date().toISOString();

  const coreRec: DeviceRecord = {
    deviceId: coreMat.deviceId,
    role: 'CORE',
    authUid: 'uid-core-1',
    publicKeySpkiBase64: coreMat.publicKeySpkiBase64,
    signingPublicKeySpkiBase64: coreMat.signingPublicKeySpkiBase64,
    fingerprint: coreMat.fingerprint,
    status: 'registered',
    activeLinkId: null,
    pairedPeerDeviceId: null,
    subscriptionUid: activeSubUid,
    createdAt: nowIso,
    lastSeenAt: nowIso,
    updatedAt: nowIso,
    revokedAt: null,
    revokedReason: null
  };
  const termRec: DeviceRecord = {
    deviceId: termMat.deviceId,
    role: 'TERMINAL',
    authUid: 'uid-term-1',
    publicKeySpkiBase64: termMat.publicKeySpkiBase64,
    signingPublicKeySpkiBase64: termMat.signingPublicKeySpkiBase64,
    fingerprint: termMat.fingerprint,
    status: 'registered',
    activeLinkId: null,
    pairedPeerDeviceId: null,
    subscriptionUid: activeSubUid,
    createdAt: nowIso,
    lastSeenAt: nowIso,
    updatedAt: nowIso,
    revokedAt: null,
    revokedReason: null
  };
  db.devices.set(coreRec.deviceId, coreRec);
  db.devices.set(termRec.deviceId, termRec);

  let coreWs: WebSocket | null = null;
  let termWs: WebSocket | null = null;

  try {
    console.log('[PRUEBA 1] Rechazo de origen no autorizado...');
    const badOriginRejected = await new Promise<boolean>((resolve) => {
      const s = new WebSocket(serverUrl, { headers: { Origin: 'https://evil.example.com' } });
      s.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode === 403);
      });
      s.on('error', () => resolve(true));
      s.on('open', () => {
        s.close();
        resolve(false);
      });
    });
    if (!badOriginRejected) throw new Error('Origen no autorizado debió ser rechazado');
    console.log(' -> PASÓ: Origen no autorizado rechazado.');

    console.log('\n[PRUEBA 2] Autenticación directa con Firebase Token y emparejamiento 1-paso de 6 dígitos...');
    coreWs = await authenticateDirectSocket(serverUrl, coreRec, 'tok-uid-core-1', null, validHeaders);
    termWs = await authenticateDirectSocket(serverUrl, termRec, 'tok-uid-term-1', null, validHeaders);

    coreWs.send(
      JSON.stringify({
        type: 'PAIRING_OFFER',
        code: '482910',
        initiatorDeviceId: coreRec.deviceId
      })
    );
    await withTimeout(
      new Promise<void>((resolve) => {
        coreWs!.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'PAIRING_OFFER_REGISTERED') resolve();
        });
      }),
      2000,
      'PAIRING_OFFER_REGISTERED'
    );

    const coreConfirmedPromise = withTimeout(
      new Promise<string>((resolve) => {
        coreWs!.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'PAIRING_CONFIRMED') resolve(d.link.linkId);
        });
      }),
      2000,
      'PAIRING_CONFIRMED en CORE'
    );

    const termConfirmedPromise = withTimeout(
      new Promise<string>((resolve) => {
        termWs!.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'PAIRING_CONFIRMED') resolve(d.link.linkId);
        });
      }),
      2000,
      'PAIRING_CONFIRMED en MÓVIL'
    );

    termWs.send(
      JSON.stringify({
        type: 'PAIRING_CLAIM',
        code: '482910',
        claimerDeviceId: termRec.deviceId
      })
    );

    const [coreLinkId, termLinkId] = await Promise.all([coreConfirmedPromise, termConfirmedPromise]);
    if (!coreLinkId || coreLinkId !== termLinkId || !db.links.has(coreLinkId)) {
      throw new Error('La vinculación en 1 paso no se confirmó o no persistió en Firestore');
    }
    console.log(' -> PASÓ: Código de 6 dígitos conectó CORE y MÓVIL en 1 paso.');

    console.log('\n[PRUEBA 3] Paso directo RELAY_DATA en memoria RAM (cero disco/nube)...');
    const receivedPromise = withTimeout(
      new Promise<any>((resolve) => {
        coreWs!.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'RELAY_DATA') resolve(d);
        });
      }),
      2000,
      'RELAY_DATA en CORE'
    );

    const routedPromise = withTimeout(
      new Promise<any>((resolve) => {
        termWs!.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'MESSAGE_ROUTED' && d.operationId === 'op-note-001') resolve(d);
        });
      }),
      2000,
      'MESSAGE_ROUTED en MÓVIL'
    );

    termWs.send(
      JSON.stringify({
        type: 'RELAY_DATA',
        senderId: termRec.deviceId,
        recipientId: coreRec.deviceId,
        linkId: coreLinkId,
        operationId: 'op-note-001',
        payload: {
          kind: 'note',
          itemId: 'NOTE-123',
          title: 'Nota de prueba',
          textContent: 'Contenido privado entre teléfonos',
          createdAt: Date.now()
        },
        timestamp: Date.now()
      })
    );

    const [relayed, routed] = await Promise.all([receivedPromise, routedPromise]);
    if (
      relayed.payload?.textContent !== 'Contenido privado entre teléfonos' ||
      routed.operationId !== 'op-note-001'
    ) {
      throw new Error('RELAY_DATA no se entregó correctamente');
    }

    if (fs.existsSync(testDataDir)) {
      throw new Error('El servidor Relay no debe crear archivos con contenido de usuario en disco');
    }
    console.log(' -> PASÓ: RELAY_DATA reenviado en memoria sin guardar copias en disco o nube.');

    console.log('\n[PRUEBA 4] Rechazo de /ws/{deviceId} y manejo honesto de RECIPIENT_OFFLINE...');
    const rogueId = generateRandomDeviceId('TERMINAL');
    const pathRejected = await new Promise<boolean>((resolve) => {
      const s = new WebSocket(`${serverUrl}/ws/${rogueId}`, { headers: validHeaders });
      s.on('close', (c) => resolve(c === 4001));
    });
    if (!pathRejected) throw new Error('/ws/{deviceId} debe rechazarse');

    coreWs.close();
    await new Promise((r) => setTimeout(r, 80));

    const offlineResult = await withTimeout(
      new Promise<any>((resolve) => {
        termWs!.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'DELIVERY_FAILED' && d.operationId === 'op-offline-002') resolve(d);
        });
        termWs!.send(
          JSON.stringify({
            type: 'RELAY_DATA',
            senderId: termRec.deviceId,
            recipientId: coreRec.deviceId,
            linkId: coreLinkId,
            operationId: 'op-offline-002',
            payload: {
              kind: 'note',
              itemId: 'NOTE-OFFLINE',
              title: 'Sin CORE',
              textContent: 'No se debe encolar en servidor',
              createdAt: Date.now()
            },
            timestamp: Date.now()
          })
        );
      }),
      2000,
      'DELIVERY_FAILED RECIPIENT_OFFLINE'
    );
    if (offlineResult.reason !== 'RECIPIENT_OFFLINE') {
      throw new Error(`Se esperaba RECIPIENT_OFFLINE, llegó ${offlineResult.reason}`);
    }
    console.log(' -> PASÓ: Ruta heredada rechazada y modo offline reportado sin cola en nube.');

    console.log('\n[PRUEBA 5] Revocación remota y bloqueo persistente tras reinicio...');
    coreWs = await authenticateDirectSocket(serverUrl, coreRec, 'tok-uid-core-1', null, validHeaders);
    coreWs.send(
      JSON.stringify({
        type: 'REVOKE_DEVICE',
        coreId: coreRec.deviceId,
        targetTerminalId: termRec.deviceId,
        reason: 'Prueba revocación'
      })
    );
    await withTimeout(
      new Promise<void>((resolve) => {
        coreWs!.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'REVOCATION_CONFIRMED') resolve();
        });
      }),
      2000,
      'REVOCATION_CONFIRMED'
    );

    coreWs.close();
    termWs.close();
    await server.stop();

    const server2 = new VelRelayServer({
      port: 0,
      storageDir: testDataDir,
      deviceStore: db.store,
      verifyToken,
      hasDbCredentials: () => true,
      allowedOrigins: ['https://vel-core-cloudflare-01.pb927057.workers.dev'],
      heartbeatIntervalMs: 60_000
    });
    const port2 = await server2.start();
    const blockedAfterRestart = await new Promise<boolean>((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${port2}`, { headers: validHeaders });
      s.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'AUTH_CHALLENGE') {
          s.send(
            JSON.stringify({
              type: 'AUTH',
              deviceId: termRec.deviceId,
              role: 'TERMINAL',
              firebaseIdToken: 'tok-uid-term-1',
              timestamp: Date.now()
            })
          );
        }
      });
      s.on('close', (c) => resolve(c === 4003));
    });
    if (!blockedAfterRestart) throw new Error('Terminal revocado no fue bloqueado tras reinicio');
    await server2.stop();

    console.log('\n[PRUEBA 6] Pausa automática al vencer suscripción mensual y reactivación sin re-emparejar...');
    const subDb = createMemoryDeviceStore();
    const subUid = 'sub-relay-life-1';
    subDb.subscribers.set(subUid, {
      uid: subUid,
      email: 'suscriptor@vel.com',
      estado: 'vencido',
      plan: 'Suscripción mensual VEL',
      modalidadComercial: 'manual_30d',
      fechaAlta: new Date(Date.now() - 31 * 86_400_000).toISOString(),
      venceEl: new Date(Date.now() - 86_400_000).toISOString()
    });

    const coreSubMat = await generateDeviceCryptoMaterial('CORE');
    const termSubMat = await generateDeviceCryptoMaterial('TERMINAL');
    const linkSubId = 'LNK-SUB-TEST-01';
    const subNowIso = new Date().toISOString();

    const subCoreRec: DeviceRecord = {
      deviceId: coreSubMat.deviceId,
      role: 'CORE',
      authUid: 'uid-sub-core',
      publicKeySpkiBase64: coreSubMat.publicKeySpkiBase64,
      signingPublicKeySpkiBase64: coreSubMat.signingPublicKeySpkiBase64,
      fingerprint: coreSubMat.fingerprint,
      status: 'paired',
      activeLinkId: linkSubId,
      pairedPeerDeviceId: termSubMat.deviceId,
      subscriptionUid: subUid,
      createdAt: subNowIso,
      lastSeenAt: subNowIso,
      updatedAt: subNowIso,
      revokedAt: null,
      revokedReason: null
    };
    const subTermRec: DeviceRecord = {
      deviceId: termSubMat.deviceId,
      role: 'TERMINAL',
      authUid: 'uid-sub-term',
      publicKeySpkiBase64: termSubMat.publicKeySpkiBase64,
      signingPublicKeySpkiBase64: termSubMat.signingPublicKeySpkiBase64,
      fingerprint: termSubMat.fingerprint,
      status: 'paired',
      activeLinkId: linkSubId,
      pairedPeerDeviceId: coreSubMat.deviceId,
      subscriptionUid: subUid,
      createdAt: subNowIso,
      lastSeenAt: subNowIso,
      updatedAt: subNowIso,
      revokedAt: null,
      revokedReason: null
    };
    subDb.devices.set(subCoreRec.deviceId, subCoreRec);
    subDb.devices.set(subTermRec.deviceId, subTermRec);
    subDb.links.set(linkSubId, {
      linkId: linkSubId,
      coreDeviceId: subCoreRec.deviceId,
      terminalDeviceId: subTermRec.deviceId,
      coreAuthUid: 'uid-sub-core',
      terminalAuthUid: 'uid-sub-term',
      coreFingerprint: subCoreRec.fingerprint,
      terminalFingerprint: subTermRec.fingerprint,
      subscriptionUid: subUid,
      status: 'active',
      sasVerified: true,
      createdAt: subNowIso,
      activatedAt: subNowIso,
      revokedAt: null,
      revokedByDeviceId: null,
      revocationReason: null
    });
    subDb.authorizations.set(linkSubId, {
      authorizationId: linkSubId,
      linkId: linkSubId,
      coreDeviceId: subCoreRec.deviceId,
      terminalDeviceId: subTermRec.deviceId,
      coreAuthUid: 'uid-sub-core',
      terminalAuthUid: 'uid-sub-term',
      subscriptionUid: subUid,
      status: 'active',
      permissions: ['RELAY_CONNECT', 'E2EE_SESSION', 'SYNC_STATUS', 'REVOKE_PEER'],
      grantedAt: subNowIso,
      revokedAt: null,
      revokedByDeviceId: null,
      lastActivityAt: subNowIso
    });

    const server3 = new VelRelayServer({
      port: 0,
      storageDir: testDataDir,
      deviceStore: subDb.store,
      verifyToken,
      hasDbCredentials: () => true,
      allowedOrigins: ['https://vel-core-cloudflare-01.pb927057.workers.dev'],
      heartbeatIntervalMs: 60_000
    });
    const port3 = await server3.start();
    const url3 = `ws://127.0.0.1:${port3}`;

    const sCore = await authenticateDirectSocket(url3, subCoreRec, 'tok-uid-sub-core', null, validHeaders);
    const sTerm = await authenticateDirectSocket(url3, subTermRec, 'tok-uid-sub-term', subCoreRec.deviceId, validHeaders);

    const blockedRes = await withTimeout(
      new Promise<any>((resolve) => {
        sTerm.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'DELIVERY_FAILED' && d.operationId === 'op-sub-expired-1') resolve(d);
        });
        sTerm.send(
          JSON.stringify({
            type: 'RELAY_DATA',
            senderId: subTermRec.deviceId,
            recipientId: subCoreRec.deviceId,
            linkId: linkSubId,
            operationId: 'op-sub-expired-1',
            payload: {
              kind: 'note',
              itemId: 'NOTE-EXP-1',
              title: 'Bloqueada por vencimiento',
              textContent: 'Debe esperar a la renovación',
              createdAt: Date.now()
            },
            timestamp: Date.now()
          })
        );
      }),
      2000,
      'DELIVERY_FAILED SUBSCRIPTION_EXPIRED'
    );
    if (blockedRes.reason !== 'SUBSCRIPTION_EXPIRED') {
      throw new Error(`Se esperaba SUBSCRIPTION_EXPIRED, llegó ${blockedRes.reason}`);
    }

    // Renovar suscripción en el store y reconectar sin re-emparejar
    subDb.subscribers.set(subUid, {
      uid: subUid,
      email: 'suscriptor@vel.com',
      estado: 'activo',
      plan: 'Suscripción mensual VEL',
      modalidadComercial: 'manual_30d',
      fechaAlta: new Date(Date.now() - 31 * 86_400_000).toISOString(),
      venceEl: new Date(Date.now() + 30 * 86_400_000).toISOString()
    });
    sTerm.close();
    const sTermRenewed = await authenticateDirectSocket(url3, subTermRec, 'tok-uid-sub-term', subCoreRec.deviceId, validHeaders);

    const deliveredAfterRenew = await withTimeout(
      new Promise<boolean>((resolve) => {
        sCore.on('message', (raw) => {
          const d = JSON.parse(raw.toString());
          if (d.type === 'RELAY_DATA' && d.operationId === 'op-sub-renewed-2') resolve(true);
        });
        sTermRenewed.send(
          JSON.stringify({
            type: 'RELAY_DATA',
            senderId: subTermRec.deviceId,
            recipientId: subCoreRec.deviceId,
            linkId: linkSubId,
            operationId: 'op-sub-renewed-2',
            payload: {
              kind: 'note',
              itemId: 'NOTE-REN-2',
              title: 'Reactivada',
              textContent: 'Nota entregada tras renovar',
              createdAt: Date.now()
            },
            timestamp: Date.now()
          })
        );
      }),
      2000,
      'Entrega manual tras renovar suscripción'
    );
    if (!deliveredAfterRenew) throw new Error('Relay no reactivó el envío tras renovar suscripción');

    sCore.close();
    sTermRenewed.close();
    await server3.stop();

    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
    console.log(' -> PASÓ: Suscripción vencida pausa Relay sin revocar y se reactiva al renovar.');

    await runPairingConcurrencyTests(testDataDir, verifyToken, validHeaders);

    console.log('\n=== RESULTADO FINAL: TODAS LAS PRUEBAS DE server-vel/test-relay.ts PASARON ===\n');
  } finally {
    try {
      coreWs?.close();
      termWs?.close();
      await server.stop();
    } catch {}
  }
}

async function runPairingConcurrencyTests(
  testDataDir: string,
  verifyToken: (authHeader?: string) => Promise<{ authenticated: true; uid: string; email: string } | { authenticated: false; reason: 'invalid_token'; message: string }>,
  validHeaders: Record<string, string>
) {
  const createControlledGate = () => {
    let hitResolve!: () => void;
    let releaseResolve!: () => void;
    const hitPromise = new Promise<void>((r) => {
      hitResolve = r;
    });
    const releasePromise = new Promise<void>((r) => {
      releaseResolve = r;
    });
    return {
      hitPromise,
      wait: async () => {
        hitResolve();
        await releasePromise;
      },
      release: () => releaseResolve()
    };
  };

  const makeDevice = async (role: 'CORE' | 'TERMINAL', authUid: string, subUid: string): Promise<DeviceRecord> => {
    const mat = await generateDeviceCryptoMaterial(role);
    const ts = new Date().toISOString();
    return {
      deviceId: mat.deviceId,
      role,
      authUid,
      publicKeySpkiBase64: mat.publicKeySpkiBase64,
      signingPublicKeySpkiBase64: mat.signingPublicKeySpkiBase64,
      fingerprint: mat.fingerprint,
      status: 'registered',
      activeLinkId: null,
      pairedPeerDeviceId: null,
      subscriptionUid: subUid,
      createdAt: ts,
      lastSeenAt: ts,
      updatedAt: ts,
      revokedAt: null,
      revokedReason: null
    };
  };

  const attachRecorder = (ws: WebSocket) => {
    const msgs: any[] = [];
    ws.on('message', (raw) => {
      msgs.push(JSON.parse(raw.toString()));
    });
    return msgs;
  };

  const waitForMsg = (msgs: any[], predicate: (m: any) => boolean, label: string, fromIndex = 0) =>
    withTimeout(
      new Promise<any>((resolve) => {
        const check = () => {
          const found = msgs.slice(fromIndex).find(predicate);
          if (found) resolve(found);
          else setTimeout(check, 15);
        };
        check();
      }),
      3000,
      label
    );

  const subUid = 'sub-concurrency-1';
  const setupServerAndPair = async () => {
    const db = createMemoryDeviceStore();
    db.subscribers.set(subUid, {
      uid: subUid,
      email: 'concurrencia@vel.com',
      estado: 'activo',
      plan: 'Suscripción mensual VEL',
      modalidadComercial: 'manual_30d',
      fechaAlta: new Date(Date.now() - 5 * 86_400_000).toISOString(),
      venceEl: new Date(Date.now() + 25 * 86_400_000).toISOString()
    });
    const core = await makeDevice('CORE', 'uid-conc-core', subUid);
    const mov1 = await makeDevice('TERMINAL', 'uid-conc-m1', subUid);
    const mov2 = await makeDevice('TERMINAL', 'uid-conc-m2', subUid);
    db.devices.set(core.deviceId, core);
    db.devices.set(mov1.deviceId, mov1);
    db.devices.set(mov2.deviceId, mov2);

    const srv = new VelRelayServer({
      port: 0,
      storageDir: testDataDir,
      deviceStore: db.store,
      verifyToken,
      hasDbCredentials: () => true,
      allowedOrigins: ['https://vel-core-cloudflare-01.pb927057.workers.dev'],
      heartbeatIntervalMs: 60_000
    });
    const port = await srv.start();
    const url = `ws://127.0.0.1:${port}`;
    const coreWs = await authenticateDirectSocket(url, core, 'tok-uid-conc-core', null, validHeaders);
    const mov1Ws = await authenticateDirectSocket(url, mov1, 'tok-uid-conc-m1', null, validHeaders);
    const mov2Ws = await authenticateDirectSocket(url, mov2, 'tok-uid-conc-m2', null, validHeaders);
    const coreMsgs = attachRecorder(coreWs);
    const mov1Msgs = attachRecorder(mov1Ws);
    const mov2Msgs = attachRecorder(mov2Ws);
    return {
      db,
      srv,
      url,
      core,
      mov1,
      mov2,
      coreWs,
      mov1Ws,
      mov2Ws,
      coreMsgs,
      mov1Msgs,
      mov2Msgs,
      closeAll: async () => {
        try { coreWs.close(); } catch {}
        try { mov1Ws.close(); } catch {}
        try { mov2Ws.close(); } catch {}
        await srv.stop();
        if (fs.existsSync(testDataDir)) fs.rmSync(testDataDir, { recursive: true, force: true });
      }
    };
  };

  console.log('\n[PRUEBA 7] Cancelación de oferta mientras handlePairingClaim() está pausado en await...');
  {
    const env = await setupServerAndPair();
    try {
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611001' }));
      const reg1 = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_OFFER_REGISTERED', 'Offer 1 registrada');
      const offer1LinkId = reg1.linkId;

      const gate = createControlledGate();
      env.db.setGetDeviceGate((id) => id === env.mov1.deviceId, gate.wait);

      env.mov1Ws.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611001' }));
      await gate.hitPromise;

      env.coreWs.send(JSON.stringify({ type: 'PAIRING_CANCEL', code: '611001', reason: 'USER_CANCELLED' }));
      await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_CANCELLED' && m.linkId === offer1LinkId, 'PAIRING_CANCELLED en CORE');

      gate.release();
      const errMov1 = await waitForMsg(env.mov1Msgs, (m) => m.type === 'PAIRING_ERROR', 'PAIRING_ERROR en MÓVIL 1');

      const offersMap = (env.srv as any).pairingOffers as Map<string, any>;
      if (
        offersMap.size !== 0 ||
        env.db.links.size !== 0 ||
        env.db.authorizations.size !== 0 ||
        env.db.devices.get(env.core.deviceId)?.activeLinkId !== null ||
        env.db.devices.get(env.mov1.deviceId)?.activeLinkId !== null ||
        env.coreMsgs.some((m) => m.type === 'PAIRING_CONFIRMED') ||
        env.mov1Msgs.some((m) => m.type === 'PAIRING_CONFIRMED') ||
        errMov1.code !== '611001' ||
        errMov1.linkId !== offer1LinkId ||
        errMov1.error !== 'OFFER_NOT_FOUND'
      ) {
        throw new Error(`Fallo Prueba 7: links=${env.db.links.size}, offers=${offersMap.size}, err=${JSON.stringify(errMov1)}`);
      }
      console.log(' -> PASÓ: Oferta cancelada en await #1 aborta antes de Firestore y atribuye error a offer1.');
    } finally {
      await env.closeAll();
    }
  }

  console.log('\n[PRUEBA 8] Sustitución de oferta reutilizando el mismo código durante await...');
  {
    const env = await setupServerAndPair();
    try {
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611002' }));
      const reg1 = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_OFFER_REGISTERED', 'Offer 1 registrada');
      const offer1LinkId = reg1.linkId;

      const gate = createControlledGate();
      env.db.setGetDeviceGate((id) => id === env.mov1.deviceId, gate.wait);

      env.mov1Ws.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611002' }));
      await gate.hitPromise;

      const idxBeforeOffer2 = env.coreMsgs.length;
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611002' }));
      const reg2 = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_OFFER_REGISTERED', 'Offer 2 registrada', idxBeforeOffer2);
      const offer2LinkId = reg2.linkId;
      if (offer2LinkId === offer1LinkId) throw new Error('Offer 2 debe tener linkId distinto');

      gate.release();
      const errMov1 = await waitForMsg(env.mov1Msgs, (m) => m.type === 'PAIRING_ERROR', 'PAIRING_ERROR para claim obsoleto');

      const offersMap = (env.srv as any).pairingOffers as Map<string, any>;
      const survivingOffer = offersMap.get('611002');
      if (
        !survivingOffer ||
        survivingOffer.linkId !== offer2LinkId ||
        env.db.links.size !== 0 ||
        env.coreMsgs.some((m) => m.type === 'PAIRING_CONFIRMED') ||
        env.mov1Msgs.some((m) => m.type === 'PAIRING_CONFIRMED') ||
        errMov1.code !== '611002' ||
        errMov1.linkId !== offer1LinkId
      ) {
        throw new Error(`Fallo Prueba 8: surviving=${survivingOffer?.linkId}, expected=${offer2LinkId}, links=${env.db.links.size}`);
      }

      // Verificar que Offer 2 sigue operativa y vincula limpiamente a MÓVIL 2
      env.mov2Ws.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611002' }));
      const confMov2 = await waitForMsg(env.mov2Msgs, (m) => m.type === 'PAIRING_CONFIRMED', 'MÓVIL 2 confirma Offer 2');
      const linksCountAfterOffer2: number = env.db.links.size;
      if (confMov2.link?.linkId !== offer2LinkId || linksCountAfterOffer2 !== 1 || !env.db.links.has(offer2LinkId)) {
        throw new Error('Offer 2 debió poder completarse tras descartar el claim antiguo');
      }
      console.log(' -> PASÓ: Sustitución con mismo código rechaza offer1 sin borrar ni corromper offer2.');
    } finally {
      await env.closeAll();
    }
  }

  console.log('\n[PRUEBA 9] Expiración y desconexión del CORE durante comprobación de suscripción (await #2)...');
  {
    const env = await setupServerAndPair();
    try {
      // 9a: Expiración durante await #2 (verifyPairSubscriptionAccess -> getSubscriber)
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611003' }));
      const regExp = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_OFFER_REGISTERED', 'Offer exp registrada');
      const offersMap = (env.srv as any).pairingOffers as Map<string, any>;
      const offerExp = offersMap.get('611003');

      const subGate1 = createControlledGate();
      env.db.setGetSubscriberGate((uid) => uid === subUid, subGate1.wait);

      env.mov1Ws.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611003' }));
      await subGate1.hitPromise;
      offerExp.expiresAt = Date.now() - 50;
      subGate1.release();

      const errExp = await waitForMsg(env.mov1Msgs, (m) => m.type === 'PAIRING_ERROR' && m.code === '611003', 'OFFER_EXPIRED en await #2');
      if (
        errExp.error !== 'OFFER_EXPIRED' ||
        errExp.linkId !== regExp.linkId ||
        offersMap.has('611003') ||
        env.db.links.size !== 0 ||
        env.mov1Msgs.some((m) => m.type === 'PAIRING_CONFIRMED')
      ) {
        throw new Error(`Fallo Prueba 9a: ${JSON.stringify(errExp)}, links=${env.db.links.size}`);
      }

      // 9b: Desconexión de CORE durante await #2 (getSubscriber)
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611004' }));
      const regDisc = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_OFFER_REGISTERED' && m.code === '611004', 'Offer disc registrada');

      const subGate2 = createControlledGate();
      env.db.setGetSubscriberGate((uid) => uid === subUid, subGate2.wait);

      env.mov1Ws.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611004' }));
      await subGate2.hitPromise;

      env.coreWs.close();
      await new Promise((r) => setTimeout(r, 40));
      subGate2.release();

      const errDisc = await waitForMsg(env.mov1Msgs, (m) => m.type === 'PAIRING_ERROR' && m.code === '611004', 'Error por desconexión CORE en await #2');
      if (
        errDisc.linkId !== regDisc.linkId ||
        offersMap.has('611004') ||
        env.db.links.size !== 0 ||
        env.db.devices.get(env.mov1.deviceId)?.activeLinkId !== null ||
        env.mov1Msgs.some((m) => m.type === 'PAIRING_CONFIRMED')
      ) {
        throw new Error(`Fallo Prueba 9b: ${JSON.stringify(errDisc)}, links=${env.db.links.size}`);
      }
      console.log(' -> PASÓ: Expiración y desconexión de CORE durante suscripción abortan sin persistir.');
    } finally {
      await env.closeAll();
    }
  }

  console.log('\n[PRUEBA 10] Dos terminales reclamando concurrentemente la misma oferta + protección Firestore...');
  {
    const env = await setupServerAndPair();
    try {
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611005' }));
      const reg = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_OFFER_REGISTERED', 'Offer conc registrada');
      const offerLinkId = reg.linkId;
      const offersMap = (env.srv as any).pairingOffers as Map<string, any>;
      const capturedOffer = { ...offersMap.get('611005') };

      const gate = createControlledGate();
      env.db.setGetDeviceGate((id) => id === env.mov1.deviceId, gate.wait);

      env.mov1Ws.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611005' }));
      await gate.hitPromise;

      // MÓVIL 2 intenta reclamar la misma oferta mientras MÓVIL 1 está en CLAIMING
      env.mov2Ws.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611005' }));
      const errMov2 = await waitForMsg(env.mov2Msgs, (m) => m.type === 'PAIRING_ERROR', 'MÓVIL 2 rechazado con OFFER_ALREADY_CLAIMED');
      if (errMov2.error !== 'OFFER_ALREADY_CLAIMED' || errMov2.code !== '611005' || errMov2.linkId !== offerLinkId) {
        throw new Error(`MÓVIL 2 debió recibir OFFER_ALREADY_CLAIMED para offer original: ${JSON.stringify(errMov2)}`);
      }

      gate.release();
      const confCore = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_CONFIRMED', 'CORE confirma con MÓVIL 1');
      const confMov1 = await waitForMsg(env.mov1Msgs, (m) => m.type === 'PAIRING_CONFIRMED', 'MÓVIL 1 confirma');

      if (
        confCore.link?.linkId !== offerLinkId ||
        confMov1.link?.linkId !== offerLinkId ||
        offersMap.size !== 0 ||
        env.db.links.size !== 1 ||
        env.db.links.get(offerLinkId)?.terminalDeviceId !== env.mov1.deviceId ||
        env.db.devices.get(env.mov2.deviceId)?.activeLinkId !== null ||
        env.mov2Msgs.some((m) => m.type === 'PAIRING_CONFIRMED')
      ) {
        throw new Error('Fallo Prueba 10a: solo MÓVIL 1 debió vincularse con offerLinkId');
      }

      // 10b: Defensa atómica en Firestore si otro proceso/instancia intentara confirmar MÓVIL 2 sobre el mismo linkId
      const crossProcSameLink = await (env.srv as any).confirmPairingOfferAtomic(
        env.db.store,
        capturedOffer,
        { deviceId: env.mov2.deviceId, publicKeySpkiBase64: env.mov2.publicKeySpkiBase64 },
        () => true
      );
      if (
        crossProcSameLink.ok ||
        crossProcSameLink.code !== 'OFFER_ALREADY_CLAIMED' ||
        env.db.links.get(offerLinkId)?.terminalDeviceId !== env.mov1.deviceId
      ) {
        throw new Error(`Fallo Prueba 10b: Firestore debió rechazar sobrescritura del mismo linkId: ${JSON.stringify(crossProcSameLink)}`);
      }

      // 10c: Defensa atómica en Firestore contra una oferta obsoleta (LNK-OLD) si CORE ya tiene un vínculo posterior
      const staleOldOffer = {
        ...capturedOffer,
        linkId: 'LNK-STALE-OBSOLETE-999',
        expectedCoreActiveLinkId: null
      };
      const staleAttempt = await (env.srv as any).confirmPairingOfferAtomic(
        env.db.store,
        staleOldOffer,
        { deviceId: env.mov2.deviceId, publicKeySpkiBase64: env.mov2.publicKeySpkiBase64 },
        () => true
      );
      if (
        staleAttempt.ok ||
        staleAttempt.code !== 'STALE_PAIRING_OFFER' ||
        env.db.devices.get(env.core.deviceId)?.activeLinkId !== offerLinkId ||
        env.db.links.get(offerLinkId)?.status !== 'active'
      ) {
        throw new Error(`Fallo Prueba 10c: Firestore debió rechazar oferta obsoleta: ${JSON.stringify(staleAttempt)}`);
      }
      console.log(' -> PASÓ: Concurrencia en RAM y validaciones atómicas en Firestore protegen frente a doble terminal y ofertas obsoletas.');
    } finally {
      await env.closeAll();
    }
  }

  console.log('\n[PRUEBA 11] Confirmaciones SAS concurrentes y sustitución durante confirmDevicePairingAtomic...');
  {
    const env = await setupServerAndPair();
    try {
      // 11a: Bloqueo de confirmación SAS concurrente, PAIRING_CANCEL y PAIRING_OFFER durante CONFIRMING
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611006' }));
      const regSas1 = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_OFFER_REGISTERED', 'Offer SAS 1 registrada');
      const sasLinkId = regSas1.linkId;

      env.mov1Ws.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611006', requireSas: true }));
      await waitForMsg(env.mov1Msgs, (m) => m.type === 'PAIRING_OFFER_FOUND', 'PAIRING_OFFER_FOUND SAS');
      await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_CLAIM_RECEIVED', 'PAIRING_CLAIM_RECEIVED SAS');

      env.coreWs.send(JSON.stringify({ type: 'PAIRING_CONFIRM', code: '611006' }));
      await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_AWAITING_PEER', 'CORE espera confirmación SAS de MÓVIL');

      const txGate = createControlledGate();
      env.db.setGetLinkGate((id) => id === sasLinkId, txGate.wait);

      env.mov1Ws.send(JSON.stringify({ type: 'PAIRING_CONFIRM', code: '611006' }));
      await txGate.hitPromise;

      const offersMap = (env.srv as any).pairingOffers as Map<string, any>;
      if (offersMap.get('611006')?.status !== 'CONFIRMING') {
        throw new Error(`La oferta debió pasar a CONFIRMING, estado actual: ${offersMap.get('611006')?.status}`);
      }

      // Segundo PAIRING_CONFIRM concurrente rechazado con PAIRING_CONFIRMATION_IN_PROGRESS
      const errConfirmIdx = env.mov1Msgs.length;
      env.mov1Ws.send(JSON.stringify({ type: 'PAIRING_CONFIRM', code: '611006' }));
      const dupErr = await waitForMsg(env.mov1Msgs, (m) => m.type === 'PAIRING_ERROR', 'Confirmación concurrente rechazada', errConfirmIdx);
      if (dupErr.error !== 'PAIRING_CONFIRMATION_IN_PROGRESS' || dupErr.code !== '611006' || dupErr.linkId !== sasLinkId) {
        throw new Error(`Error inesperado ante confirmación concurrente: ${JSON.stringify(dupErr)}`);
      }

      // PAIRING_CANCEL y PAIRING_OFFER no sustituyen ni eliminan durante CONFIRMING
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_CANCEL', code: '611006' }));
      const errCoreIdx = env.coreMsgs.length;
      env.coreWs.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611006' }));
      const offerErr = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_ERROR', 'PAIRING_OFFER bloqueado durante CONFIRMING', errCoreIdx);
      if (offerErr.error !== 'PAIRING_CONFIRMATION_IN_PROGRESS' || offersMap.get('611006')?.linkId !== sasLinkId) {
        throw new Error(`PAIRING_OFFER debió bloquearse durante CONFIRMING: ${JSON.stringify(offerErr)}`);
      }

      txGate.release();
      const coreConf = await waitForMsg(env.coreMsgs, (m) => m.type === 'PAIRING_CONFIRMED', 'CORE recibe PAIRING_CONFIRMED SAS');
      const movConf = await waitForMsg(env.mov1Msgs, (m) => m.type === 'PAIRING_CONFIRMED', 'MÓVIL recibe PAIRING_CONFIRMED SAS');
      if (
        coreConf.link?.linkId !== sasLinkId ||
        movConf.link?.linkId !== sasLinkId ||
        env.coreMsgs.filter((m) => m.type === 'PAIRING_CONFIRMED').length !== 1 ||
        env.coreMsgs.some((m) => m.type === 'PAIRING_CANCELLED') ||
        offersMap.size !== 0 ||
        !env.db.links.has(sasLinkId)
      ) {
        throw new Error('Fallo Prueba 11a en flujo SAS protegido');
      }

      // 11b: Si durante confirmDevicePairingAtomic la entrada en pairingOffers fuera reemplazada en mapa por una nueva oferta con el mismo código,
      //      la confirmación antigua aborta en transacción y NO borra la nueva oferta del mapa.
      env.db.devices.set(env.core.deviceId, { ...env.db.devices.get(env.core.deviceId)!, status: 'registered', activeLinkId: null, pairedPeerDeviceId: null });
      env.db.devices.set(env.mov2.deviceId, { ...env.db.devices.get(env.mov2.deviceId)!, status: 'registered', activeLinkId: null, pairedPeerDeviceId: null });
      const coreWs2 = await authenticateDirectSocket(env.url, env.db.devices.get(env.core.deviceId)!, 'tok-uid-conc-core', null, validHeaders);
      const mov2Ws2 = await authenticateDirectSocket(env.url, env.db.devices.get(env.mov2.deviceId)!, 'tok-uid-conc-m2', null, validHeaders);
      const core2Msgs = attachRecorder(coreWs2);
      const mov2_2Msgs = attachRecorder(mov2Ws2);

      coreWs2.send(JSON.stringify({ type: 'PAIRING_OFFER', code: '611007' }));
      const regSas2 = await waitForMsg(core2Msgs, (m) => m.type === 'PAIRING_OFFER_REGISTERED', 'Offer SAS 2 registrada');
      const sas2LinkId = regSas2.linkId;

      mov2Ws2.send(JSON.stringify({ type: 'PAIRING_CLAIM', code: '611007', requireSas: true }));
      await waitForMsg(mov2_2Msgs, (m) => m.type === 'PAIRING_OFFER_FOUND', 'PAIRING_OFFER_FOUND SAS 2');
      coreWs2.send(JSON.stringify({ type: 'PAIRING_CONFIRM', code: '611007' }));
      await waitForMsg(core2Msgs, (m) => m.type === 'PAIRING_AWAITING_PEER', 'CORE espera confirmación SAS 2');

      const txGate2 = createControlledGate();
      env.db.setGetLinkGate((id) => id === sas2LinkId, txGate2.wait);

      mov2Ws2.send(JSON.stringify({ type: 'PAIRING_CONFIRM', code: '611007' }));
      await txGate2.hitPromise;

      const replacementOffer = {
        ...offersMap.get('611007'),
        linkId: 'LNK-REPLACEMENT-611007',
        status: 'OFFERING'
      };
      offersMap.set('611007', replacementOffer);
      txGate2.release();

      const staleErr = await waitForMsg(mov2_2Msgs, (m) => m.type === 'PAIRING_ERROR' && m.linkId === sas2LinkId, 'Error OFFER_NO_LONGER_VALID en SAS 2');
      if (
        staleErr.error !== 'OFFER_NO_LONGER_VALID' ||
        offersMap.get('611007') !== replacementOffer ||
        env.db.links.has(sas2LinkId) ||
        core2Msgs.some((m) => m.type === 'PAIRING_CONFIRMED' && m.link?.linkId === sas2LinkId) ||
        mov2_2Msgs.some((m) => m.type === 'PAIRING_CONFIRMED' && m.link?.linkId === sas2LinkId)
      ) {
        throw new Error(`Fallo Prueba 11b: map=${offersMap.get('611007')?.linkId}, err=${JSON.stringify(staleErr)}`);
      }
      coreWs2.close();
      mov2Ws2.close();
      console.log(' -> PASÓ: SAS concurrente bloqueado y oferta nueva preservada si el mapa cambia durante confirmDevicePairingAtomic.');
    } finally {
      await env.closeAll();
    }
  }
}

runAllRelayTests().catch((err) => {
  console.error('\n[FALLO EN PRUEBA]:', err);
  process.exit(1);
});
