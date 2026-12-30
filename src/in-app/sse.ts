/** One server-sent event: its name (`message` if the server gave none) and its data. */
export type StreamEvent = { name: string; data: string };

/**
 * Reads server-sent events from `body` until it ends, handing each to `onEvent`.
 * `onActivity` is told of every chunk, comments (`: ping`) included, so a stream that
 * goes quiet can be told apart from one that is only idle. `EventSource` can't send our
 * headers, so the stream is read from `fetch`.
 */
export async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: StreamEvent) => void,
  onActivity: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let name = '';
  let data: string[] = [];

  const takeLine = (line: string) => {
    // A blank line ends the event.
    if (line === '') {
      if (data.length > 0) {
        onEvent({ name: name || 'message', data: data.join('\n') });
      }
      name = '';
      data = [];
      return;
    }
    // A comment, such as the server's ping.
    if (line.startsWith(':')) {
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      name = value;
    } else if (field === 'data') {
      data.push(value);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      onActivity();
      buffer += decoder.decode(value, { stream: true });
      // Lines end with \n, \r\n or \r. A \r at the end may be half of a \r\n, so it waits
      // for the next chunk.
      const complete = buffer.endsWith('\r') ? buffer.length - 1 : buffer.length;
      const lines = buffer.slice(0, complete).split(/\r\n|\r|\n/);
      buffer = (lines.pop() ?? '') + buffer.slice(complete);
      lines.forEach(takeLine);
    }
  } finally {
    reader.releaseLock();
  }
}
