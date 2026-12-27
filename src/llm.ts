/** A small client for any OpenAI-compatible chat API (Gemini, Groq, OpenRouter), with streaming and tool calls. */

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /** Gemini puts its thought signature here. It must be sent back unchanged. */
  extra_content?: unknown;
}
export type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolSpec { type: 'function'; function: { name: string; description?: string; parameters: unknown } }
export interface Reply { text: string; toolCalls: ToolCall[]; model: string; inputTokens: number; outputTokens: number }

export const llmConfigured = () => Boolean(process.env.LLM_API_KEY);
const baseUrl = () => (process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, '');
const models = () => (process.env.LLM_MODELS || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite').split(',').map((m) => m.trim());

export async function askLlm(messages: Message[], tools: ToolSpec[], onText: (delta: string) => void): Promise<Reply> {
  let lastError = new Error('No model configured');
  for (const model of models()) {
    const response = await fetch(`${baseUrl()}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.LLM_API_KEY}` },
      body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0.2, stream: true, stream_options: { include_usage: true } }),
      signal: AbortSignal.timeout(25_000),
    });
    if (response.ok && response.body) return readStream(response.body, model, onText);
    lastError = new Error(`${model} answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  throw lastError;
}

async function readStream(body: ReadableStream<Uint8Array>, model: string, onText: (delta: string) => void): Promise<Reply> {
  const reply: Reply = { text: '', toolCalls: [], model, inputTokens: 0, outputTokens: 0 };
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop()!; // the last line may be cut in half
    for (const line of lines) {
      const data = line.replace(/^data:\s*/, '').trim();
      if (!line.startsWith('data:') || data === '[DONE]') continue;
      const event = JSON.parse(data);
      if (event.usage) {
        reply.inputTokens = event.usage.prompt_tokens ?? 0;
        reply.outputTokens = event.usage.completion_tokens ?? 0;
      }
      const delta = event.choices?.[0]?.delta;
      if (delta?.content) { reply.text += delta.content; onText(delta.content); }
      for (const part of delta?.tool_calls ?? []) {
        // Pieces of one call share an index. Some providers leave the index out and send whole calls.
        const index = part.index ?? reply.toolCalls.length;
        const call = (reply.toolCalls[index] ??= { id: part.id || `call_${index}`, type: 'function', function: { name: '', arguments: '' } });
        if (part.id) call.id = part.id;
        if (part.extra_content) call.extra_content = part.extra_content;
        call.function.name += part.function?.name ?? '';
        call.function.arguments += part.function?.arguments ?? '';
      }
    }
  }
  reply.toolCalls = reply.toolCalls.filter(Boolean);
  return reply;
}
