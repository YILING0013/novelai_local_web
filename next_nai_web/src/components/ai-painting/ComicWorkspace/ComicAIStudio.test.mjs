import assert from 'node:assert/strict';
import test from 'node:test';
import { replaceNativeComicText } from './comicNativeLettering.mjs';

const bounds = { x: 5, y: 12, width: 32, height: 20 };
const originalImage = { dataUrl: 'data:image/png;base64,b2xk', width: 64, height: 64 };
const reviewed = { originalImage, ocr: { lines: [{ text: '原文', bounds }] },
  assignments: { 0: { action: 'replace', text: '新对白', direction: 'horizontal-tb' } } };

test('旧项目文字框按原图位置恢复原生编号，去字后保留用户核对的对白', async () => {
  const calls = [];
  const run = async body => {
    calls.push(body);
    return body.assignments.detected ? { sourceHash: 'source', image: { url: 'local:clean' },
      blocks: [{ id: 'detected', bounds, applied: true, text: body.assignments.detected.text }] }
      : { blocks: [{ id: 'detected', bounds }] };
  };
  const result = await replaceNativeComicText(reviewed, [], { image: originalImage.dataUrl }, run,
    async url => ({ dataUrl: url }), new AbortController().signal);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].assignments.detected.text, '新对白');
  assert.equal(result.result.blocks[0].text, '新对白');
  assert.equal(result.cleanedImage.dataUrl, 'local:clean');
  assert.equal(reviewed.originalImage, originalImage);
});

test('识别位置已改变时保留旧图并要求重新识别', async () => {
  let calls = 0;
  await assert.rejects(replaceNativeComicText(reviewed, [], {}, async () => {
    calls++; return { blocks: [{ id: 'different', bounds: { ...bounds, x: 105 } }] };
  }, assert.fail, new AbortController().signal), /重新识别/);
  assert.equal(calls, 1);
});
