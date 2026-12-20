import Ajv from 'ajv';
import { JSONCodec } from 'nats';
import { Client } from '../Client';
import { methods } from './fixtures/MathService/math.service.json';

const broker = { request: jest.fn() };
const reply = (result: unknown) => ({ data: JSONCodec().encode({ payload: { result } }) });

class TestClient extends Client {
  constructor(Ref?: object) {
    super({ serviceName: 'Test', broker: broker as any, Ref });
  }

  call(data: Record<string, unknown>, request: Record<string, unknown> = methods.Sum.request) {
    return this.request('Test.sum', data, {
      ...methods.Sum,
      request,
      options: { ...methods.Sum.options, timeout: 5000 },
    });
  }
}

beforeEach(() => {
  broker.request.mockReset().mockResolvedValue(reply(3));
});

afterEach(() => {
  jest.restoreAllMocks();
});

test.each([undefined, { $id: 'shared.json', type: 'number' }])(
  'compiles request and response once across clients with Ref %j',
  async ref => {
    const compile = jest.spyOn(Ajv.prototype, 'compile');
    const data = { a: 1, b: 2 };
    const client = new TestClient(ref);
    await client.call(data);
    await client.call(data);
    await new TestClient(ref).call(data);

    expect(compile.mock.calls.map(([schema]) => schema)).toEqual([methods.Sum.request, methods.Sum.response]);
    expect(broker.request).toHaveBeenCalledTimes(3);
  },
);

test('keeps validators separate for different definitions of the same $id', async () => {
  const request = { type: 'object', properties: { value: { $ref: 'value.json' } } };
  const numbers = new TestClient({ $id: 'value.json', type: 'number' });
  const strings = new TestClient({ $id: 'value.json', type: 'string' });

  await numbers.call({ value: 1 }, request);
  await strings.call({ value: 'one' }, request);
  await expect(strings.call({ value: 1 }, request)).rejects.toThrow('must be string');
  await expect(numbers.call({ value: 'one' }, request)).rejects.toThrow('must be number');
  expect(broker.request).toHaveBeenCalledTimes(2);
});

test('revalidates responses after both successful and failed calls', async () => {
  const client = new TestClient({ $id: 'response-test.json', type: 'number' });
  const data = { a: 1, b: 2 };
  await client.call(data);
  broker.request.mockResolvedValueOnce(reply('invalid'));
  await expect(client.call(data)).rejects.toThrow('must be number');
  await expect(client.call(data)).resolves.toEqual({ result: 3 });
});
