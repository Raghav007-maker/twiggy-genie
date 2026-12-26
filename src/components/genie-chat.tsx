'use client';

import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport, getToolName, isTextUIPart, isToolUIPart, type UIMessage } from 'ai';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  canUseSpeechSynthesis,
  extractSpeechTranscript,
  getSpeechRecognitionCtor,
  pickVoiceLang,
  stripMarkdownForSpeech,
  type BrowserSpeechRecognition,
  type SpeechRecognitionLang,
} from '@/lib/voice';
import { ChatMarkdown } from './chat-markdown';

interface GenieChatProps {
  onToolActivity: () => Promise<void>;
  cartVersion: number | null;
  cartEmpty: boolean;
}

interface PreviewPayload {
  confirmationId: string;
  expiresAt?: string;
  cartVersion?: number;
  restaurant: { name: string; city: string };
  items: Array<{ dishId: string; name: string; quantity: number; lineTotal: number }>;
  total: number;
  etaMinutes: number;
  requiresHighValueConfirm: boolean;
  overProfileBudget: boolean;
  warnings: string[];
}

const emptySubscribe = () => () => undefined;

const SUGGESTED_PROMPTS = [
  'Find mild veg South Indian dishes under ₹400',
  'Dessert under ₹150',
  'Make it two',
  'Preview my order',
] as const;

export function getPendingPreview(messages: readonly UIMessage[]): PreviewPayload | null {
  let latestPreview: PreviewPayload | null = null;
  for (const msg of messages) {
    if (msg.role === 'user') {
      // Any new user message after a preview may expire it on the server; hide the stale button.
      latestPreview = null;
      continue;
    }
    if (msg.role !== 'assistant') continue;
    for (const part of msg.parts) {
      if (!isToolUIPart(part) || part.state !== 'output-available') continue;
      const name = getToolName(part);
      const out = part.output as Record<string, unknown> | undefined;
      if (!out || out.error) continue;
      if (name === 'preview_order' && typeof out.confirmationId === 'string') {
        latestPreview = out as unknown as PreviewPayload;
      } else if (name === 'place_order' && typeof out.id === 'string') {
        latestPreview = null;
      } else if (name === 'add_to_cart') {
        // Cart changed after preview — require fresh preview
        latestPreview = null;
      }
    }
  }
  return latestPreview;
}

