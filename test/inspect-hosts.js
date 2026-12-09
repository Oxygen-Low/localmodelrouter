'use strict';
const fs = require('fs');
const dir = process.argv[2] || '/tmp/lmr-test-data3';
try {
  const hosts = JSON.parse(fs.readFileSync(`${dir}/hosts.json`, 'utf8'));
  for (const [k, v] of Object.entries(hosts)) {
    console.log(k, '| token:', v.token ? v.token.slice(0, 12) + '…' : '<none>', '| models:', (v.models || []).map((m) => m.model).join(', ') || '(none)');
  }
} catch (e) {
  console.log('parse err', e.message);
}
