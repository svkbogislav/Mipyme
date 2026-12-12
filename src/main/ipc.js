// src/main/ipc.js
// Punto central donde registramos TODOS los handlers IPC del main process.
// Cada handler delega a un módulo especializado. Tener un solo lugar con la
// superficie IPC facilita auditar qué puede invocar el renderer.
//
// Patrón:
//   - Funciones puras (sin acceso a la BrowserWindow) → llamada directa.
//   - Funciones que necesitan la ventana (dialogs, webContents.send) reciben
//     `mainWindow` por argumento. Lo obtenemos vía el callback `getMainWindow`
//     que pasa main.js, así siempre referencia la instancia vigente.

const { ipcMain } = require('electron');
const env = require('./env');
const shopifyApi = require('./shopify-api');
const shopifyOAuth = require('./shopify-oauth');
const metaApi = require('./meta-api');
const googleApi = require('./google-api');
const siiApi = require('./sii-api');
const preciosApi = require('./precios-api');
const fintocApi = require('./fintoc-api');
const mercadopagoApi = require('./mercadopago-api');
const updater = require('./updater');
const attachments = require('./attachments');
const autoImportGastos = require('./auto-import-gastos');

function register({ getMainWindow }) {
  const win = () => getMainWindow();

  // === Shopify ===
  ipcMain.handle('shopify:status',      async (_e, creds)  => shopifyApi.status(creds));
  ipcMain.handle('shopify:refresh',     async (_e, creds)  => shopifyApi.refreshAll(creds));
  ipcMain.handle('shopify:test',        async (_e, creds)  => shopifyApi.test(creds));
  ipcMain.handle('shopify:oauth-start', async (_e, params) => shopifyOAuth.start(params));
  ipcMain.handle('shopify:oauth-port',  async ()           => shopifyOAuth.PORT);

  // === Meta Ads ===
  ipcMain.handle('meta:test',           async (_e, creds) => metaApi.test(creds));
  ipcMain.handle('meta:fetchSpend',     async (_e, args)  => metaApi.fetchSpend(args));
  ipcMain.handle('meta:fetchCampaigns', async (_e, args)  => metaApi.fetchCampaigns(args));

  // === Google Ads ===
  ipcMain.handle('google:test',           async (_e, creds) => googleApi.test(creds));
  ipcMain.handle('google:fetchSpend',     async (_e, args)  => googleApi.fetchSpend(args));
  ipcMain.handle('google:fetchCampaigns', async (_e, args)  => googleApi.fetchCampaigns(args));

  // === SII / Facturación electrónica (LibreDTE) ===
  ipcMain.handle('sii:test',           async (_e, creds) => siiApi.test(creds));
  ipcMain.handle('sii:emitirDTE',      async (_e, args)  => siiApi.emitirDTE(args));
  ipcMain.handle('sii:estadoDTE',      async (_e, args)  => siiApi.estadoDTE(args));
  ipcMain.handle('sii:pdfDTE',         async (_e, args)  => siiApi.pdfDTE(args));
  ipcMain.handle('sii:listarEmitidos', async (_e, args)  => siiApi.listarEmitidos(args));
  ipcMain.handle('sii:emitirBHE',      async (_e, args)  => siiApi.emitirBHE(args));
  ipcMain.handle('sii:listarBHE',      async (_e, args)  => siiApi.listarBHE(args));

  // === Cotización de inversiones (Yahoo / CoinGecko / mindicador, sin keys) ===
  ipcMain.handle('precios:cotizar',    async (_e, items) => preciosApi.cotizar(items));

  // === Fintoc: bancos conectados (secret key + link_token por banco) ===
  ipcMain.handle('fintoc:test',      async (_e, creds) => fintocApi.test(creds));
  ipcMain.handle('fintoc:link',      async (_e, args)  => fintocApi.link(args));
  ipcMain.handle('fintoc:accounts',  async (_e, args)  => fintocApi.accounts(args));
  ipcMain.handle('fintoc:movements', async (_e, args)  => fintocApi.movements(args));

  // === Mercado Pago: plata que entra a la cuenta MP (access token del usuario) ===
  ipcMain.handle('mp:test', async (_e, creds) => mercadopagoApi.test(creds));
  ipcMain.handle('mp:sync', async (_e, args)  => {
    let diagDir = null;
    try { diagDir = require('electron').app.getPath('userData'); } catch (e) { diagDir = null; }
    return mercadopagoApi.sync(Object.assign({}, args || {}, { diagDir }));
  });
  // Informe de Liberaciones: dinero disponible tras cada movimiento (para el saldo real).
  ipcMain.handle('mp:saldoReal', async (_e, args) => mercadopagoApi.saldoReal(args));
  // Informe de retiros (activities_withdraw): a qué cuenta bancaria fue cada retiro.
  ipcMain.handle('mp:retiros', async (_e, args) => {
    let diagDir = null;
    try { diagDir = require('electron').app.getPath('userData'); } catch (e) { diagDir = null; }
    return mercadopagoApi.retiros(Object.assign({}, args || {}, { diagDir }));
  });

  // === Attachments ===
  ipcMain.handle('app:attachFile',     async ()            => attachments.attachFile(win()));
  ipcMain.handle('app:openAttachment', async (_e, p)       => attachments.openAttachment(p));
  ipcMain.handle('app:abrirReporteHTML', async (_e, args)  => attachments.abrirHTMLEnNavegador(args && args.html, args && args.nombre));

  // === Auto-update (dev: script local · prod: electron-updater) ===
  ipcMain.handle('app:getVersion',        async ()  => updater.getVersion());
  ipcMain.handle('app:pickProjectFolder', async ()  => updater.pickProjectFolder(win()));
  ipcMain.handle('app:updateApp',         async ()  => updater.updateApp(win()));
  // Producción: flujo remoto via GitHub Releases + electron-updater
  ipcMain.handle('app:checkRemoteUpdate',    async () => updater.checkRemoteUpdate(win()));
  ipcMain.handle('app:downloadRemoteUpdate', async () => updater.downloadRemoteUpdate());
  ipcMain.handle('app:quitAndInstallRemote', async () => updater.quitAndInstallRemote());
  // Instalación manual (bypass Squirrel.Mac, funciona sin firma de Apple)
  ipcMain.handle('app:descargarInstalarManual', async (_e, ver) => updater.descargarEInstalarManual(win(), ver));

  // === Gastos automáticos (CSV semanales de una carpeta) ===
  ipcMain.handle('gastosAuto:estado',        async ()           => autoImportGastos.estado());
  ipcMain.handle('gastosAuto:listar',        async ()           => autoImportGastos.listar());
  ipcMain.handle('gastosAuto:fijarNegocio',  async (_e, id)     => autoImportGastos.fijarNegocio(id));
  ipcMain.handle('gastosAuto:elegirCarpeta', async (_e, args)   => autoImportGastos.elegirCarpeta(win(), args && args.negocio));

  // === Filesystem helpers ===
  ipcMain.handle('app:openEnvFolder',   async () => env.openEnvFolder());
  ipcMain.handle('app:getUserDataPath', async () => env.getUserDataPath());
}

module.exports = { register };
