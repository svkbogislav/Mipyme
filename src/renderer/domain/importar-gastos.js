// src/renderer/domain/importar-gastos.js
// Importa gastos ya categorizados desde un CSV: el que deja Claude cada lunes
// en "02 — Financiero/Control de gastos/Para Mipyme/", sacado de las cartolas
// de Tenpo y Mercado Pago.
//
// Formato del CSV (con encabezado, separado por coma o punto y coma):
//   fecha,monto,categoria,proveedor,descripcion,metodo,id_externo
//   2026-11-17,45990,Publicidad,Meta,"FACEBK *ADS 123",Tarjeta débito,tenpo-2026-11-17-45990-1
//
// Reglas:
//   - Nunca duplica: si ya existe un gasto con el mismo id_externo, se salta.
//   - Si ya hay un gasto sin id_externo (cargado a mano, recurrente o traído
//     por otra sincronización) con el mismo monto y fecha a 3 días o menos,
//     también se salta, se cuenta como "ya estaba" y queda enlazado al id.
//     Las comisiones estimadas por la app (auto_estimado) no cuentan.
//   - Categorías que no existan se agregan a la configuración (antes de "Otros").
//   - Monto siempre positivo (el CSV puede traerlo con signo menos).
//
// Importación automática (importarArchivosNuevos): recibe los CSV de la carpeta
// elegida en Configuración y procesa solo los que no están en
// state.importacionesAuto (nombre + fecha de modificación).
//
// Módulo funcional: muta `state` in-place y devuelve un resumen. El caller
// persiste. Sin DOM. Funciona en el navegador (window.ImportarGastos) y en
// Node (module.exports) para las pruebas.

