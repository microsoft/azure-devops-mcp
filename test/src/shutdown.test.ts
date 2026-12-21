// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { EventEmitter } from "node:events";

import { installStdioShutdown } from "../../src/shutdown";

async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("stdio shutdown", () => {
  it("exits once after stdin end, close, or transport close", async () => {
    const stdin = new EventEmitter();
    const transport: { onclose?: () => void } = {};
    const close = jest.fn().mockResolvedValue(undefined);
    const exit = jest.fn((code: number) => undefined as never);

    installStdioShutdown({ stdin, transport, close, exit });

    stdin.emit("end");
    stdin.emit("close");
    transport.onclose?.();
    await flushPromises();

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits even when server close rejects", async () => {
    const stdin = new EventEmitter();
    const transport: { onclose?: () => void } = {};
    const close = jest.fn().mockRejectedValue(new Error("close failed"));
    const exit = jest.fn((code: number) => undefined as never);

    installStdioShutdown({ stdin, transport, close, exit });

    stdin.emit("close");
    await flushPromises();

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits when transport close is triggered", async () => {
    const stdin = new EventEmitter();
    const transport: { onclose?: () => void } = {};
    const close = jest.fn();
    const exit = jest.fn((code: number) => undefined as never);

    installStdioShutdown({ stdin, transport, close, exit });

    transport.onclose?.();
    await flushPromises();

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
