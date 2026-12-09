# Web Downloader

Servicio Node.js que captura una página web con Chromium y genera un ZIP con el HTML, recursos HTTP(S) observados y un informe.

## Requisitos del servidor

- Node.js 22.17 o superior.
- El paquete `@sparticuz/chromium` incluye Chromium y las bibliotecas necesarias para ejecutarlo en entornos tipo serverless.
- Un entorno de servidor que permita ejecutar procesos Chromium y conexiones salientes.

## Ejecución

```bash
npm install
npm start
```

El servidor escucha en `0.0.0.0:$PORT` (por defecto 3000). La interfaz se sirve desde `public/index.html`.

## Despliegue en Enzonic

- Runtime: Node.js 22 o superior (el proyecto solicita Node.js 22.17+).
- Install command: `npm install`.
- Build command y Output directory: vacíos.
- Mantén el proyecto en modo servidor Node.js/Express.
- Ya no es necesario descargar Chromium con un comando adicional: el paquete incluye el navegador y sus bibliotecas de ejecución.

## Seguridad y límites

- Solo HTTP/HTTPS.
- Bloquea dominios locales y direcciones IP no públicas, también al interceptar solicitudes del navegador.
- Límite aproximado de 350 recursos, 80 MB totales y 20 MB por recurso.
- No captura páginas autenticadas, peticiones POST, DRM, canvas/WebGL ni iframes como documentos independientes.
- No debe exponerse sin límites de uso: una captura ejecuta un navegador y consume CPU/memoria.

## Health check

`GET /health` devuelve JSON con `ok: true`.
