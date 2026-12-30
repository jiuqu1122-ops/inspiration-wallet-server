import { describe, expect, it } from 'vitest';
import { prepareChatContext, rejectedDialoguePlan } from '../src/modules/ai/chat-context.js';

const capacity = { contextWindowTokens: 32768, maxOutputTokens: 16000 };
const user = (content: unknown) => ({ role: 'user', content });
const tool = (content: unknown, id = 'old') => ({ role: 'tool', tool_call_id: id, content });
const call = (id: string) => ({
  role: 'assistant', content: null, tool_calls: [{ id, type: 'function',
    function: { name: 'read_file', arguments: '{"attachmentId":"document-1"}' } }],
});
const marker = '\n[历史内容已压缩，中间部分省略]\n';

describe('chat history projection for the model route', () => {
  it('finds a complete earlier pair without crossing the recent attachment or replaying its transport', () => {
    const older = [user('原始目标'.repeat(900)), { role: 'assistant', content: '首次答复' }];
    const image = user([{ type: 'image_url', image_url: { url: 'https://fixture.invalid/private' } }]);
    const tail = [image, { role: 'assistant', content: '上轮答复' }, user('当前要求')];
    const plan = rejectedDialoguePlan([...older, ...tail], capacity)!;
    expect(JSON.stringify(plan.prompt)).not.toMatch(/private|上轮答复|当前要求/);
    const replace = plan.replacement({ choices: [{ message: { role: 'assistant', content: '摘要' }, finish_reason: 'stop' }] })!;
    expect(replace([...older, ...tail]).slice(1)).toEqual(tail);
    const changed = [user('changed'), older[1], ...tail];
    expect(replace(changed)).toBe(changed);
  });

  it('never puts tools, references, unpaired or active messages in the emergency summary', () => {
    const prior = user('older'.repeat(2000));
    const answer = { role: 'assistant', content: 'edited' };
    const latest = user('keep current request');
    for (const messages of [
      [prior, answer],
      [prior, call('c'), tool('output', 'c'), latest],
      [prior, { ...answer, content: 'attachmentId: img-1' }, latest],
      [user([{ type: 'image_url', image_url: { url: 'https://fixture.invalid/image' } }]), answer, latest],
      [prior, { ...answer, reasoning_content: 'private' }, latest],
      [prior, latest],
    ]) expect(rejectedDialoguePlan(messages, capacity)).toBeUndefined();
    expect(rejectedDialoguePlan([prior, answer, latest], undefined)).toBeUndefined();
    expect(rejectedDialoguePlan([prior, answer, latest], { contextWindowTokens: 1024 })).toBeUndefined();
  });

  it('keeps dialogue, tool calls and every result of the active turn intact even after a rejection', () => {
    const messages = [
      { role: 'system', content: 'summary '.repeat(3000) }, user('原始要求'.repeat(5000)),
      { role: 'assistant', content: '历史回答'.repeat(5000) }, user('继续'),
      call('first'), tool('中间结果'.repeat(5000), 'first'), call('last'), tool('最后结果'.repeat(5000), 'last'),
    ];
    const original = structuredClone(messages);
    for (const forced of [false, true]) {
      // The service treats identical arrays as "nothing safe to retry".
      expect(prepareChatContext(messages, [], undefined, capacity, forced).messages).toBe(messages);
    }
    expect(messages).toEqual(original);
  });

  it('keeps an unknown or summary route intact and leaves old tools alone below pressure', () => {
    const messages = [user('old'), call('old'), tool('文'.repeat(9000)), user('new')];
    expect(prepareChatContext(messages, undefined, undefined, capacity).messages).toBe(messages);
    const summary = [...messages, user('摘要'.repeat(20000))];
    expect(prepareChatContext(summary, undefined, undefined, undefined).messages).toBe(summary);
    const ambiguous = [call('old'), tool('文'.repeat(30000))];
    expect(prepareChatContext(ambiguous, undefined, undefined, capacity, true).messages).toBe(ambiguous);
  });

  it('only clips tool text above 8192 characters, oldest first, and stops when pressure subsides', () => {
    const oversized = '头'.repeat(4096) + '中'.repeat(3073) + '尾'.repeat(1024);
    const messages = [user('旧'.repeat(2500)), call('limit'), tool('文'.repeat(8192), 'limit'),
      call('old'), tool(oversized), call('recent'), tool(oversized, 'recent'), user('new')];
    const original = structuredClone(messages);
    const result = prepareChatContext(messages, undefined, undefined, capacity);
    const expected = [...messages];
    expected[4] = tool('头'.repeat(4096) + marker + '尾'.repeat(1024));
    expect(result.messages).toEqual(expected);
    expect(messages).toEqual(original);
  });

  it('scales tool excerpts down for a small window without squeezing the available output', () => {
    const messages = [user('old'), call('old'), tool('旧'.repeat(9000)), user('new')];
    const result = prepareChatContext(messages, [], undefined, { contextWindowTokens: 8000, maxOutputTokens: 6000 });
    expect(result.messages[2]).toEqual(tool('旧'.repeat(1000) + marker + '旧'.repeat(250)));
    expect(result.outputLimit).toBe(6000);
  });

  it('preserves attachment references and multimodal labels while reducing other old tool details', () => {
    const large = '原文'.repeat(9000);
    const messages = [
      user('old'), call('ref'), tool(large + '\nattachmentId: img-42\n' + large, 'ref'),
      call('image'), tool([{ type: 'text', text: large },
        { type: 'image_url', image_url: { url: 'reference-images/img-42.png' } }], 'image'),
      call('old'), tool(large), user('new'),
    ];
    const plan = prepareChatContext(messages, [], undefined, capacity);
    const retry = prepareChatContext(plan.messages, [], undefined, capacity, true);
    for (const projected of [plan, retry]) {
      expect(projected.messages.slice(0, 6)).toEqual(messages.slice(0, 6));
      expect(projected.messages[6]).toMatchObject({ tool_call_id: 'old', content: expect.stringContaining(marker) });
    }
    expect(JSON.stringify(retry.messages).length).toBeLessThan(JSON.stringify(plan.messages).length);
  });

  it('avoids splitting surrogate pairs or increasing the cost of another text part', () => {
    const short = { type: 'text', text: 'x'.repeat(65) };
    const long = { type: 'text', text: '头'.repeat(31) + '🌍' + '中'.repeat(400) + '🌍' + '尾'.repeat(7) };
    const messages = [user('old'), call('old'), tool([short, long]), user('new')];
    const result = prepareChatContext(messages, [], undefined, { contextWindowTokens: 256 });
    expect(result.messages[2]).toEqual(tool([short, { type: 'text', text: '头'.repeat(31) + marker + '尾'.repeat(7) }]));
  });
});
