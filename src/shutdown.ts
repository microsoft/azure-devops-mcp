// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

interface StdioInput {
  once: (event: "end" | "close", listener: () => void) => unknown;
  removeListener: (event: "end" | "close", listener: () => void) => unknown;
}

interface StdioTransport {
  onclose?: () => void;
}

interface StdioShutdownOptions {
  stdin: StdioInput;
  transport: StdioTransport;
  close: () => Promise<void> | void;
  exit?: (code: number) => never;
}

export function installStdioShutdown({ stdin, transport, close, exit = (code) => process.exit(code) }: StdioShutdownOptions): () => void {
  let shuttingDown = false;

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;

    stdin.removeListener("end", shutdown);
    stdin.removeListener("close", shutdown);

    void Promise.resolve()
      .then(() => close())
      .catch(() => undefined)
      .finally(() => exit(0));
  };

  stdin.once("end", shutdown);
  stdin.once("close", shutdown);
  transport.onclose = shutdown;

  return shutdown;
}
