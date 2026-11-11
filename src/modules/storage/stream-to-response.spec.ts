import { PassThrough, Readable } from 'stream';
import { streamToResponse } from './stream-to-response';

/** F-48: a mid-transfer source error must not become an unhandled 'error' event (process restart). */
describe('streamToResponse', () => {
  function fakeRes() {
    const res: any = new PassThrough();
    res.chunks = [] as Buffer[];
    res.on('data', (c: Buffer) => res.chunks.push(c));
    return res as PassThrough & { chunks: Buffer[]; destroyed: boolean };
  }

  it('copies the object to the response', async () => {
    const res = fakeRes();
    const finished = new Promise((r) => res.on('end', r));
    streamToResponse(
      Readable.from([Buffer.from('abc'), Buffer.from('def')]),
      res as any,
    );
    await finished;
    expect(Buffer.concat(res.chunks).toString()).toBe('abcdef');
  });

  it('destroys the response and does not throw when the source fails mid-stream', async () => {
    const res = fakeRes();
    const unhandled: unknown[] = [];
    const onUncaught = (e: unknown) => unhandled.push(e);
    process.on('uncaughtException', onUncaught);

    const source = new Readable({ read() {} });
    streamToResponse(source, res as any);
    source.push(Buffer.from('partial'));
    source.destroy(new Error('socket hang up'));

    await new Promise((r) => setTimeout(r, 25));
    process.off('uncaughtException', onUncaught);

    expect(res.destroyed).toBe(true);
    expect(unhandled).toEqual([]);
  });

  it('aborts the upstream read when the client disconnects early', async () => {
    const res = fakeRes();
    const source = new Readable({ read() {} });
    streamToResponse(source, res as any);

    res.destroy();
    await new Promise((r) => setTimeout(r, 25));

    expect(source.destroyed).toBe(true);
  });
});
