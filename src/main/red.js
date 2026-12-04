// Red — pedido HTTPS compartido por las integraciones del proceso principal.
//
// pedir(opciones, cuerpo) resuelve con { status, headers, buffer } cuando la
// respuesta llegó COMPLETA y rechaza en cualquier otro caso:
//   · la red falla antes de responder,
//   · pasan `opciones.timeout` ms sin actividad,
//   · la conexión se corta a mitad de la respuesta,
//   · en total tarda más de 3 × timeout.
//
// El tercer caso es el que importa: si el servidor corta después de mandar
// los encabezados, Node no emite 'end' en la respuesta ni 'error' en el
// pedido. Sin escuchar el corte, la llamada queda esperando para siempre y
// la sincronización se queda pegada hasta reiniciar la app.

'use strict';

const https = require('node:https');

function pedir(opciones, cuerpo) {
  return new Promise((resolve, reject) => {
    const timeout = Number(opciones && opciones.timeout) || 30000;
    let listo = false;
    let tope = null;
    // Se avisa una sola vez: lo primero que ocurra gana.
    const cerrar = (fn, valor) => {
      if (listo) return;
      listo = true;
      clearTimeout(tope);
      fn(valor);
    };
    const cortada = () => new Error('Conexión cortada');
    const req = https.request(opciones, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => cerrar(resolve, { status: res.statusCode || 0, headers: res.headers || {}, buffer: Buffer.concat(chunks) }));
      res.on('error', (e) => cerrar(reject, e || cortada()));
      res.on('aborted', () => cerrar(reject, cortada()));
      res.on('close', () => { if (!res.complete) cerrar(reject, cortada()); });
    });
    req.on('error', (e) => cerrar(reject, e));
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    // Tope total: tampoco una respuesta que gotea de a poco deja la llamada abierta.
    tope = setTimeout(() => { cerrar(reject, new Error('Timeout')); req.destroy(); }, timeout * 3);
    if (cuerpo != null) req.write(cuerpo);
    req.end();
  });
}

module.exports = { pedir };
