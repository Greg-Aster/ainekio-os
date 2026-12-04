export interface ServerEvent {
  event: string;
  data: string;
}

/** Read complete SSE frames across arbitrary transport and UTF-8 boundaries. */
export async function* readServerEvents(response: Response, signal?: AbortSignal): AsyncGenerator<ServerEvent> {
  if (!response.body) throw new Error('No response stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let line = '';
  let event = '';
  let data: string[] = [];
  let skipLF = false;
  let finished = false;
  let failed = false;
  let cancellation = Promise.resolve();
  let cancelError: unknown;
  const abort = () => {
    cancellation = reader.cancel(signal?.reason).catch(error => { cancelError = error; });
  };
  const consume = function* (text: string): Generator<ServerEvent> {
    for (const char of text) {
      if (skipLF && char === '\n') { skipLF = false; continue; }
      skipLF = false;
      if (char !== '\r' && char !== '\n') { line += char; continue; }
      skipLF = char === '\r';
      if (line === '') {
        if (data.length) {
          signal?.throwIfAborted();
          yield { event: event || 'message', data: data.join('\n') };
        }
        event = '';
        data = [];
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      line = '';
    }
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    if (signal?.aborted) abort();
    signal?.throwIfAborted();
    while (true) {
      const result = await reader.read();
      signal?.throwIfAborted();
      if (result.done) {
        finished = true;
        const trailing = decoder.decode();
        if (trailing) {
          for (const frame of consume(trailing)) yield frame;
        }
        break;
      }
      for (const frame of consume(decoder.decode(result.value, { stream: true }))) yield frame;
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    try {
      if (!finished && !signal?.aborted) {
        await reader.cancel().catch(error => {
          if (!failed) throw error;
        });
      }
      await cancellation;
      if (cancelError && !failed) throw cancelError;
    } finally { reader.releaseLock(); }
  }
}
