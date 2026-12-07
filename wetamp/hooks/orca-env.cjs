'use strict';

function isOrca(env = process.env) {
  return Boolean(env.ORCA_AGENT_SESSION_ID) || env.ORCA_STRUCTURED_SESSION === '1';
}

module.exports = { isOrca };
