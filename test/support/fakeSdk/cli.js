"use strict";

// Stands in for 'now-sdk auth --print ALIAS --format env'
const alias = process.argv[process.argv.indexOf("--print") + 1];
console.info(`export SN_SDK_INSTANCE_URL="https://${alias}.service-now.com"
export SN_SDK_SESSION_BEARER_TOKEN="fakeToken"`);