export function GenieChat({ onToolActivity, cartVersion, cartEmpty }: GenieChatProps) {
  const [input, setInput] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [highValueStepOneConfirmedId, setHighValueStepOneConfirmedId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const speechInputSupported = useSyncExternalStore(
    emptySubscribe,
    () => getSpeechRecognitionCtor() !== null,
    () => false,
  );
  const speechOutputSupported = useSyncExternalStore(
    emptySubscribe,
    () => canUseSpeechSynthesis(),
    () => false,
  );
  const [isListening, setIsListening] = useState(false);
  const [speechLang, setSpeechLang] = useState<SpeechRecognitionLang>('en-IN');
  const [speakReplies, setSpeakReplies] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const micBaseInputRef = useRef('');
  const lastSpokenMessageIdRef = useRef<string | null>(null);
  const prevStatusRef = useRef<string>('ready');

  const transport = useMemo(() => new DefaultChatTransport({ api: '/api/chat' }), []);
  const { messages, sendMessage, regenerate, clearError, status, error, setMessages } = useChat({
    transport,
    onFinish: () => {
      void onToolActivity();
    },
    onError: () => {
      void onToolActivity();
    },
  });

  const isBusy = status === 'submitted' || status === 'streaming';
  const rawPendingPreview = useMemo(() => getPendingPreview(messages), [messages]);

  useEffect(() => {
    if (!rawPendingPreview?.expiresAt) return;
    const expiryMs = new Date(rawPendingPreview.expiresAt).getTime();
    const delay = Math.max(0, expiryMs - Date.now());
    const timer = setTimeout(() => {
      setNowMs(Date.now());
    }, delay);
    return () => clearTimeout(timer);
  }, [rawPendingPreview?.expiresAt]);

  const pendingPreview = useMemo(() => {
    if (!rawPendingPreview || cartEmpty) return null;
    if (
      typeof rawPendingPreview.cartVersion === 'number' &&
      cartVersion !== null &&
      rawPendingPreview.cartVersion !== cartVersion
    ) {
      return null;
    }
    if (
      rawPendingPreview.expiresAt &&
      nowMs >= new Date(rawPendingPreview.expiresAt).getTime()
    ) {
      return null;
    }
    return rawPendingPreview;
  }, [rawPendingPreview, cartEmpty, cartVersion, nowMs]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, status]);

  useEffect(() => {
    return () => {
      recognitionRef.current?.abort();
      if (canUseSpeechSynthesis()) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (!speakReplies || !speechOutputSupported) return;
    if (prev !== 'streaming' || status !== 'ready') return;

    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
    if (!lastAssistant || lastSpokenMessageIdRef.current === lastAssistant.id) return;

    const rawText = lastAssistant.parts
      .filter(isTextUIPart)
      .map((p) => p.text)
      .join('\n')
      .trim();
    const spoken = stripMarkdownForSpeech(rawText);
    if (!spoken) return;

    lastSpokenMessageIdRef.current = lastAssistant.id;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(spoken);
    utterance.lang = pickVoiceLang(spoken);
    utterance.rate = 1.05;
    window.speechSynthesis.speak(utterance);
  }, [status, messages, speakReplies, speechOutputSupported]);

  function stopSpeaking() {
    if (canUseSpeechSynthesis()) {
      window.speechSynthesis.cancel();
    }
  }

  function stopListening(abort = false) {
    const active = recognitionRef.current;
    recognitionRef.current = null;
    setIsListening(false);
    if (!active) return;
    if (abort) active.abort();
    else active.stop();
  }

  function handleToggleVoiceInput() {
    setVoiceError(null);
    if (isListening) {
      stopListening(false);
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setVoiceError('Voice input is not supported in this browser. Try Chrome or Edge.');
      return;
    }

    stopSpeaking();
    micBaseInputRef.current = input;
    const recognition = new Ctor();
    recognition.lang = speechLang;
    // Keep listening across natural pauses and show live words while speaking.
    recognition.interimResults = true;
    recognition.continuous = true;
    recognition.maxAlternatives = 1;

    recognition.onresult = (event) => {
      if (recognitionRef.current !== recognition) return;
      // Rebuild from baseInput + full result list so Chrome/Android never duplicates finalized words.
      const combined = extractSpeechTranscript(event.results, micBaseInputRef.current);
      setInput(combined);
    };

    recognition.onerror = (event) => {
      if (recognitionRef.current !== recognition) return;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setVoiceError('Microphone access was blocked. Allow microphone permission to use voice.');
      } else if (event.error !== 'aborted' && event.error !== 'no-speech') {
        setVoiceError('Voice recognition failed. Please try again or type your message.');
      }
      if (event.error !== 'no-speech') {
        recognitionRef.current = null;
        setIsListening(false);
      }
    };

    recognition.onend = () => {
      if (recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      setIsListening(false);
    };

    recognitionRef.current = recognition;
    setIsListening(true);
    try {
      recognition.start();
    } catch {
      recognitionRef.current = null;
      setIsListening(false);
      setVoiceError('Could not start microphone. Please try again.');
    }
  }

  async function submitText(text: string) {
    const trimmed = text.trim();
    if (!trimmed || isBusy) return;
    stopListening(true);
    micBaseInputRef.current = '';
    setInput('');
    await sendMessage({ text: trimmed });
  }

  function handleConfirmClick(preview: PreviewPayload) {
    if (preview.requiresHighValueConfirm && highValueStepOneConfirmedId !== preview.confirmationId) {
      setHighValueStepOneConfirmedId(preview.confirmationId);
      void submitText('Yes, I confirm step 1 for above ₹2,000.');
      return;
    }
    setHighValueStepOneConfirmedId(null);
    if (preview.requiresHighValueConfirm) {
      const budgetSuffix = preview.overProfileBudget
        ? ' I confirm exceeding my profile budget.'
        : '';
      void submitText(`Yes, second confirmation to place the order.${budgetSuffix}`);
      return;
    }
    const budgetSuffix = preview.overProfileBudget
      ? ' I confirm exceeding my profile budget.'
      : '';
    void submitText(`Yes, confirm and place order.${budgetSuffix}`);
  }

  return (
    <section className="flex h-[calc(100vh-8.5rem)] min-h-[540px] flex-col rounded-2xl border border-stone-200 bg-white shadow-xs">
      <header className="flex items-center justify-between border-b border-stone-100 px-5 py-3.5">
        <div>
          <h1 className="text-base font-bold text-stone-900">Twiggy Genie</h1>
          <p className="text-xs text-stone-500">
            Streaming assistant with live tool calls &amp; server-enforced guardrails
          </p>
        </div>
        <div className="flex items-center gap-2">
          {speechOutputSupported && (
            <button
              type="button"
              aria-pressed={speakReplies}
              onClick={() => {
                setSpeakReplies((prev) => {
                  const next = !prev;
                  if (!next) stopSpeaking();
                  return next;
                });
              }}
              className={`shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                speakReplies
                  ? 'border-orange-300 bg-orange-50 text-orange-700'
                  : 'border-stone-200 text-stone-600 hover:bg-stone-50'
              }`}
            >
              {speakReplies ? 'Voice On' : 'Voice Off'}
            </button>
          )}
          {messages.length > 0 && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                stopListening(true);
                stopSpeaking();
                micBaseInputRef.current = '';
                setMessages([]);
                setHighValueStepOneConfirmedId(null);
                setVoiceError(null);
              }}
              className="rounded-lg border border-stone-200 px-2.5 py-1 text-xs font-medium text-stone-600 hover:bg-stone-50 disabled:opacity-50"
            >
              New chat
            </button>
          )}
        </div>
      </header>

      <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {messages.length === 0 && (
          <div className="rounded-xl border border-dashed border-stone-200 bg-stone-50 p-5">
            <p className="text-sm font-semibold text-stone-900">What are you craving today?</p>
            <p className="mt-1 text-xs text-stone-600">
              Genie searches safe dishes for your diet &amp; allergens, updates your live cart, and
              always previews before asking for your explicit confirmation.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {SUGGESTED_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void submitText(prompt)}
                  className="rounded-full border border-stone-200 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 transition hover:border-orange-300 hover:text-orange-700"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => {
          const isUser = msg.role === 'user';
          return (
            <div key={msg.id} className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
              <span className="mb-1 text-[11px] font-medium text-stone-400">
                {isUser ? 'You' : 'Genie'}
              </span>

              <div
                className={`max-w-[88%] space-y-2 rounded-2xl px-4 py-3 text-sm ${
                  isUser
                    ? 'bg-orange-600 text-white'
                    : 'border border-stone-200 bg-stone-50 text-stone-900'
                }`}
              >
                {msg.parts.map((part, idx) => {
                  if (isTextUIPart(part)) {
                    return <ChatMarkdown key={idx} text={part.text} isUser={isUser} />;
                  }

                  if (isToolUIPart(part)) {
                    const toolName = getToolName(part);
                    const toolKey = `${msg.id}-${idx}`;
                    const expanded = Boolean(expandedTools[toolKey]);
                    const outputObj =
                      part.state === 'output-available' &&
                      part.output &&
                      typeof part.output === 'object'
                        ? (part.output as Record<string, unknown>)
                        : null;
                    const hasToolError =
                      part.state === 'output-error' || Boolean(outputObj && 'error' in outputObj);

                    return (
                      <div
                        key={idx}
                        className="rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs text-stone-700"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedTools((prev) => ({ ...prev, [toolKey]: !prev[toolKey] }))
                          }
                          className="flex w-full items-center justify-between gap-2 text-left"
                        >
                          <span className="flex items-center gap-2 font-mono font-semibold text-stone-900">
                            <span
                              className={`inline-block h-2 w-2 rounded-full ${
                                part.state !== 'output-available' && part.state !== 'output-error'
                                  ? 'animate-pulse bg-orange-500'
                                  : hasToolError
                                    ? 'bg-red-500'
                                    : 'bg-emerald-500'
                              }`}
                            />
                            {toolName}
                          </span>
                          <span className="text-[11px] text-stone-500">
                            {part.state === 'output-available'
                              ? hasToolError
                                ? 'blocked'
                                : 'done'
                              : part.state === 'output-error'
                                ? 'error'
                                : 'running...'}{' '}
                            • {expanded ? 'hide' : 'details'}
                          </span>
                        </button>

                        {expanded && (
                          <div className="mt-2 space-y-1.5 border-t border-stone-100 pt-2 font-mono text-[11px]">
                            {'input' in part && part.input !== undefined && (
                              <pre className="overflow-x-auto rounded bg-stone-50 p-2 text-stone-700">
                                {JSON.stringify(part.input, null, 2)}
                              </pre>
                            )}
                            {part.state === 'output-available' && (
                              <pre className="max-h-48 overflow-auto rounded bg-stone-50 p-2 text-stone-700">
                                {JSON.stringify(part.output, null, 2)}
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  }

                  return null;
                })}
              </div>
            </div>
          );
        })}

        {pendingPreview && !isBusy && (
          <div className="rounded-2xl border border-orange-200 bg-orange-50 p-4 text-xs text-stone-900">
            <div className="flex items-center justify-between gap-2">
              <p className="font-bold text-orange-950">
                Ready to place order at {pendingPreview.restaurant.name}?
              </p>
              <span className="font-bold text-orange-900">
                ₹{pendingPreview.total} • ~{pendingPreview.etaMinutes} min
              </span>
            </div>
            {pendingPreview.warnings.length > 0 && (
              <ul className="mt-1.5 list-disc pl-4 text-amber-900">
                {pendingPreview.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => handleConfirmClick(pendingPreview)}
                className="rounded-lg bg-orange-600 px-3.5 py-2 font-semibold text-white hover:bg-orange-700"
              >
                {pendingPreview.requiresHighValueConfirm &&
                highValueStepOneConfirmedId !== pendingPreview.confirmationId
                  ? 'Step 1/2: Confirm Above ₹2,000'
                  : 'Confirm & Place Order'}
              </button>
              <button
                type="button"
                onClick={() => void submitText('No, do not place the order yet.')}
                className="rounded-lg border border-stone-300 bg-white px-3 py-2 font-medium text-stone-700 hover:bg-stone-50"
              >
                Not yet
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700" role="alert">
            <span>{error.message || 'Something went wrong while talking to Genie.'}</span>
            {!pendingPreview && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  clearError();
                  void regenerate();
                }}
                className="shrink-0 rounded-lg border border-red-300 bg-white px-2.5 py-1 font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
              >
                Retry
              </button>
            )}
          </div>
        )}
      </div>

      {voiceError && (
        <div
          className="mx-4 mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800"
          role="alert"
        >
          {voiceError}
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitText(input);
        }}
        className="flex items-center gap-1.5 border-t border-stone-100 px-3 py-3 sm:gap-2 sm:px-4"
      >
        <input
          id="genie-chat-input"
          name="message"
          type="text"
          aria-label="Message Twiggy Genie"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={isBusy}
          placeholder={
            isListening
              ? speechLang === 'hi-IN'
                ? 'Listening in Hindi/Hinglish... click Stop when done'
                : 'Listening in English... click Stop when done'
              : "Ask Genie for dishes, edits ('make it two'), or Hinglish..."
          }
          className="min-w-0 flex-1 rounded-xl border border-stone-300 px-2.5 py-2.5 text-sm text-stone-900 focus:border-orange-500 focus:outline-none disabled:bg-stone-50 sm:px-3.5"
        />
        {speechInputSupported && (
          <>
            <select
              id="genie-voice-lang"
              name="voiceLang"
              aria-label="Voice input language"
              title="EN: English only | HI: Hindi / Hinglish"
              value={speechLang}
              disabled={isBusy || isListening}
              onChange={(e) => setSpeechLang(e.target.value as SpeechRecognitionLang)}
              className="shrink-0 rounded-xl border border-stone-300 bg-white px-1.5 py-2.5 text-xs font-medium text-stone-700 focus:border-orange-500 focus:outline-none disabled:opacity-50 sm:px-2"
            >
              <option value="en-IN" title="English only">EN</option>
              <option value="hi-IN" title="Hindi / Hinglish">HI</option>
            </select>
            <button
              type="button"
              disabled={isBusy}
              aria-label={isListening ? 'Stop voice input' : 'Start voice input'}
              aria-pressed={isListening}
              onClick={handleToggleVoiceInput}
              className={`shrink-0 rounded-xl border px-2.5 py-2.5 text-xs font-semibold transition disabled:opacity-50 sm:px-3 ${
                isListening
                  ? 'animate-pulse border-red-300 bg-red-50 text-red-700'
                  : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-50'
              }`}
            >
              {isListening ? 'Stop' : 'Mic'}
            </button>
          </>
        )}
        <button
          type="submit"
          disabled={isBusy || !input.trim()}
          className="shrink-0 rounded-xl bg-orange-600 px-3 py-2.5 text-sm font-semibold text-white transition hover:bg-orange-700 disabled:opacity-50 sm:px-4"
        >
          {isBusy ? 'Thinking...' : 'Send'}
        </button>
      </form>
    </section>
  );
}
