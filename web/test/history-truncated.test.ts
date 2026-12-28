// A history reply whose older lines were too long to send (F20): the store keeps the flag, the view says so.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaneHistory } from '../src/contracts';
import { PaneTerminal } from '../src/views/PaneTerminal';
import { connectStore } from './fakes';

const view = vi.hoisted(() => ({ history: undefined as PaneHistory | undefined }));
vi.mock('../src/data', () => ({
  commands: {},
  useHistory: () => view.history,
  useScreen: () => ({ seq: 1, lines: ['live one', 'live two', 'live three'], receivedAt: 0 }),
}));

const TOO_LONG = 'Older lines were too long to load';
const render = (lines: string[], truncated?: boolean) => {
  view.history = { status: 'ready', lines, requestedLines: 2000, ...(truncated ? { truncated } : {}) };
  return renderToStaticMarkup(createElement(PaneTerminal, { paneId: '%1', rows: 3 }));
};

describe('the history view', () => {
  it('says older lines were too long when nothing came back', () => {
    const html = render([], true);
    expect(html).toContain(TOO_LONG);
    expect(html).not.toContain('No earlier history');
    expect(html).toContain('Hide history');
  });

  it('says so instead of "No earlier history" when the reply is all on the live screen', () => {
    const html = render(['live one', 'live two', 'live three'], true);
    expect(html).toContain(TOO_LONG);
    expect(html).not.toContain('No earlier history');
  });

  it('says so above the lines that did come', () => {
    const html = render(['older line', 'live one', 'live two', 'live three'], true);
    expect(html.indexOf(TOO_LONG)).toBeGreaterThan(-1);
    expect(html.indexOf(TOO_LONG)).toBeLessThan(html.indexOf('older line'));
  });

  it('is unchanged for a whole reply', () => {
    expect(render(['live one', 'live two', 'live three'])).toContain('No earlier history');
    expect(render(['older line', 'live one', 'live two', 'live three'])).not.toContain(TOO_LONG);
    expect(render([])).not.toContain('No earlier history');
  });
});

describe('the store', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the flag, also while the next pull loads, and drops it with a whole reply', async () => {
    const { store, sockets } = await connectStore();
    const socket = sockets[0]!;
    const reply = (id: string, lines: string[], truncated?: boolean) => {
      socket.deliver({ t: 'screen', pane: '%1', seq: 1, lines, history: true, ...(truncated ? { truncated } : {}) });
      socket.deliver({ t: 'ack', id, ok: true });
    };
    reply(store.requestHistory('%1', 2000).id, [], true);
    expect(store.getState().history['%1']).toMatchObject({ status: 'ready', lines: [], truncated: true });
    const again = store.requestHistory('%1', 5000);
    expect(store.getState().history['%1']).toMatchObject({ status: 'loading', truncated: true });
    reply(again.id, ['a']);
    expect(store.getState().history['%1']).not.toHaveProperty('truncated');
    store.stop();
  });
});
