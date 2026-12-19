'use strict';

const { additionalUpdateKinds } = require('./updateInventory');

const ALLOWED_MUTATIONS = new Set([
  '/api/login',
  '/api/maintenance',
  '/api/updates/panel',
  '/api/updates/xray',
  '/api/updates/caddy',
  ...additionalUpdateKinds.map(kind => `/api/updates/${kind}`),
  '/api/logout',
  '/api/backup/export/encrypted',
  '/api/backup/inspect',
  '/api/federation/fetch',
]);

function maintenanceProtection(enabled) {
  return (req, res, next) => {
    const method = String(req.method || '').toUpperCase();
    const requestPath = String(req.originalUrl || `${req.baseUrl || ''}${req.path || ''}`).split('?')[0];
    if (!enabled() || ['GET', 'HEAD', 'OPTIONS'].includes(method) ||
        ALLOWED_MUTATIONS.has(requestPath)) return next();
    return res.status(423).json({ error: 'Maintenance mode is enabled; configuration changes are locked' });
  };
}

module.exports = { ALLOWED_MUTATIONS, maintenanceProtection };