(function (root) {
  'use strict';

  const COLUMNAS = ['fecha', 'monto', 'categoria', 'proveedor', 'descripcion', 'metodo', 'id_externo'];
  const METODOS = ['Transferencia', 'Tarjeta crédito', 'Tarjeta débito', 'Efectivo', 'Webpay', 'Otro'];
  const DIAS_TOLERANCIA = 3;
  const MAX_REGISTRO_AUTO = 200;

  function _detectarDelim(linea) {
    const comas = (linea.match(/,/g) || []).length;
    const pyc = (linea.match(/;/g) || []).length;
    return pyc > comas ? ';' : ',';
  }

  // Parser CSV con comillas (RFC 4180), incluye saltos de línea dentro de comillas.
  function parsearCSV(texto) {
    const t = String(texto || '').replace(/^﻿/, '');
    const primera = t.split(/\r?\n/).find(l => l.trim()) || '';
    const delim = _detectarDelim(primera);
    const filas = [];
    let fila = [], campo = '', enComillas = false;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (enComillas) {
        if (c === '"') {
          if (t[i + 1] === '"') { campo += '"'; i++; }
          else enComillas = false;
        } else campo += c;
      } else if (c === '"') enComillas = true;
      else if (c === delim) { fila.push(campo); campo = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && t[i + 1] === '\n') i++;
        fila.push(campo); campo = '';
        if (fila.some(x => x.trim() !== '')) filas.push(fila);
        fila = [];
      } else campo += c;
    }
    fila.push(campo);
    if (fila.some(x => x.trim() !== '')) filas.push(fila);
    if (filas.length === 0) return [];

    const enc = filas[0].map(h => h.trim().toLowerCase());
    const faltan = ['fecha', 'monto'].filter(c => !enc.includes(c));
    if (faltan.length) throw new Error('Al archivo le faltan las columnas: ' + faltan.join(', '));
    return filas.slice(1).map(f => {
      const o = {};
      enc.forEach((h, i) => { o[h] = (f[i] || '').trim(); });
      return o;
    });
  }

  // "45.990", "-45990", "$45.990", "45990.00" → 45990
  function _monto(raw) {
    let s = String(raw || '').replace(/[$\s]/g, '');
    if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(',', '.');
    const n = Math.abs(Math.round(Number(s)));
    return Number.isFinite(n) ? n : NaN;
  }

  // "2026-11-17" o "17/11/2026" o "17-11-2026" → "2026-11-17"
  function _fecha(raw) {
    const s = String(raw || '').trim();
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
    if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    return null;
  }

  function _dias(a, b) {
    return Math.abs((new Date(a + 'T12:00:00') - new Date(b + 'T12:00:00')) / 86400000);
  }

  function _metodo(raw) {
    const m = METODOS.find(x => x.toLowerCase() === String(raw || '').trim().toLowerCase());
    return m || 'Transferencia';
  }

  function _uidPorDefecto() {
    return 'g_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  // Igual que buscarOCrearProveedor() de index.html, pero sobre el state que
  // se le pasa (la importación automática puede escribir en un perfil que no
  // es el activo).
  function _proveedorEn(state, nombre) {
    if (!nombre) return null;
    if (!state.config.proveedores) state.config.proveedores = [];
    const bajo = nombre.toLowerCase();
    const found = state.config.proveedores.find(p => (p.nombre || '').toLowerCase() === bajo);
    if (found) return found.id;
    const id = 'prov_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    state.config.proveedores.push({ id, nombre, rut: '', email: '', telefono: '', notas: '' });
    return id;
  }

  function _agregarCategoria(state, categoria) {
    const cats = state.config.categorias;
    if (cats.includes(categoria)) return false;
    const iOtros = cats.indexOf('Otros');
    if (iOtros >= 0) cats.splice(iOtros, 0, categoria);
    else cats.push(categoria);
    return true;
  }

  // opts: { uid: fn, buscarOCrearProveedor: fn(nombre)→id, accountId }
  function importarGastos(state, filas, opts) {
    opts = opts || {};
    const nuevoId = opts.uid || _uidPorDefecto;
    const proveedorId = opts.buscarOCrearProveedor || (nombre => _proveedorEn(state, nombre));
    if (!state.gastos) state.gastos = [];
    if (!state.config) state.config = {};
    if (!Array.isArray(state.config.categorias)) state.config.categorias = [];

    const res = { agregados: 0, repetidos: 0, yaEstaban: 0, errores: [], categoriasNuevas: [], total: 0 };
    const usados = new Set(); // gastos existentes ya "tomados" por una fila de este import

    filas.forEach((f, i) => {
      const fecha = _fecha(f.fecha);
      const monto = _monto(f.monto);
      if (!fecha || !monto) {
        res.errores.push(`Fila ${i + 2}: fecha o monto inválido`);
        return;
      }
      const idExt = f.id_externo || '';
      if (idExt && state.gastos.some(g => g.id_externo === idExt)) { res.repetidos++; return; }

      // Las comisiones estimadas (auto_estimado) no cuentan: son un cálculo
      // de la app que se rehace solo, no un cargo real.
      const parecido = state.gastos.find(g =>
        !g.id_externo && !g.auto_estimado && !usados.has(g.id) &&
        Number(g.monto) === monto && g.fecha && _dias(g.fecha, fecha) <= DIAS_TOLERANCIA);
      if (parecido) {
        usados.add(parecido.id);
        if (idExt) parecido.id_externo = idExt; // queda enlazado: la próxima vez se reconoce directo
        res.yaEstaban++;
        return;
      }

      const categoria = f.categoria || 'Por clasificar';
      if (_agregarCategoria(state, categoria)) res.categoriasNuevas.push(categoria);
      const proveedor = f.proveedor || '';
      const gasto = {
        id: nuevoId(),
        fecha,
        monto,
        categoria,
        proveedor,
        proveedor_id: proveedor ? proveedorId(proveedor) : null,
        descripcion: f.descripcion || '',
        metodo: _metodo(f.metodo),
        account_id: opts.accountId || state.config.cuenta_default_id,
        attachments: [],
        origen: 'importado'
      };
      if (idExt) gasto.id_externo = idExt;
      state.gastos.push(gasto);
      usados.add(gasto.id);
      res.agregados++;
    });
    res.total = filas.length;
    return res;
  }

  // Clave con la que se recuerda un archivo ya procesado.
  function claveArchivo(a) {
    return `${a.nombre}|${Math.floor(Number(a.mtimeMs) || 0)}`;
  }

  // archivos: [{ nombre, mtimeMs, texto }] (los CSV de la carpeta).
  // opts: { uid, accountId, ahora: ISO string }.
  // Procesa solo los que no están en state.importacionesAuto, los anota y
  // devuelve { agregados, yaEstaban, repetidos, errores, archivos: [nombres] }.
  // Un archivo que no se pudo leer también se anota (no se reintenta en cada
  // apertura); si lo corrigen, cambia su fecha y se vuelve a leer.
  function importarArchivosNuevos(state, archivos, opts) {
    opts = opts || {};
    if (!Array.isArray(state.importacionesAuto)) state.importacionesAuto = [];
    const vistos = new Set(state.importacionesAuto.map(claveArchivo));
    const total = { agregados: 0, yaEstaban: 0, repetidos: 0, errores: [], categoriasNuevas: [], archivos: [] };
    (archivos || []).forEach(a => {
      if (!a || !a.nombre) return;
      const clave = claveArchivo(a);
      if (vistos.has(clave)) return;
      vistos.add(clave);
      const registro = { nombre: a.nombre, mtimeMs: Math.floor(Number(a.mtimeMs) || 0), at: opts.ahora || new Date().toISOString(), agregados: 0 };
      try {
        const r = importarGastos(state, parsearCSV(a.texto), { uid: opts.uid, accountId: opts.accountId });
        registro.agregados = r.agregados;
        total.agregados += r.agregados;
        total.yaEstaban += r.yaEstaban;
        total.repetidos += r.repetidos;
        total.errores.push(...r.errores.map(e => `${a.nombre}: ${e}`));
        r.categoriasNuevas.forEach(c => { if (!total.categoriasNuevas.includes(c)) total.categoriasNuevas.push(c); });
      } catch (err) {
        registro.error = String((err && err.message) || err);
        total.errores.push(`${a.nombre}: ${registro.error}`);
      }
      state.importacionesAuto.push(registro);
      total.archivos.push(a.nombre);
    });
    if (state.importacionesAuto.length > MAX_REGISTRO_AUTO) {
      state.importacionesAuto = state.importacionesAuto.slice(-MAX_REGISTRO_AUTO);
    }
    return total;
  }

  // A qué perfil van los gastos automáticos.
  //   negocioCfg: el guardado en la configuración (o null).
  //   perfiles: [{ id, personal: bool }] sin la vista consolidada.
  //   activoId: el perfil abierto ahora.
  // Devuelve { id, fijar } (fijar = hay que guardarlo en la configuración)
  // o null si no se puede saber sin preguntar.
  function elegirPerfilDestino(negocioCfg, perfiles, activoId) {
    const lista = (perfiles || []).filter(p => p && p.id);
    if (negocioCfg && lista.some(p => p.id === negocioCfg)) return { id: negocioCfg, fijar: false };
    const empresas = lista.filter(p => !p.personal);
    if (empresas.length === 1) return { id: empresas[0].id, fijar: true };
    if (empresas.some(p => p.id === activoId)) return { id: activoId, fijar: true };
    return null;
  }

  const api = { parsearCSV, importarGastos, importarArchivosNuevos, elegirPerfilDestino, claveArchivo, COLUMNAS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ImportarGastos = api;
})(typeof window !== 'undefined' ? window : null);
