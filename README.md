# VEL 0.1 — Relay y módulo Android en desarrollo

Este repositorio contiene principalmente el servidor **WebSocket Relay** de VEL 0.1 y, además, un subproyecto Android en Kotlin/Jetpack Compose.

La aplicación que actualmente se desarrolla y valida como producto principal de VEL 0.1 está en el repositorio `pb927057-lgtm/vel-core-cloudflare-01` y se publica como **PWA** mediante Cloudflare. No debe confundirse ese producto con el subproyecto Android de este repositorio.

## Componentes

| Componente | Ubicación | Estado verificable |
|---|---|---|
| PWA VEL CORE / VEL MÓVIL | Repositorio `vel-core-cloudflare-01` | Compilación y pruebas automatizadas aprobadas en GitHub Actions; la prueba en dos teléfonos reales sigue pendiente |
| Worker/API | Cloudflare, desde `vel-core-cloudflare-01` | El paquete supera el dry-run de Wrangler; el despliegue real se verifica por separado |
| Relay WebSocket | Este repositorio, `relay-server.ts` | Pruebas automatizadas y comprobación TypeScript aprobadas en GitHub Actions |
| Aplicación Android nativa | `app/` | Hay código y configuración Gradle; no se debe afirmar que existe un APK compilado y probado hasta que una compilación Android lo demuestre |

## Relay en Render

El servicio Relay utiliza Node.js, Express y WebSocket.

- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/health`

Variables de entorno:
- `FIREBASE_PROJECT_ID`
- `FIREBASE_SERVICE_ACCOUNT` (secreto; nunca guardar su contenido en Git)
- `RELAY_ALLOWED_ORIGINS`

El endpoint `/health` debe informar el estado del proceso y el diagnóstico de Firestore. Que el proceso esté activo no basta para confirmar conectividad con Firestore: comprobar que `firestoreReadConnectivity` indique `CONNECTED`.

## Validación automatizada del Relay

El flujo actual `.github/workflows/relay-validation.yml` ejecuta:
- instalación de dependencias;
- pruebas de integración del Relay;
- comprobación TypeScript;
- verificación del comando de inicio utilizado por Render.

Que estas pruebas pasen valida el código en el entorno automatizado. No demuestra por sí solo que Render esté desplegado, que Firestore esté accesible en producción ni que dos teléfonos estén conectados.

## Subproyecto Android

La carpeta `app/` contiene un proyecto Android con Kotlin y Jetpack Compose. La documentación de compilación debe considerarse orientativa hasta que se ejecute y apruebe una compilación real con JDK y Android SDK compatibles.

En el estado actual del repositorio, el único flujo de GitHub Actions visible es `relay-validation.yml`; no hay un flujo `android.yml` que compile y publique un APK. Por tanto, no se debe asumir que hay un APK disponible en los artefactos de Actions.

## Principios de VEL

- CORE conserva los datos personales.
- MÓVIL solo mantiene la copia temporal necesaria para el envío y la elimina tras confirmación de CORE.
- El Relay transporta datos cifrados y no debe persistir contenido personal en disco, logs ni bases de datos.
- Si la entrega no puede confirmarse, VEL informa el fallo o estado desconocido; no crea una cola persistente ni envía automáticamente más tarde.
- La revocación y el reemplazo del móvil se gestionan desde CORE. Si no hay conexión, el estado queda pendiente o desconocido hasta recibir confirmación.

## Repositorios

- PWA y Worker: `https://github.com/pb927057-lgtm/vel-core-cloudflare-01`
- Relay y subproyecto Android: `https://github.com/pb927057-lgtm/server-vel`
