'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { redactLogText } = require('../server/logRedaction');

const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (!config.stack?.vless) {
  console.log('Xray skipped (disabled)');
} else {
  const worker = new Worker(path.join(__dirname, '../server/index.js'), {
    workerData: { type: 'apply-configs', operation: 'rebuildXray',
      persisted: true, config, request: {} },
  });
  let replied = false;
  worker.on('message', ({ response }) => {
    replied = true;
    if (response.status !== 200 || !response.body?.ok) {
      console.error(redactLogText(response.body?.error || 'Xray reconciliation failed'));
      process.exitCode = 1;
    } else console.log(response.body.changed ? 'Xray users reconciled' : 'Xray configuration unchanged');
  });
  worker.on('error', error => console.error(redactLogText(error.message)));
  worker.on('exit', code => {
    if (code || !replied) process.exitCode = 1;
  });
}
