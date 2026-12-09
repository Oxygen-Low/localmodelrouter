'use strict';
const fs = require('fs');
const hosts = JSON.parse(fs.readFileSync('/tmp/lmr-test-data4/hosts.json', 'utf8'));
const first = Object.keys(hosts)[0];
console.log(hosts[first].token);
