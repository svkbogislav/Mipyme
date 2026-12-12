// preload.js — Puente seguro entre main.js (Node) y el HTML (renderer).
// Solo expone los métodos específicos que el HTML necesita; el token de
// Shopify nunca cruza este puente.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // ¿Está configurado Shopify? (creds opcionales para chequear credenciales custom)
  shopifyStatus: (creds) => ipcRenderer.invoke('shopify:status', creds),

  // Test rápido: verifica que las credenciales funcionen (1 query a /shop)
  testShopify: (creds) => ipcRenderer.invoke('shopify:test', creds),

  // Trae todos los datos frescos: pedidos detallados (60d), agregados mensuales (3 años), catálogo.
  // Si pasas creds, las usa en vez de .env. Útil para multi-negocio.
  refreshShopify: (creds) => ipcRenderer.invoke('shopify:refresh', creds),

  // Abre Finder en el folder donde vive .env (para que el usuario lo edite)
  openEnvFolder: () => ipcRenderer.invoke('app:openEnvFolder'),

  // Path donde puede guardar respaldos
  getUserDataPath: () => ipcRenderer.invoke('app:getUserDataPath'),

  // Selector de archivo + copia a carpeta de attachments. Devuelve {name, path, size}
  attachFile: () => ipcRenderer.invoke('app:attachFile'),

  // Abrir un attachment con la app por defecto
  openAttachment: (filePath) => ipcRenderer.invoke('app:openAttachment', filePath),

  // Abre un reporte HTML (P&L) en el navegador del sistema vía archivo temp.
  // Más confiable que window.open()+document.write en Electron.
  abrirReporteHTML: (html, nombre) => ipcRenderer.invoke('app:abrirReporteHTML', { html, nombre }),

  // OAuth flow Shopify: abre navegador, captura callback, devuelve token
  shopifyOAuthStart: (params) => ipcRenderer.invoke('shopify:oauth-start', params),
  shopifyOAuthPort: () => ipcRenderer.invoke('shopify:oauth-port'),

  // App update — 2 flujos según contexto:
  //   - Dev: actualizar.command (script local que re-empaqueta). Reciclado.
  //   - Producción (app packageada): electron-updater contra GitHub Releases.
  // getVersion devuelve { version, sourcePath, isPackaged, platform }.
  // El renderer puede decidir qué flujo usar mirando isPackaged.
  getAppVersion: () => ipcRenderer.invoke('app:getVersion'),
  pickProjectFolder: () => ipcRenderer.invoke('app:pickProjectFolder'),
  updateApp: () => ipcRenderer.invoke('app:updateApp'),
  // Flujo remoto (producción):
  checkRemoteUpdate:    () => ipcRenderer.invoke('app:checkRemoteUpdate'),
  downloadRemoteUpdate: () => ipcRenderer.invoke('app:downloadRemoteUpdate'),
  quitAndInstallRemote: () => ipcRenderer.invoke('app:quitAndInstallRemote'),
  // Instalación manual sin firma (descarga zip + swap + relaunch). Recibe la
  // versión a instalar. Usado en Mac (sin Apple Developer ID).
  descargarInstalarManual: (ver) => ipcRenderer.invoke('app:descargarInstalarManual', ver),
  // Suscribirse a eventos de progreso del update. callback recibe { type, data, ts }
  // type local: start, stdout, stderr, error, exit
  // type remoto: remote:checking, remote:available, remote:not-available,
  //              remote:download-progress, remote:downloaded, remote:error
  onUpdateProgress: (callback) => {
    const sub = (_event, payload) => callback(payload);
    ipcRenderer.on('app:updateProgress', sub);
    return () => ipcRenderer.removeListener('app:updateProgress', sub);
  },

  // Meta Ads — test conexión + fetch ad spend mensual + campañas con daily budget
  metaAdsTest: (creds) => ipcRenderer.invoke('meta:test', creds),
  metaAdsFetchSpend: (creds, meses) => ipcRenderer.invoke('meta:fetchSpend', { creds, meses }),
  metaAdsFetchCampaigns: (creds) => ipcRenderer.invoke('meta:fetchCampaigns', { creds }),

  // Google Ads — test conexión + fetch ad spend mensual + campañas con daily budget
  googleAdsTest: (creds) => ipcRenderer.invoke('google:test', creds),
  googleAdsFetchSpend: (creds) => ipcRenderer.invoke('google:fetchSpend', { creds }),
  googleAdsFetchCampaigns: (creds) => ipcRenderer.invoke('google:fetchCampaigns', { creds }),

  // SII / Facturación electrónica (LibreDTE). creds = { hash, rutEmisor,
  // ambiente: 'certificacion'|'produccion', host? }. El hash NUNCA se
  // hardcodea: lo ingresa el usuario y se guarda por negocio en el renderer.
  siiTest:           (creds) => ipcRenderer.invoke('sii:test', creds),
  siiEmitirDTE:      (args)  => ipcRenderer.invoke('sii:emitirDTE', args),
  siiEstadoDTE:      (args)  => ipcRenderer.invoke('sii:estadoDTE', args),
  siiPdfDTE:         (args)  => ipcRenderer.invoke('sii:pdfDTE', args),
  siiListarEmitidos: (args)  => ipcRenderer.invoke('sii:listarEmitidos', args),
  siiEmitirBHE:      (args)  => ipcRenderer.invoke('sii:emitirBHE', args),
  siiListarBHE:      (args)  => ipcRenderer.invoke('sii:listarBHE', args),

  // Cotización de inversiones (acciones USA/Santiago, ETF, cripto, USD, UF).
  // items=[{tipo,simbolo}] → {usdclp, uf, cotizaciones:{SIM:{precio,moneda}}, errores}
  cotizarInversiones: (items) => ipcRenderer.invoke('precios:cotizar', items),

  // Fintoc (bancos conectados). creds = { sk }. La secret key y los
  // link_token los ingresa el usuario y se guardan por perfil en el renderer.
  fintocTest:      (creds) => ipcRenderer.invoke('fintoc:test', creds),
  // Estado del Link: { ok, refresh_status, last_time_refreshed } — dice si el
  // banco se sigue actualizando o hay que reconectarlo en Fintoc.
  fintocLink:      (args)  => ipcRenderer.invoke('fintoc:link', args),
  fintocAccounts:  (args)  => ipcRenderer.invoke('fintoc:accounts', args),
  fintocMovements: (args)  => ipcRenderer.invoke('fintoc:movements', args),

  // Mercado Pago (informe "Todas las transacciones"). creds = { token }.
  // El access token lo ingresa el usuario y se guarda por perfil en el renderer.
  mpTest: (creds) => ipcRenderer.invoke('mp:test', creds),
  mpSync: (args)  => ipcRenderer.invoke('mp:sync', args),
  // Saldo real (informes de Liberaciones y de Todas las transacciones):
  // { token, since, until, conTransacciones, pendiente } → { ok, rel, set, … }.
  mpSaldoReal: (args) => ipcRenderer.invoke('mp:saldoReal', args),
  // Informe de retiros (activities_withdraw): { token, since, until } →
  // { ok, retiros:[{ fecha, monto, bank_account, ultimos4, … }] }.
  mpRetiros: (args) => ipcRenderer.invoke('mp:retiros', args),

  // Gastos automáticos: CSV de la carpeta elegida (Control de gastos/Para Mipyme).
  // gastosAutoEstado → { carpeta, existe, negocio }; gastosAutoListar →
  // [{ nombre, mtimeMs, texto }] ([] si no hay carpeta); gastosAutoElegirCarpeta
  // abre el diálogo y deja ese perfil como destino; gastosAutoFijarNegocio(id).
  gastosAutoEstado:        ()        => ipcRenderer.invoke('gastosAuto:estado'),
  gastosAutoListar:        ()        => ipcRenderer.invoke('gastosAuto:listar'),
  gastosAutoFijarNegocio:  (id)      => ipcRenderer.invoke('gastosAuto:fijarNegocio', id),
  gastosAutoElegirCarpeta: (negocio) => ipcRenderer.invoke('gastosAuto:elegirCarpeta', { negocio }),

  // Marca de que estamos corriendo en Electron (para el HTML lo detecte)
  isElectron: true,
  platform: process.platform,
});
