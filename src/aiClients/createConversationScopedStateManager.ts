import type { IAIClient } from '@redhat-cloud-services/ai-client-common';
import { Events, createClientStateManager } from '@redhat-cloud-services/ai-client-state';

const ALREADY_IN_PROGRESS = 'A message is already being processed. Wait for it to complete before sending another message.';

/**
 * The shared state manager keeps one messageInProgress flag for every chat and
 * reloads history on each switch. A running turn then disables Send everywhere,
 * and opening that chat again replaces the messages the stream is still updating.
 */
export function createConversationScopedStateManager<C extends IAIClient>(client: C) {
  const manager = createClientStateManager(client);
  const state = manager.getState();
  const inProgressIds = new Set<string>();
  const protectedConversations = new WeakSet<object>();

  // History reloads assign a new messages array. Ignore that write while this
  // chat is running so the stream keeps updating the messages on screen.
  // A removal of the failed placeholder shares the original message objects and
  // is still applied.
  const holdLiveMessages = (conversationId: string) => {
    const conversation = state.conversations[conversationId];
    if (!conversation || protectedConversations.has(conversation)) {
      return;
    }
    protectedConversations.add(conversation);
    let messages = conversation.messages;
    Object.defineProperty(conversation, 'messages', {
      configurable: true,
      enumerable: true,
      get() {
        return messages;
      },
      set(next: typeof messages) {
        const keepsLiveMessage = Array.isArray(next) && next.some((message) => messages.includes(message));
        if (inProgressIds.has(conversationId) && !keepsLiveMessage) {
          return;
        }
        messages = next;
      },
    });
  };

  const markInProgress = (conversationId: string | null) => {
    if (!conversationId) {
      return;
    }
    inProgressIds.add(conversationId);
    holdLiveMessages(conversationId);
  };

  Object.defineProperty(state, 'messageInProgress', {
    configurable: true,
    enumerable: true,
    get() {
      const activeId = state.activeConversationId;
      return !!activeId && inProgressIds.has(activeId);
    },
    set(value: boolean) {
      if (value) {
        markInProgress(state.activeConversationId);
      }
    },
  });

  const originalSendMessage = manager.sendMessage.bind(manager);
  const originalSetActiveConversationId = manager.setActiveConversationId.bind(manager);
  const originalCreateNewConversation = manager.createNewConversation.bind(manager);

  manager.sendMessage = async (query, options) => {
    if (!query.trim()) {
      return originalSendMessage(query, options);
    }

    const activeId = state.activeConversationId;
    if (activeId && inProgressIds.has(activeId)) {
      throw new Error(ALREADY_IN_PROGRESS);
    }

    // The request may move from the temporary conversation to a real id.
    let trackedId: string | null = activeId;
    const unsubscribe = manager.subscribe(Events.ACTIVE_CONVERSATION, () => {
      if (!trackedId) {
        trackedId = state.activeConversationId;
        markInProgress(trackedId);
        return;
      }
      if (!state.conversations[trackedId]) {
        const promotedId = state.activeConversationId;
        if (promotedId && promotedId !== trackedId) {
          inProgressIds.delete(trackedId);
          trackedId = promotedId;
          markInProgress(promotedId);
        }
      }
    });

    try {
      return await originalSendMessage(query, options);
    } finally {
      unsubscribe();
      if (trackedId) {
        inProgressIds.delete(trackedId);
      }
      // The library notifies before this cleanup, while the chat is still marked
      // running. Publish again so Send follows the chat that is actually active.
      manager.notifyAll();
    }
  };

  manager.setActiveConversationId = async (conversationId) => {
    if (inProgressIds.has(conversationId) && state.conversations[conversationId]) {
      state.activeConversationId = conversationId;
      state.isInitializing = false;
      manager.notifyAll();
      return;
    }

    await originalSetActiveConversationId(conversationId);
    manager.notifyAll();
  };

  manager.createNewConversation = (force) => {
    return originalCreateNewConversation(force).finally(() => {
      manager.notifyAll();
    });
  };

  return manager;
}
