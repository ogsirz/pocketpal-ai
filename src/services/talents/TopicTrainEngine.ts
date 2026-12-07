import {TalentEngine, TalentResult, ToolDefinition} from './types';

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:11435';

const TRAIN_START_RE =
  /^\s*(?:\/train\b|please\s+)?(?:auto[\s-]*train|self[\s-]*train|train(?:\s+yourself|\s+itself)?|study|learn\s+about)\s+(?:on|about|from)\s+(.+)/i;
const SLASH_TRAIN_RE = /^\s*\/train\s+(.+)/i;
const TRAIN_STATUS_RE =
  /^\s*(?:\/train\s+status|training\s+status|topic\s+status|list\s+trained\s+topics|trained\s+topics|show\s+training)\s*[?.!]*\s*$/i;
const TRAIN_STOP_RE =
  /^\s*(?:\/train\s+stop|stop\s+(?:all\s+)?(?:topic\s+)?training)\s*[?.!]*\s*$/i;

export interface TrainedHit {
  topic: string;
  title: string;
  body: string;
  source: string;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onAbort);
  try {
    const resp = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      throw new Error(`HTTP ${resp.status}${errTxt ? `: ${errTxt}` : ''}`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
  }
}

async function queryWikipediaFallback(
  query: string,
  signal?: AbortSignal,
): Promise<TrainedHit[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    query,
  )}&srlimit=3&format=json&origin=*`;
  const data = await fetchJsonWithTimeout(url, {method: 'GET'}, 4000, signal);
  const results = data?.query?.search ?? [];
  return results.map((item: any) => ({
    topic: 'wikipedia',
    title: String(item.title ?? ''),
    body: String(item.snippet ?? '').replace(/<[^>]+>/g, ''),
    source: `https://en.wikipedia.org/wiki/${encodeURIComponent(
      String(item.title ?? '').replace(/ /g, '_'),
    )}`,
  }));
}

export async function fetchTrainedRagContext(
  query: string,
  timeoutMs = 300,
  bridgeUrl = DEFAULT_BRIDGE_URL,
): Promise<string | null> {
  if (!query.trim() || typeof fetch !== 'function') {
    return null;
  }
  try {
    const data = await fetchJsonWithTimeout(
      `${bridgeUrl}/topic-train/query`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({query, limit: 2}),
      },
      timeoutMs,
    );
    const hits: TrainedHit[] = Array.isArray(data?.hits) ? data.hits : [];
    if (hits.length === 0) {
      return null;
    }
    const lines = hits.map(
      h => `[${h.topic} / ${h.title}] ${h.body.slice(0, 260).trim()}`,
    );
    return `[Trained Local Knowledge]\n${lines.join('\n')}`;
  } catch {
    return null;
  }
}

export function isDirectTopicTrainCommand(rawText: string): boolean {
  const text = rawText.trim();
  return (
    SLASH_TRAIN_RE.test(text) ||
    TRAIN_START_RE.test(text) ||
    TRAIN_STATUS_RE.test(text) ||
    TRAIN_STOP_RE.test(text)
  );
}

export async function executeDirectTopicTrainCommand(
  rawText: string,
  bridgeUrl = DEFAULT_BRIDGE_URL,
): Promise<string | null> {
  const text = rawText.trim();
  if (!isDirectTopicTrainCommand(text)) {
    return null;
  }
  try {
    if (TRAIN_STATUS_RE.test(text)) {
      const data = await fetchJsonWithTimeout(
        `${bridgeUrl}/topic-train/status`,
        {method: 'GET'},
        3000,
      );
      const runs = Array.isArray(data?.runs) ? data.runs : [];
      if (runs.length === 0) {
        return 'No topic training runs yet. Try: "train on Linux networking for 10m".';
      }
      const lines = runs.slice(0, 5).map((r: any) => {
        const st = r.alive ? 'running' : (r.state ?? 'stopped');
        return `- ${r.topic ?? r.slug}: ${st} | chunks=${
          r.total_chunks ?? 0
        }, qa=${r.qa_pairs ?? 0}, dpo=${r.dpo_pairs ?? 0}, quiz=${
          r.avg_quiz_score ?? 'n/a'
        }`;
      });
      return `Topic training status:\n${lines.join('\n')}`;
    }

    if (TRAIN_STOP_RE.test(text)) {
      const data = await fetchJsonWithTimeout(
        `${bridgeUrl}/topic-train/stop`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({}),
        },
        3000,
      );
      const stopped = Array.isArray(data?.stopped) ? data.stopped : [];
      return stopped.length > 0
        ? `Stopped training for: ${stopped.join(', ')}`
        : 'No active training jobs were running.';
    }

    const slashMatch = SLASH_TRAIN_RE.exec(text);
    const payloadText = slashMatch ? `train on ${slashMatch[1]}` : text;
    const res = await fetchJsonWithTimeout(
      `${bridgeUrl}/topic-train/start`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({text: payloadText}),
      },
      5000,
    );
    return (
      `Started background training on "${res.topic}" for ${res.duration} (PID ${res.pid}).\n` +
      'It researches sources, builds SQLite FTS5 RAG memory + SFT/DPO datasets, and feeds learned facts automatically into your chats.\n' +
      'Ask "training status" anytime or "stop training" to stop.'
    );
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    return `Could not reach Termux topic-train bridge at ${bridgeUrl} (${errMsg}). Make sure Termux opendroid-proxy service is running.`;
  }
}

export class TopicTrainEngine implements TalentEngine {
  readonly name = 'topic_train';

  constructor(private bridgeUrl: string = DEFAULT_BRIDGE_URL) {}

  async execute(
    args: Record<string, any>,
    ctx?: {signal: AbortSignal},
  ): Promise<TalentResult> {
    const action = typeof args.action === 'string' ? args.action : 'query';
    const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
    const duration =
      typeof args.duration === 'string' && args.duration.trim()
        ? args.duration.trim()
        : '10m';
    const query = typeof args.query === 'string' ? args.query.trim() : topic;

    try {
      if (action === 'start') {
        if (!topic) {
          return {
            type: 'error',
            summary: 'topic_train: missing "topic" argument for start action',
            errorMessage: 'topic argument is required when action is "start"',
          };
        }
        const res = await fetchJsonWithTimeout(
          `${this.bridgeUrl}/topic-train/start`,
          {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({topic, duration}),
          },
          5000,
          ctx?.signal,
        );
        return {
          type: 'text',
          summary: `Started background topic training on "${res.topic}" for ${res.duration} (PID ${res.pid}).`,
        };
      }

      if (action === 'status') {
        const res = await fetchJsonWithTimeout(
          `${this.bridgeUrl}/topic-train/status`,
          {method: 'GET'},
          3000,
          ctx?.signal,
        );
        const runs = Array.isArray(res?.runs) ? res.runs : [];
        if (runs.length === 0) {
          return {type: 'text', summary: 'No topic training runs yet.'};
        }
        const lines = runs.slice(0, 5).map((r: any) => {
          const st = r.alive ? 'running' : (r.state ?? 'stopped');
          return `${r.topic ?? r.slug}: ${st} (chunks=${
            r.total_chunks ?? 0
          }, qa=${r.qa_pairs ?? 0}, dpo=${r.dpo_pairs ?? 0})`;
        });
        return {type: 'text', summary: lines.join('\n')};
      }

      if (action === 'stop') {
        const res = await fetchJsonWithTimeout(
          `${this.bridgeUrl}/topic-train/stop`,
          {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(topic ? {topic} : {}),
          },
          3000,
          ctx?.signal,
        );
        const stopped = Array.isArray(res?.stopped) ? res.stopped : [];
        return {
          type: 'text',
          summary:
            stopped.length > 0
              ? `Stopped training: ${stopped.join(', ')}`
              : 'No active training jobs.',
        };
      }

      if (!query) {
        return {
          type: 'error',
          summary: 'topic_train: missing "query" or "topic" argument',
          errorMessage: 'query or topic is required',
        };
      }

      let hits: TrainedHit[] = [];
      try {
        const res = await fetchJsonWithTimeout(
          `${this.bridgeUrl}/topic-train/query`,
          {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({query, limit: 3}),
          },
          1500,
          ctx?.signal,
        );
        hits = Array.isArray(res?.hits) ? res.hits : [];
      } catch {
        hits = await queryWikipediaFallback(query, ctx?.signal);
      }

      if (hits.length === 0) {
        return {
          type: 'text',
          summary: `No trained facts found for "${query}". You can run action="start" with topic="${query}".`,
        };
      }
      const summary = hits
        .map(h => `[${h.topic} / ${h.title}] ${h.body}`)
        .join('\n\n');
      return {
        type: 'text',
        summary,
        links: hits.map(h => h.source).filter(Boolean),
      };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      return {
        type: 'error',
        summary: `topic_train failed: ${errMsg}`,
        errorMessage: errMsg,
      };
    }
  }

  toToolDefinition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: 'topic_train',
        description:
          'Start or manage background autonomous topic training (research, RAG memory, SFT/DPO dataset building) or query trained knowledge.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['start', 'status', 'stop', 'query'],
              description:
                'start: begin background training; status: check progress; stop: stop training; query: search trained local knowledge.',
            },
            topic: {
              type: 'string',
              description: 'Topic name when action is "start" or "stop".',
            },
            duration: {
              type: 'string',
              description:
                'Training duration for "start", e.g. "10m", "1h", "continuous".',
            },
            query: {
              type: 'string',
              description: 'Search query when action is "query".',
            },
          },
          required: ['action'],
        },
      },
    };
  }
}
