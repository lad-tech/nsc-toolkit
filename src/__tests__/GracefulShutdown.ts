import { ErrorCode, JSONCodec, NatsError } from 'nats';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { BaseMethod, Client, Service } from '..';
import { StreamManager } from '../StreamManager';
import { StreamSingleMsgFetcher } from '../StreamSingleMsgFetcher';
import { StreamBatchMsgFetcher } from '../StreamBatchMsgFetcher';

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => {
    release = resolve;
  });
  return { wait, release };
}

describe('Graceful shutdown', () => {
  beforeEach(() => {
    jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });
  afterEach(() => jest.restoreAllMocks());

  test('drains ingress, waits for RPC replies and beforeDrain, then closes the broker and additional services once', async () => {
    const active = barrier();
    const rpc = barrier();
    const worker = barrier();
    const respond = jest.fn();
    const additional = jest.fn();
    const subscription = Object.assign(new PassThrough({ objectMode: true }), {
      drain: jest.fn(async () => {
        subscription.end();
      }),
    });
    const broker = { subscribe: () => subscription, drain: jest.fn(), status: () => [] };
    class Task extends BaseMethod {
      static settings = { action: 'task' };
      async handler() {
        active.release();
        await rpc.wait;
        return 'done';
      }
    }
    const service = new Service({
      name: 'Test',
      brokerConnection: broker as any,
      methods: [Task as any],
      gracefulShutdown: { beforeDrain: [{ close: () => worker.wait }], additional: [{ close: additional }] },
    });
    jest.spyOn(service as any, 'registerGracefulShutdown').mockImplementation(() => undefined);
    jest.spyOn(service as any, 'upProbeRoutes').mockImplementation(() => undefined);
    await service.start();
    subscription.write({ data: JSONCodec().encode({ payload: {} }), respond });
    await active.wait;
    const stopped = Promise.all([service.stop(), service.stop()]);
    await setImmediate();
    expect(subscription.drain).toHaveBeenCalledTimes(1);
    expect(broker.drain).not.toHaveBeenCalled();
    rpc.release();
    await setImmediate();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(broker.drain).not.toHaveBeenCalled();
    worker.release();
    await stopped;
    expect(broker.drain).toHaveBeenCalledTimes(1);
    expect(additional).toHaveBeenCalledTimes(1);
    expect(additional.mock.invocationCallOrder[0]).toBeGreaterThan(broker.drain.mock.invocationCallOrder[0]);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  test('continues past a timeout and a rejected hook, preserving HTTP server receivers', async () => {
    const order: string[] = [];
    const server = (name: string) => ({
      name,
      close(callback: () => void) {
        order.push(this.name);
        callback();
      },
    });
    const service = new Service({
      name: 'Test',
      methods: [],
      brokerConnection: { drain: async () => order.push('broker') } as any,
      gracefulShutdown: {
        timeout: 20,
        beforeDrain: [{ close: () => barrier().wait }],
        additional: [
          {
            close: async () => {
              throw new Error('failed');
            },
          },
          { close: async () => order.push('last') },
        ],
      },
    });
    Object.assign(service, { httpServer: server('http'), httpProbServer: server('probe') });
    const log = jest.spyOn(service['logger'], 'error').mockImplementation(() => undefined);
    await service.stop();
    expect(log).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['http', 'broker', 'last', 'probe']);
  });

  test('propagates read failures outside drain and handler failures during drain', async () => {
    const broker = { isDraining: jest.fn(() => false) };
    const client = new Client({ broker: broker as any, serviceName: 'Test' });
    const error = new NatsError('draining', ErrorCode.ConnectionDraining);
    const next = jest.fn().mockRejectedValue(error);
    const fetcher = new StreamSingleMsgFetcher({ next } as any);
    const listener = new EventEmitter();
    await expect(client['startWatch'](fetcher, listener, 'task')).rejects.toBe(error);
    broker.isDraining.mockReturnValue(true);
    next.mockResolvedValueOnce({ data: JSONCodec().encode({}) });
    listener.on('task', () => {
      throw error;
    });
    await expect(client['startWatch'](fetcher, listener, 'task')).rejects.toBe(error);
    const failure = new Error('unexpected');
    next.mockRejectedValueOnce(failure);
    await expect(client['startWatch'](fetcher, listener, 'task')).rejects.toBe(failure);
  });

  test.each([true, false])('ends pull loop when NATS drains (batch=%s)', async batch => {
    const read = jest.fn().mockRejectedValue(new NatsError('draining', ErrorCode.ConnectionDraining));
    const consumer = { next: read, fetch: read } as any;
    const fetcher = batch ? new StreamBatchMsgFetcher(consumer, {}) : new StreamSingleMsgFetcher(consumer);
    jest.spyOn(StreamManager.prototype, 'createConsumer').mockResolvedValue(fetcher as any);
    const broker = { isDraining: jest.fn(() => true) };
    const client = new Client({
      broker: broker as any,
      serviceName: 'Test',
      events: { list: { task: { options: { stream: true } } } } as any,
    });
    const listener = client.getListener('Worker', batch ? { batch: true } : ({} as any));
    await listener.on('task', jest.fn());
    await setImmediate();
    expect(read).toHaveBeenCalledTimes(1);
    expect(broker.isDraining).toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
  });
});
