'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const http2 = require('node:http2');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const [binary,tmp,panel] = process.argv.slice(2);
const domain = 'vpn.caddy.test';
const scripts = path.join(panel,'scripts');
const handover = path.join(scripts,'caddy_handover.sh');
const generator = path.join(panel,'server','caddyHandover.js');
const express = require(path.join(panel,'node_modules','express'));
const rateLimit = require(path.join(panel,'node_modules','express-rate-limit'));
const { configurePanelProxy, CADDY_PROXY_HEADER, caddyProxyToken } = require(path.join(panel,'server','panelProxy'));
const host = '127.0.0.1';
const port = 18643;
const altPort = 18644;
const cert = fs.readFileSync(path.join(tmp,'test.crt'));
const secret = 'fixture session seed';
const token = caddyProxyToken(secret);
const connections = new Set();
const children = [];
const app = express();
configurePanelProxy(app, secret);
app.use((req,res,next)=>{
  res.setHeader('X-Canary-IP',req.ip);
  next();
});
app.get('/sub/check',rateLimit({limit:2,windowMs:60000}),(_req,res)=>res.send('sub profile'));
const backend = http.createServer(app);
const sockets = new Set();
const echo = net.createServer(socket=>{
  sockets.add(socket);
  socket.on('close',()=>sockets.delete(socket));
  socket.pipe(socket);
});

function handoverCall(method) {
  execFileSync('/bin/bash',['-c',
    'source "$1"; CADDY_HANDOVER_TABLE=vf_canary; CADDY_HANDOVER_PORT="$2"; CADDY_HANDOVER_STATE="$3"; "$4" "$5"',
    'handover-test',handover,String(altPort),tmp,method,String(port)],{stdio:['ignore','ignore','pipe']});
}

function nft(commands) {
  const file = path.join(tmp,'test-rules.nft');
  fs.writeFileSync(file, commands+'\n');
  execFileSync('/usr/sbin/nft',['-f',file],{stdio:['ignore','ignore','pipe']});
}

function config(listenPort, phase, authenticated) {
  return [
    '{','  admin off','  persist_config off','  auto_https off','  order forward_proxy first',
    '  servers {','    protocols h1 h2','  }','}',
    'https://:'+listenPort+', https://'+domain+':'+listenPort+' {',
    '  tls '+tmp+'/test.crt '+tmp+'/test.key',
    '  forward_proxy {','    basic_auth canary canary-password','    hide_ip','    hide_via','    probe_resistance',
    '    acl {','      allow 127.0.0.1/32','    }','  }',
    '  header X-Canary-Caddy '+phase,
    '  @probe {','    host '+domain,'    path /probe','  }','  respond @probe 200',
    '  reverse_proxy /sub/check '+host+':'+backend.address().port+(authenticated?' {':''),
    ...(authenticated?['    header_up '+CADDY_PROXY_HEADER+' '+token,
      '    header_up X-Forwarded-For {http.request.remote.host}','  }']:[]),'}',''
  ].join('\n');
}

function serve(name,listenPort,authenticated,prepared) {
  const file=prepared || path.join(tmp,name+'.Caddyfile');
  if (!prepared) fs.writeFileSync(file,config(listenPort,name,authenticated));
  const child=spawn(binary,['run','--config',file,...(prepared?[]:['--adapter','caddyfile'])],{
    stdio:['ignore','ignore','pipe'],env:{...process.env,XDG_DATA_HOME:tmp,XDG_CONFIG_HOME:tmp}
  });
  const result={child,file,log:'',closed:once(child,'close')};
  result.closed.catch(()=>{});
  children.push(result);
  child.stderr.on('data',data=>{result.log+=data;});
  return result;
}

function client(target=host,targetPort=port,source) {
  const conn=http2.connect('https://'+domain+':'+port,{
    createConnection:()=>tls.connect({host:target,port:targetPort,localAddress:source,
      servername:domain,ca:cert,ALPNProtocols:['h2']})
  });
  connections.add(conn);
  conn.on('error',()=>{});
  conn.on('close',()=>connections.delete(conn));
  return conn;
}

async function request(reqPath,{target,targetPort,source,headers}={}) {
  const conn=client(target,targetPort,source);
  try {
    const stream=conn.request({':path':reqPath,...headers});
    const [received]=await once(stream,'response',{signal:AbortSignal.timeout(2000)});
    stream.resume();
    await once(stream,'end',{signal:AbortSignal.timeout(2000)});
    return received;
  } finally { conn.destroy(); }
}

async function waitFor(phase, options) {
  let detail;
  for(let i=0;i<35;i++) {
    try {
      const headers = await request('/probe',options);
      if(headers['x-canary-caddy']===phase) return;
      detail = [headers[':status'], headers['x-canary-caddy']].join(' ');
    } catch (error) { detail = error.message; }
    await delay(100);
  }
  throw Error('Caddy never served expected config '+phase+' ('+detail+')');
}

async function tunnel(source) {
  const conn=client(host,port,source);
  const stream=conn.request({':method':'CONNECT',':authority':host+':'+echo.address().port,
    'proxy-authorization':'Basic '+Buffer.from('canary:canary-password').toString('base64')},{endStream:false});
  stream.on('error',()=>{});
  const result={conn,stream,goaway:false,closed:false};
  conn.on('goaway',()=>{result.goaway=true;});
  stream.on('close',()=>{result.closed=true;});
  const [headers]=await once(stream,'response',{signal:AbortSignal.timeout(2500)});
  assert.equal(headers[':status'],200);
  return result;
}

