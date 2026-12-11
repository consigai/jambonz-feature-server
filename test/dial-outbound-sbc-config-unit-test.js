// CONSIG: DIAL-OUTBOUND-SBC. How lib/config.js parses JAMBONES_DIAL_USE_OUTBOUND_SBC.
const test = require('tape');

const configPath = require.resolve('../lib/config');

const parse = (value) => {
  const saved = process.env.JAMBONES_DIAL_USE_OUTBOUND_SBC;
  const cached = require.cache[configPath];
  if (value === undefined) delete process.env.JAMBONES_DIAL_USE_OUTBOUND_SBC;
  else process.env.JAMBONES_DIAL_USE_OUTBOUND_SBC = value;
  delete require.cache[configPath];
  try {
    return require(configPath).JAMBONES_DIAL_USE_OUTBOUND_SBC;
  } finally {
    if (saved === undefined) delete process.env.JAMBONES_DIAL_USE_OUTBOUND_SBC;
    else process.env.JAMBONES_DIAL_USE_OUTBOUND_SBC = saved;
    if (cached) require.cache[configPath] = cached;
    else delete require.cache[configPath];
  }
};

test('dial-outbound-sbc: only "1" and "true" turn the flag on', (t) => {
  for (const v of ['1', 'true', 'TRUE', 'True', ' true ']) t.equal(parse(v), true, `${JSON.stringify(v)} is on`);
  for (const v of [undefined, '', '0', 'false', 'FALSE', 'no', 'off', 'yes']) {
    t.equal(parse(v), false, `${JSON.stringify(v)} is off`);
  }
  t.end();
});
