import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSocket = vi.hoisted(() => ({
  auth: undefined as unknown,
  connected: false,
  active: false,
  io: { uri: 'http://localhost:0' },
  on: vi.fn(),
  off: vi.fn(),
  emit: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
}));

const ioMock = vi.hoisted(() =>
  vi.fn((opts: { auth?: unknown }) => {
    mockSocket.auth = opts?.auth;
    return mockSocket;
  }),
);

vi.mock('socket.io-client', () => ({ io: ioMock }));

import { clearPin, setPin } from './pin';
import { refreshSocketPin, setSocketApiKey, setSocketBackendUrl, socket } from './socket';

function readAuthPayload(): Record<string, unknown> {
  const authFn = (socket as unknown as { auth: (cb: (data: Record<string, unknown>) => void) => void }).auth;
  expect(typeof authFn).toBe('function');
  let captured: Record<string, unknown> = {};
  authFn((data) => {
    captured = data;
  });
  return captured;
}

describe('socket handshake PIN auth and backend URL', () => {
  beforeEach(() => {
    clearPin();
    mockSocket.connected = false;
    mockSocket.active = false;
    mockSocket.connect.mockClear();
    mockSocket.disconnect.mockClear();
  });

  it('includes screenlock PIN in socket handshake auth when configured', () => {
    setPin('9876');
    expect(readAuthPayload()).toEqual({ key: undefined, pin: '9876' });
  });

  it('preserves screenlock PIN when setSocketApiKey updates the API key', () => {
    setPin('4321');
    setSocketApiKey('test-api-key');
    expect(readAuthPayload()).toEqual({ key: 'test-api-key', pin: '4321' });
  });

  it('re-applies buildSocketAuth on refreshSocketPin', () => {
    (socket as unknown as { auth: unknown }).auth = { key: 'stale' };
    setPin('1111');
    refreshSocketPin();
    expect(readAuthPayload()).toEqual({ key: 'test-api-key', pin: '1111' });
  });

  it('updates socket.io.uri and reconnects when setSocketBackendUrl changes', () => {
    mockSocket.connected = true;
    setSocketBackendUrl('http://127.0.0.1:41234');
    expect(mockSocket.io.uri).toBe('http://127.0.0.1:41234');
    expect(mockSocket.disconnect).toHaveBeenCalledTimes(1);
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);
  });
});
