import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { AIStateProvider, useActiveConversation, useInProgress, useMessages } from '@redhat-cloud-services/ai-react-state';

import { createConversationScopedStateManager } from '../createConversationScopedStateManager';

jest.unmock('@redhat-cloud-services/ai-react-state');
jest.unmock('@redhat-cloud-services/ai-client-state');

type HistoryMessage = {
  message_id: string;
  input: string;
  answer: string;
  date: Date;
};

type StreamChunk = {
  answer: string;
  messageId?: string;
  additionalAttributes?: Record<string, unknown>;
};

type PendingSend = {
  resolve: (value: { answer: string; conversationId: string; messageId: string; date: Date }) => void;
  reject: (error: Error) => void;
  handleChunk: (chunk: StreamChunk) => void;
};

function historyFor(conversationId: string): HistoryMessage[] {
  if (conversationId === 'chat-a') {
    return [{ message_id: 'a-hist', input: 'previous', answer: 'previous answer', date: new Date() }];
  }
  if (conversationId === 'chat-b') {
    return [{ message_id: 'b-hist', input: 'other previous', answer: 'other answer', date: new Date() }];
  }
  return [];
}

function createHarness() {
  const pending = new Map<string, PendingSend>();
  const history = jest.fn(async (conversationId: string) => historyFor(conversationId));
  const client = {
    init: jest.fn(async () => ({ conversations: [] })),
    createNewConversation: jest.fn(async () => ({
      id: 'chat-new',
      title: 'New chat',
      locked: false,
      createdAt: new Date(),
    })),
    getConversationHistory: history,
    healthCheck: jest.fn(async () => undefined),
    sendMessage: jest.fn((conversationId: string, _message: string, options?: { handleChunk?: (chunk: StreamChunk) => void }) => {
      return new Promise((resolve, reject) => {
        pending.set(conversationId, {
          resolve,
          reject,
          handleChunk: options?.handleChunk ?? (() => undefined),
        });
      });
    }),
  };
  const manager = createConversationScopedStateManager(client as never);
  return { client, history, manager, pending };
}

function responseFor(conversationId: string, answer: string) {
  return { answer, conversationId, messageId: `${conversationId}-done`, date: new Date() };
}

function SendStateProbe() {
  const inProgress = useInProgress();
  const active = useActiveConversation();
  const messages = useMessages();
  const sendDisabled = inProgress || Boolean(active?.locked);
  return (
    <div>
      <div data-testid="send">{sendDisabled ? 'disabled' : 'enabled'}</div>
      <div data-testid="active">{active?.id ?? ''}</div>
      <div data-testid="messages">{messages.map((message) => message.answer).join('|')}</div>
    </div>
  );
}

async function switchTo(manager: ReturnType<typeof createHarness>['manager'], conversationId: string) {
  await act(async () => {
    await manager.setActiveConversationId(conversationId);
  });
}

