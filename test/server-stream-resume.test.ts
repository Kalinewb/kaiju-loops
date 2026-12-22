// A screen that reconnects can say where it stopped in the address of the stream.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { frames, setup } from './helpers/server.ts';

/** A signed-in server with three messages already sent. */
async function threeSent(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ids = [
    s.hub.publish({ topic: 'tasks' }),
    s.hub.publish({ topic: 'events' }),
    s.hub.publish({ topic: 'machines' }),
  ];
  const listen = async (path: string, headers: Record<string, string> = {}) => {
    const reader = frames(await s.open(path, headers));
    t.after(() => reader.close());
    assert.equal((await reader.next()).comment, 'open');
    return async () => (await reader.message()).message;
  };
  return { s, ids, listen };
}

test('a reader that gives lastEventId in the address gets what it missed, in order, then what comes next', async (t) => {
  const { s, ids, listen } = await threeSent(t);
  const next = await listen(`/api/stream?lastEventId=${ids[0]}`);
  assert.deepEqual(await next(), { topic: 'events' });
  assert.deepEqual(await next(), { topic: 'machines' });
  s.hub.publish({ topic: 'plan' });
  assert.deepEqual(await next(), { topic: 'plan' });
});

test('when the header and the address both say where to resume, the header wins', async (t) => {
  const { ids, listen } = await threeSent(t);
  const next = await listen(`/api/stream?lastEventId=${ids[0]}`, { 'last-event-id': String(ids[1]) });
  assert.deepEqual(await next(), { topic: 'machines' });
});

for (const value of ['abc', '']) {
  test(`a lastEventId of "${value}" is not a number, so only what comes next is sent`, async (t) => {
    const { s, listen } = await threeSent(t);
    const next = await listen(`/api/stream?lastEventId=${value}`);
    s.hub.publish({ topic: 'prefs' });
    assert.deepEqual(await next(), { topic: 'prefs' });
  });
}
