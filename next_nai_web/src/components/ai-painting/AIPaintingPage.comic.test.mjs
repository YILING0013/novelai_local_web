import { createPaintingErrorRecord } from './Generation/errorRecords.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
const source = readFileSync(new URL('./AIPaintingPage.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('  function stopComicSequence()');
const implementation = source.slice(start, source.indexOf('  // 添加取消批量生成', start));

test('浏览器错误的新记录和旧记录都使用工作区文案，批量错误保留原分类', () => {
  const handlerStart = source.indexOf('    const handleGlobalError =');
  const handlerSource = source.slice(handlerStart, source.indexOf('\n\n    // 页面加载', handlerStart));
  const notices = [];
  const handle = runInNewContext(`${handlerSource}\nhandleGlobalError`, {
    console: { error() {} }, createPaintingErrorRecord, t: (key) => key, getWorkspaceErrorMessage: () => 'generic',
    getWorkspaceErrorMessageKey: () => 'painting.workspace.errors.generic', showNotification: (...args) => notices.push(args),
  });
  handle({ error: new TypeError('切页异常') });
  assert.equal(notices[0][4].messageKey, 'painting.workspace.errors.generic');
  const dialogSource = readFileSync(new URL('./tools/BatchGeneration/ErrorSummaryDialog.js', import.meta.url), 'utf8');
  const categoryStart = dialogSource.indexOf('const BATCH_CATEGORY_KEYS');
  const categories = dialogSource.slice(categoryStart, dialogSource.indexOf('\n\nconst ErrorSummaryDialog', categoryStart));
  const messageStart = dialogSource.indexOf('  const getErrorMessage =');
  const messageSource = dialogSource.slice(messageStart, dialogSource.indexOf('\n\n  const getErrorText', messageStart));
  const message = runInNewContext(`${categories}\n${messageSource}\ngetErrorMessage`, {
    React: { useCallback: (fn) => fn }, t: (key) => key, GENERATION_ERROR_MESSAGE_KEYS: {},
  });
  assert.equal(message({ source: 'browser', category: 'unknown', code: 'UNKNOWN_ERROR' }), 'painting.workspace.errors.generic');
  assert.equal(message({ source: 'batch', category: 'unknown' }), 'painting.tools.batch.errors.categories.unknown');
});

function generationScenario({ count = 1, fail = false, saveError = null, cancel = false, aiBusy = false, stopOnSelect = false, stopAfterDispatch = false, panels = [] } = {}) {
  const target = { pageId: 'page-one', panelId: 'frame-one', panelNumber: 1 };
  const comicTargetRef = { current: target };
  const comicFlightRef = { current: null };
  const comicSequenceRef = { current: null };
  const selections = [], selectedAtDispatch = [], projectIds = [];
  let nextBatchId = 0, resumeSelectedEditor, stopSequence;
  const requests = [], deliveries = [], notices = [], delays = [], cancelled = [];
  const params = { model: 'nai-diffusion-4-5-full', width: 1152, height: 768, seed: '42', batchSize: count, positivePrompt: 'first frame', reference: { data: 'retained' } };
  let editorParams = params;
  let saved = 0;
  let busy = false;
  const context = {
    tutorialPromptActive: false, active: true, versionLoading: false, batchStatus: { active: false },
    parameterEditorNode: {}, parameterEditorKey: 0, parameterEditorRef: { current: { key: 0 } },
    comicSequenceRef, comicSelectedTarget: target, useEffect: (effect) => { resumeSelectedEditor = effect; },
    setComicSequenceRunning() {},
    liveAccountSnapshot: { subscription: { active: true } },
    imageToolBusyRef: { current: false }, comicTargetRef, comicFlightRef, comicAIFlightRef: { current: aiBusy },
    isGenerating: false, isMobile: false, mobileDrawerOpen: false,
    leftPanelMode: 'comic', generationParams: params,
    getAllParametersRef: { current: () => ({ ...editorParams }) },
    getPaintingSnapshot: () => ({ request: editorParams }),
    setComicGenerationBusy: (value) => { busy = value; },
    createClientId: () => `synthetic-batch-${++nextBatchId}`,
    generate: async (request, { comicProjectId }) => {
      requests.push(request);
      selectedAtDispatch.push(comicTargetRef.current.panelId);
      projectIds.push(comicProjectId);
      if (stopAfterDispatch) stopSequence();
      // 图像返回前切到另一个画框；在途参数与接收目标必须不变。
      if (!comicSequenceRef.current) comicTargetRef.current = { pageId: 'page-two', panelId: 'frame-two', panelNumber: 2 };
      if (cancel) comicFlightRef.current.cancelled = true;
      if (fail) throw new Error('UPSTREAM_FAILED');
      return { cachedBlob: {}, saveError };
    },
    FileReader: class {
      readAsDataURL() { this.result = 'data:image/png;base64,synthetic'; this.onload(); }
    },
    window: {
      Image: class {
        naturalWidth = 1152;
        naturalHeight = 768;
        set src(_value) { this.onload(); }
      },
      setTimeout(callback, duration) { delays.push(duration); callback(); },
    },
    comicWorkspaceRef: { current: {
      getCurrentPage: () => ({ id: 'page-one', projectId: 'active-project', panels, layers: [
        { id: 'visible', visible: true, locked: false }, { id: 'locked', visible: true, locked: true },
      ] }),
      selectGenerationPanel(pageId, panelId) {
        selections.push(panelId);
        const panel = panels.find((item) => item.id === panelId);
        const target = { pageId, panelId, panelNumber: panels.indexOf(panel) + 1 };
        comicTargetRef.current = context.comicSelectedTarget = target;
        context.parameterEditorKey += 1;
        resumeSelectedEditor();
        // 模拟目标参数面板的下一次挂载，旧编辑器不能发出请求。
        queueMicrotask(() => {
          if (stopOnSelect) { stopSequence(); return; }
          editorParams = panel.task?.params.request || { ...params, positivePrompt: '', batchSize: 1 };
          context.parameterEditorRef.current.key = context.parameterEditorKey;
          resumeSelectedEditor();
        });
        return true;
      },
      saveTask() { saved += 1; return true; },
      receiveGeneratedImage: async (delivery) => { deliveries.push(delivery); return true; },
    } },
    showNotification: (...args) => notices.push(args),
    comicText: { received: 'received', missing: 'missing' },
    t: (key) => key,
    apiClient: { cancelImageBatch: async (id) => cancelled.push(id) },
    console: { error() {} }, createPaintingErrorRecord,
    getWorkspaceErrorMessage: () => 'generation-failed',
    WORKSPACE_ERROR_KEYS: {},
    createWorkspaceError: (code) => Object.assign(new Error(code), { code }),
  };
  const actions = runInNewContext(`${implementation}\n({ generate: handleGenerate, stopComicSequence })`, context);
  const generate = actions.generate;
  stopSequence = actions.stopComicSequence;
  return { generate, requests, deliveries, notices, delays, cancelled, comicFlightRef, selections, selectedAtDispatch, projectIds, comicSequenceRef,
    state: () => ({ saved, busy }), params };
}

test('漫画生成固定最初画框和参数，连续生成沿用本地批次标识及 15 秒间隔', async () => {
  const scenario = generationScenario({ count: 2 });
  await scenario.generate();
  assert.equal(scenario.requests.length, 2);
  assert.equal(scenario.delays.reduce((sum, value) => sum + value, 0), 15_000);
  scenario.requests.forEach((request, index) => {
    assert.equal(request.positivePrompt, 'first frame');
    assert.equal(request.reference.data, 'retained');
    assert.equal(request.getLatestParams, undefined);
    assert.equal(request.batch_id, 'synthetic-batch-1');
    assert.equal(request.index, index);
    assert.equal(request.batch_size, 2);
    assert.equal(request.batchSize, 1);
  });
  assert.ok(scenario.deliveries.every((item) => item.pageId === 'page-one' && item.panelId === 'frame-one'));
  assert.equal(scenario.notices.at(-1)[0], 'received');
  assert.equal(scenario.comicFlightRef.current, null);
  assert.deepEqual(scenario.state(), { saved: 1, busy: false });
});

test('整页按可编辑顺序选框，待编辑器恢复后按各自批次数生成并归入项目画廊', async () => {
  const scenario = generationScenario({ panels: [
    { id: 'frame-one', layerId: 'visible' }, { id: 'locked', layerId: 'locked' },
    { id: 'frame-three', layerId: 'visible', task: { params: { request: { model: 'nai-diffusion-5-full', positivePrompt: 'third frame', seed: '75', batchSize: 2 } } } },
    { id: 'untouched', layerId: 'visible' },
  ] });
  await scenario.generate(true);
  assert.deepEqual(scenario.selections, ['frame-three', 'untouched']);
  assert.deepEqual(scenario.selectedAtDispatch, ['frame-one', 'frame-three', 'frame-three', 'untouched']);
  assert.deepEqual(scenario.requests.map((request) => request.positivePrompt), ['first frame', 'third frame', 'third frame', '']);
  assert.deepEqual(scenario.requests.map((request) => [request.batch_id, request.index, request.batch_size]), [
    ['synthetic-batch-1', 0, 1], ['synthetic-batch-2', 0, 2], ['synthetic-batch-2', 1, 2], ['synthetic-batch-3', 0, 1],
  ]);
  assert.ok(scenario.projectIds.every((id) => id === 'active-project'));
  assert.deepEqual(scenario.deliveries.map((item) => item.panelId), scenario.selectedAtDispatch);
  assert.equal(scenario.delays.reduce((sum, value) => sum + value, 0), 45_000);
  assert.equal(scenario.comicSequenceRef.current, null);
});

test('等新选框参数时停止或生成途中手动切框，都保留已派发结果并停止后续请求', async () => {
  for (const options of [{ stopOnSelect: true }, { stopAfterDispatch: true }]) {
    const scenario = generationScenario({ ...options, panels: [{ id: 'frame-one', layerId: 'visible' }, { id: 'frame-two', layerId: 'visible' }] });
    await scenario.generate(true);
    assert.deepEqual(scenario.deliveries.map((item) => item.panelId), ['frame-one']);
    assert.equal(scenario.requests.length, 1);
    assert.equal(scenario.comicSequenceRef.current, null);
    assert.equal(scenario.notices.at(-1)[0], 'painting.workspace.notifications.batchCancelled');
  }
});

test('AI整页流程占用生成期间不启动另一项画框生成', async () => {
  const scenario = generationScenario({ aiBusy: true });
  await scenario.generate();
  assert.equal(scenario.requests.length, 0);
});

test('磁盘保存失败仍保留已返回的图像，明确警告并停止后续生成', async () => {
  const scenario = generationScenario({ count: 3, saveError: 'LOCAL_IMAGE_SAVE_FAILED' });
  await scenario.generate();
  assert.equal(scenario.requests.length, 1);
  assert.equal(scenario.deliveries.length, 1);
  assert.deepEqual(scenario.notices.at(-1), ['librarySettings.saveFailed', 'warning', false]);
  assert.deepEqual(scenario.cancelled, ['synthetic-batch-1']);
  assert.equal(scenario.state().busy, false);
});

test('取消不丢失在途结果，失败不回填，两种情况都结束批次并允许后续操作', async () => {
  for (const options of [{ cancel: true }, { fail: true }]) {
    const scenario = generationScenario({ count: 3, ...options });
    await scenario.generate();
    assert.equal(scenario.requests.length, 1);
    assert.equal(scenario.deliveries.length, options.fail ? 0 : 1);
    assert.deepEqual(scenario.cancelled, ['synthetic-batch-1']);
    assert.equal(scenario.comicFlightRef.current, null);
    assert.equal(scenario.state().busy, false);
    assert.equal(scenario.notices.at(-1)[0], options.fail ? 'generation-failed' : 'painting.workspace.notifications.batchCancelled');
  }
});
