#!/usr/bin/env node
// A stand-in agent that satisfies the bridge's one-prompt contract. It answers the
// self-test immediately; anything else waits AGENT_DELAY_MS so a test can observe an
// action that is genuinely in flight.
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const selfTest = /connection self-test/i.test(input);
  const delay = selfTest ? 0 : Number(process.env.AGENT_DELAY_MS || 0);
  setTimeout(() => process.stdout.write(JSON.stringify({ reply: 'ready' })), delay);
});
