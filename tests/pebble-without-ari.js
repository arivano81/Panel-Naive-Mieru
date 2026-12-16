'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const work = process.argv[2];
const cert = fs.readFileSync(path.join(work, 'ca.crt'));
const key = fs.readFileSync(path.join(work, 'ca.key'));

// Pebble's randomized ARI window spans days. Use expiry-based renewal for
// the short-lived certificates in this fixture to avoid an extra issuance.
https.createServer({ cert, key }, (req, res) => {
  const upstream = https.request({
    hostname: '127.0.0.1', servername: 'localhost', port: 14002, ca: cert,
    method: req.method, path: req.url, headers: req.headers,
  }, response => {
    if (req.url === '/dir' && response.statusCode === 200) {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => {
        const directory = JSON.parse(raw);
        delete directory.renewalInfo;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(directory));
      });
    } else {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    }
  });
  upstream.on('error', () => { res.writeHead(503).end(); });
  req.pipe(upstream);
}).listen(14000, '127.0.0.1');
