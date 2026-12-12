// src/main/auto-import-gastos.js
// Importación automática de gastos: lee los CSV de una carpeta elegida por el
// usuario (la de "Control de gastos/Para Mipyme" en Google Drive, donde Claude
// deja cada lunes los gastos de la semana) para que el renderer los importe
// con window.ImportarGastos sin que nadie apriete nada.
//
// Configuración en userData/auto-import-gastos.json:
//   { "carpeta": "/ruta/a/Para Mipyme", "negocio": "<businessId opcional>" }
// "negocio" es el perfil donde se cargan los gastos; si falta, el renderer lo
// decide y lo guarda.
//
// Las funciones *En(dir) no dependen de Electron (se prueban con Node); las
// que usan la app o los diálogos piden electron recién cuando se llaman.
//
// La carpeta se lee con fs.promises: en Google Drive, la primera lectura puede
// quedar esperando el aviso de permiso de macOS o la descarga de un archivo
// que está solo en la nube, y con fs sincrónico eso congelaba toda la app.
// La configuración (en userData, local) se sigue leyendo sincrónica.

const path = require('node:path');
const fs = require('node:fs');
const fsp = fs.promises;

const ARCHIVO_CONFIG = 'auto-import-gastos.json';
const MAX_BYTES = 5 * 1024 * 1024; // un CSV semanal pesa unos pocos KB

function _userData() {
  const { app } = require('electron');
  return app.getPath('userData');
}

function leerConfigEn(dir) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dir, ARCHIVO_CONFIG), 'utf8'));
    return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  } catch {
    return {};
  }
}

function guardarConfigEn(dir, cambios) {
  const c = { ...leerConfigEn(dir), ...cambios };
  fs.writeFileSync(path.join(dir, ARCHIVO_CONFIG), JSON.stringify(c, null, 2));
  return c;
}

async function _esCarpeta(p) {
  if (!p) return false;
  try { return (await fsp.stat(p)).isDirectory(); } catch { return false; }
}

// → Promise<{ carpeta, existe, negocio }>
async function estadoEn(dir) {
  const c = leerConfigEn(dir);
  const carpeta = typeof c.carpeta === 'string' ? c.carpeta : '';
  return { carpeta, existe: await _esCarpeta(carpeta), negocio: typeof c.negocio === 'string' ? c.negocio : null };
}

// Los .csv de la carpeta configurada: Promise<[{ nombre, mtimeMs, texto }]>.
// Sin configuración o sin carpeta devuelve [] (no es un error).
async function listarEn(dir) {
  const { carpeta, existe } = await estadoEn(dir);
  if (!existe) return [];
  let nombres;
  try { nombres = await fsp.readdir(carpeta); } catch (err) {
    console.error('[auto-import-gastos] no se pudo leer la carpeta', err && err.message);
    return [];
  }
  const csv = nombres
    .filter(n => /\.csv$/i.test(n) && !n.startsWith('.') && !n.startsWith('~$'))
    .sort();
  const archivos = [];
  for (const nombre of csv) {
    const p = path.join(carpeta, nombre);
    try {
      const st = await fsp.stat(p);
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      archivos.push({ nombre, mtimeMs: Math.floor(st.mtimeMs), texto: await fsp.readFile(p, 'utf8') });
    } catch (err) {
      console.error('[auto-import-gastos] no se pudo leer', nombre, err && err.message);
    }
  }
  return archivos;
}

function estado() { return estadoEn(_userData()); }
function listar() { return listarEn(_userData()); }

async function fijarNegocio(negocio) {
  if (!negocio || typeof negocio !== 'string') return { ok: false };
  guardarConfigEn(_userData(), { negocio });
  return { ok: true, ...(await estado()) };
}

// Diálogo para elegir la carpeta. Si viene negocio, ese perfil queda como destino.
async function elegirCarpeta(mainWindow, negocio) {
  const { app, dialog } = require('electron');
  const actual = (await estado()).carpeta;
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Carpeta con los gastos para importar',
    buttonLabel: 'Usar esta carpeta',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: (await _esCarpeta(actual)) ? actual : app.getPath('documents'),
  });
  if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, cancelado: true };
  const cambios = { carpeta: r.filePaths[0] };
  if (negocio && typeof negocio === 'string') cambios.negocio = negocio;
  guardarConfigEn(_userData(), cambios);
  return { ok: true, ...(await estado()) };
}

module.exports = {
  ARCHIVO_CONFIG,
  leerConfigEn,
  guardarConfigEn,
  estadoEn,
  listarEn,
  estado,
  listar,
  fijarNegocio,
  elegirCarpeta,
};
