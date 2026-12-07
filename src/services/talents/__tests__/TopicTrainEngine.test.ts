import {
  TopicTrainEngine,
  executeDirectTopicTrainCommand,
  fetchTrainedRagContext,
  isDirectTopicTrainCommand,
} from '../TopicTrainEngine';

describe('TopicTrainEngine', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('detects direct topic-train chat commands', () => {
    expect(isDirectTopicTrainCommand('train on Python asyncio for 10m')).toBe(
      true,
    );
    expect(isDirectTopicTrainCommand('/train Linux kernel')).toBe(true);
    expect(isDirectTopicTrainCommand('training status')).toBe(true);
    expect(isDirectTopicTrainCommand('stop training')).toBe(true);
    expect(isDirectTopicTrainCommand('hello how are you')).toBe(false);
  });

  it('starts background training via bridge API', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        pid: 1234,
        topic: 'Rust async',
        duration: '15m',
      }),
    }) as any;

    const engine = new TopicTrainEngine('http://127.0.0.1:11435');
    const result = await engine.execute({
      action: 'start',
      topic: 'Rust async',
      duration: '15m',
    });

    expect(result.type).toBe('text');
    expect(result.summary).toContain('Rust async');
    expect(result.summary).toContain('1234');
  });

  it('queries trained RAG knowledge cleanly', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        hits: [
          {
            topic: 'python-asyncio',
            title: 'Tornado',
            body: 'Non-blocking Python web framework.',
            source: 'https://en.wikipedia.org/wiki/Tornado',
          },
        ],
      }),
    }) as any;

    const rag = await fetchTrainedRagContext(
      'tornado framework',
      300,
      'http://127.0.0.1:11435',
    );
    expect(rag).toContain('[Trained Local Knowledge]');
    expect(rag).toContain('Non-blocking Python web framework.');

    const reply = await executeDirectTopicTrainCommand(
      'train on Python asyncio for 10m',
      'http://127.0.0.1:11435',
    );
    expect(reply).toContain('Started background training');
  });
});
