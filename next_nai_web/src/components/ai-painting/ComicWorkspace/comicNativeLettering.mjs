import { comicTextEdits, sameComicTextBounds } from './comicTextEdits.mjs';

/**
 * 把核对后的对白交给本地 OCR 后端，旧项目按原图文字框的位置匹配原生编号。
 * @param {object} state 已保存的原图、识别结果与用户修改。
 * @param {Array} dialogues 本页或选中画框的对白。
 * @param {object} options 推理请求的原图、语言和阅读方向。
 * @param {Function} runLocal 运行原生文字推理任务。
 * @param {Function} readAIImage 读取处理结果并保存为可持久化图片。
 * @param {AbortSignal} signal 当前核对任务的取消信号。
 * @returns {Promise<object>} 去字底图和能够重新排版的文字块。
 */
export async function replaceNativeComicText(state, dialogues, options, runLocal, readAIImage, signal) {
  const edits = comicTextEdits(state, dialogues);
  const requested = edits.filter(({ choice, text }) => choice && (choice.action !== 'replace' || text));
  let cleanedImage = state.originalImage;
  let result = { sourceHash: state.result?.sourceHash, blocks: [], unmatchedDialogueIds: [], ocrReplacement: true };
  if (requested.length) {
    let nativeIds = new Map(edits.map(({ id }) => [id, id]));
    if (edits.some(({ line }) => !line.id)) {
      // 回归版本只保存了框坐标。先核对原图上的原生框，避免按排序猜测旧修改的目标。
      const detected = await runLocal({ ...options, dialogues: [], assignments: {} });
      signal.throwIfAborted();
      nativeIds = new Map(edits.map(({ id, line }) => [id, detected.blocks.find(({ bounds }) =>
        sameComicTextBounds(line.bounds, bounds))?.id]));
    }
    if (requested.some(({ id }) => !nativeIds.get(id))) throw new Error('原图的文字框已变化，请重新识别后再应用。 / Text regions have changed. Recognize the original again before applying edits.');
    const assignments = Object.fromEntries(edits.flatMap(({ id, choice, text, direction }) => {
      const nativeId = nativeIds.get(id);
      if (!nativeId) return [];
      return [[nativeId, choice?.action === 'match' || choice?.action === 'replace' ? { action: 'replace', text, direction } : choice]];
    }));
    const selectedDialogues = dialogues.filter(({ id }) => requested.some(({ dialogueId }) => dialogueId === id))
      .map((line) => ({ ...line, direction: line.direction === 'vertical' ? 'vertical-rl' : 'horizontal-tb' }));
    const processed = await runLocal({ ...options, dialogues: selectedDialogues, assignments });
    signal.throwIfAborted();
    const blocks = requested.map(({ id, choice, dialogueId }) => {
      const block = processed.blocks.find((entry) => entry.id === nativeIds.get(id));
      if (!block) throw new Error('原图的文字框已变化，请重新识别后再应用。 / Text regions have changed. Recognize the original again before applying edits.');
      if (choice.action !== 'match') return { ...block, id };
      const full = selectedDialogues.find((entry) => entry.id === dialogueId);
      // 同一句分到多个框时，各使用原行坐标，避免几段文字叠在同一气泡中央。
      return { ...block, id, dialogueId, matchedText: true,
        layoutBounds: full?.text.trim() === choice.text ? block.layoutBounds : block.bounds };
    });
    result = { sourceHash: processed.sourceHash, blocks, unmatchedDialogueIds: [], ocrReplacement: true };
    if (blocks.some((block) => block.applied)) cleanedImage = await readAIImage(processed.image.url);
  }
  signal.throwIfAborted();
  return { result, cleanedImage };
}