async function exchange(t,value) {
  assert.equal(t.goaway,false);
  assert.equal(t.closed,false);
  const incoming=once(t.stream,'data',{signal:AbortSignal.timeout(2500)});
  t.stream.write(value);
  assert.equal(String((await incoming)[0]),value);
}

function activeOn(listenPort) {
  const hex=listenPort.toString(16).toUpperCase().padStart(4,'0');
  return ['/proc/net/tcp','/proc/net/tcp6'].flatMap(file=>fs.readFileSync(file,'utf8').trim().split('\n').slice(1))
    .filter(row=>{
      const [,local,,state]=row.trim().split(/\s+/);
      return local.endsWith(':'+hex) && state==='01';
    }).length;
}

async function drain(target) {
  for(let i=0;i<30;i++) {
    if(activeOn(target)===0) return;
    await delay(100);
  }
  throw Error('old listener still has established connections');
}

async function main() {
  nft('add table inet vf_test_input\nadd chain inet vf_test_input input { type filter hook input priority filter; policy drop; }');
  assert.throws(() => handoverCall('handover_firewall'));
  nft('delete table inet vf_test_input');
  handoverCall('handover_firewall');
  handoverCall('handover_setup_rules');
  await Promise.all([once(echo.listen(0,host),'listening'),once(backend.listen(0,host),'listening')]);
  const old=serve('old',port,true);
  await waitFor('old');
  const first=await tunnel('127.0.0.5');
  await exchange(first,'old-before-cutover');
  const json=path.join(tmp,'primary.json');
  fs.writeFileSync(json,execFileSync(binary,['adapt','--config',old.file,'--adapter','caddyfile'],{stdio:['ignore','pipe','pipe']}));
  execFileSync(process.execPath,[generator,'prepare',json,String(port),String(altPort),
    path.join(tmp,'unused-storage'),tmp,path.join(tmp,'access.log')],{stdio:['ignore','pipe','pipe']});
  const prepared=path.join(tmp,'standby.json');
  const standbyConfig=JSON.parse(fs.readFileSync(prepared,'utf8'));
  // An observation header identifies the test instance. The listener, TLS
  // certificate and all forwarding directives come from the production builder.
  fs.writeFileSync(prepared,JSON.stringify(standbyConfig).replaceAll('"old"','"standby"'));
  const standby=serve('standby',altPort,true,prepared);
  await waitFor('standby',{targetPort:altPort});
  handoverCall('handover_shift');
  await waitFor('standby');
  const second=await tunnel('127.0.0.6');
  await exchange(first,'old-after-cutover');
  await exchange(second,'standby-after-cutover');
  assert.equal(activeOn(port),1);
  assert.equal(activeOn(altPort),1);
  for(let i=0;i<3;i++) {
    const reply=await request('/sub/check',{source:'127.0.0.2',
      headers:{'X-Forwarded-For':'192.0.2.'+(30+i),[CADDY_PROXY_HEADER]:'fixture invalid'}});
    assert.equal(reply['x-canary-caddy'],'standby');
    assert.equal(reply['x-canary-ip'],'127.0.0.2');
    assert.equal(reply[':status'],i<2?200:429);
  }
  const independent=await request('/sub/check',{source:'127.0.0.3'});
  assert.equal(independent['x-canary-ip'],'127.0.0.3');
  assert.equal(independent[':status'],200);
  console.log('Redirected only new sessions: original tunnel stayed open, client A=429 and B=200');
  handoverCall('handover_return');
  await waitFor('old');
  await exchange(first,'original-tunnel-during-rollback');
  await exchange(second,'standby-tunnel-during-rollback');
  handoverCall('handover_shift');
  await waitFor('standby');
  console.log('Rollback returned new connections to the old listener and preserved both open tunnels');
  first.conn.destroy();
  await drain(port);
  assert.ok(old.child.kill('SIGTERM'));
  await old.closed;
  serve('final',port,true);
  await waitFor('final',{target:'127.0.0.10'});
  await exchange(second,'standby-during-primary-reload');
  handoverCall('handover_return');
  await waitFor('final');
  await exchange(second,'standby-after-redirect-removal');
  const third=await tunnel('127.0.0.7');
  await exchange(third,'primary-after-cutback');
  second.conn.destroy();
  await drain(altPort);
  standby.child.kill('SIGTERM');
  await standby.closed;
  await exchange(third,'primary-after-standby-retired');
  assert.equal((await request('/sub/check',{source:'127.0.0.2'}))[':status'],429);
  assert.equal((await request('/sub/check',{source:'127.0.0.3'}))[':status'],200);
  assert.ok(!first.goaway && !second.goaway && !third.goaway);
  nft('delete table inet vf_canary');
  console.log('Both generations drained without disconnecting an active tunnel or sending it GOAWAY');
}

(async()=>{
  try { await main(); }
  catch(error) {
    for(const result of children) console.error(result.log);
    throw error;
  } finally {
    for(const conn of connections) conn.destroy();
    for(const socket of sockets) socket.destroy();
    echo.close();
    backend.close();
    for(const {child,closed} of children) {
      if(child.exitCode!==null || child.signalCode!==null) continue;
      child.kill('SIGTERM');
      const force=setTimeout(()=>child.kill('SIGKILL'),3000).unref();
      await closed.catch(()=>{});
      clearTimeout(force);
    }
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