describe('createConversationScopedStateManager', () => {
  it('keeps Send available in another chat and keeps the running turn on screen when you return', async () => {
    const { client, history, manager, pending } = createHarness();
    await manager.setActiveConversationId('chat-a');
    await manager.setActiveConversationId('chat-b');
    await manager.setActiveConversationId('chat-a');

    render(
      <AIStateProvider stateManager={manager}>
        <SendStateProbe />
      </AIStateProvider>
    );

    let running: Promise<unknown> = Promise.resolve();
    await act(async () => {
      running = manager.sendMessage('Run the agents', { stream: true });
    });

    expect(screen.getByTestId('send').textContent).toBe('disabled');
    await act(async () => {
      pending.get('chat-a')?.handleChunk({ answer: 'partial', messageId: 'live-a' });
    });

    await switchTo(manager, 'chat-b');
    expect(screen.getByTestId('active')).toHaveTextContent('chat-b');
    expect(screen.getByTestId('send').textContent).toBe('enabled');
    expect(screen.getByTestId('messages')).toHaveTextContent('other answer');

    await act(async () => {
      pending.get('chat-a')?.handleChunk({ answer: 'partial and still going', messageId: 'live-a' });
    });
    expect(screen.getByTestId('send').textContent).toBe('enabled');

    let other: Promise<unknown> = Promise.resolve();
    await act(async () => {
      other = manager.sendMessage('Ask in the other chat', { stream: true });
    });
    expect(client.sendMessage).toHaveBeenCalledWith('chat-b', 'Ask in the other chat', expect.anything());
    expect(screen.getByTestId('send').textContent).toBe('disabled');

    const historyCallsBeforeReturn = history.mock.calls.length;
    await switchTo(manager, 'chat-a');
    expect(history).toHaveBeenCalledTimes(historyCallsBeforeReturn);
    expect(screen.getByTestId('active')).toHaveTextContent('chat-a');
    expect(screen.getByTestId('send').textContent).toBe('disabled');
    expect(screen.getByTestId('messages')).toHaveTextContent('partial and still going');

    await act(async () => {
      pending.get('chat-a')?.handleChunk({ answer: 'partial and still going, now visible', messageId: 'live-a' });
    });
    expect(screen.getByTestId('messages')).toHaveTextContent('partial and still going, now visible');

    await act(async () => {
      pending.get('chat-a')?.resolve(responseFor('chat-a', 'finished in the first chat'));
      await running.catch(() => undefined);
    });
    expect(screen.getByTestId('send').textContent).toBe('enabled');
    expect(screen.getByTestId('messages')).toHaveTextContent('finished in the first chat');

    await switchTo(manager, 'chat-b');
    expect(screen.getByTestId('send').textContent).toBe('disabled');
    expect(screen.getByTestId('messages')).toHaveTextContent('Ask in the other chat');

    await act(async () => {
      pending.get('chat-b')?.resolve(responseFor('chat-b', 'finished in the second chat'));
      await other.catch(() => undefined);
    });
    expect(screen.getByTestId('send').textContent).toBe('enabled');
    expect(screen.getByTestId('messages')).toHaveTextContent('finished in the second chat');
  });

  it('does not let a late history response replace a turn that already started', async () => {
    let releaseHistory: (messages: HistoryMessage[]) => void = () => undefined;
    const { history, manager, pending } = createHarness();
    history.mockImplementation(
      () =>
        new Promise<HistoryMessage[]>((resolve) => {
          releaseHistory = resolve;
        })
    );

    const switching = manager.setActiveConversationId('chat-a');
    let running: Promise<unknown> = Promise.resolve();
    await act(async () => {
      running = manager.sendMessage('live question', { stream: true });
    });
    pending.get('chat-a')?.handleChunk({ answer: 'live answer', messageId: 'live' });

    await act(async () => {
      releaseHistory([{ message_id: 'stale', input: 'stale question', answer: 'stale answer', date: new Date() }]);
      await switching;
    });

    const answers = manager.getActiveConversationMessages().map((message) => message.answer);
    expect(answers).toContain('live question');
    expect(answers).toContain('live answer');
    expect(answers).not.toContain('stale answer');

    await act(async () => {
      pending.get('chat-a')?.resolve(responseFor('chat-a', 'live answer'));
      await running.catch(() => undefined);
    });
  });

  it('re-enables Send after a failed turn without unlocking a different chat that is still running', async () => {
    const { manager, pending } = createHarness();
    await manager.setActiveConversationId('chat-a');
    await manager.setActiveConversationId('chat-b');
    await manager.setActiveConversationId('chat-a');

    const failed = manager.sendMessage('this fails');
    await act(async () => {
      pending.get('chat-a')?.reject(new Error('stream failed'));
      await failed.catch(() => undefined);
    });
    expect(manager.getMessageInProgress()).toBe(false);
    expect(manager.getActiveConversationMessages().map((message) => message.answer)).not.toContain('');

    const stillRunning = manager.sendMessage('try again');
    await manager.setActiveConversationId('chat-b');
    const other = manager.sendMessage('other chat');
    expect(manager.getMessageInProgress()).toBe(true);

    await act(async () => {
      pending.get('chat-a')?.reject(new Error('stream failed again'));
      await stillRunning.catch(() => undefined);
    });
    expect(manager.getActiveConversationId()).toBe('chat-b');
    expect(manager.getMessageInProgress()).toBe(true);

    await act(async () => {
      pending.get('chat-b')?.resolve(responseFor('chat-b', 'other done'));
      await other.catch(() => undefined);
    });
    expect(manager.getMessageInProgress()).toBe(false);
  });

  it('lets a new chat send while the chat you left is still running', async () => {
    const { client, manager, pending } = createHarness();
    await manager.setActiveConversationId('chat-a');
    const running = manager.sendMessage('run the agent');
    await act(async () => {
      pending.get('chat-a')?.handleChunk({ answer: 'still thinking', messageId: 'live-a' });
    });

    await act(async () => {
      await manager.createNewConversation();
    });
    expect(manager.getActiveConversationId()).toBe('chat-new');
    expect(manager.getMessageInProgress()).toBe(false);

    const next = manager.sendMessage('question in the new chat');
    expect(manager.getMessageInProgress()).toBe(true);
    expect(client.sendMessage).toHaveBeenCalledWith('chat-new', 'question in the new chat', expect.anything());

    await act(async () => {
      await manager.setActiveConversationId('chat-a');
    });
    expect(manager.getMessageInProgress()).toBe(true);
    expect(manager.getActiveConversationMessages().map((message) => message.answer)).toContain('still thinking');

    await act(async () => {
      pending.get('chat-a')?.resolve(responseFor('chat-a', 'done'));
      pending.get('chat-new')?.resolve(responseFor('chat-new', 'new done'));
      await Promise.all([running.catch(() => undefined), next.catch(() => undefined)]);
    });
  });

  it('loads history again after the turn has finished', async () => {
    const { history, manager, pending } = createHarness();
    await manager.setActiveConversationId('chat-a');
    const running = manager.sendMessage('run');
    await act(async () => {
      pending.get('chat-a')?.resolve(responseFor('chat-a', 'done'));
      await running;
    });

    const callsAfterFinish = history.mock.calls.length;
    await manager.setActiveConversationId('chat-b');
    await manager.setActiveConversationId('chat-a');
    expect(history.mock.calls.length).toBeGreaterThan(callsAfterFinish);
    expect(history).toHaveBeenLastCalledWith('chat-a');
    expect(manager.getMessageInProgress()).toBe(false);
  });

  it('rejects a second send in the chat that is already running', async () => {
    const { client, manager, pending } = createHarness();
    await manager.setActiveConversationId('chat-a');
    const running = manager.sendMessage('first');
    await expect(manager.sendMessage('second')).rejects.toThrow(/already being processed/);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.get('chat-a')?.resolve(responseFor('chat-a', 'done'));
      await running;
    });
  });
});
