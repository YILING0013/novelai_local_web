import assert from 'node:assert/strict';
import test from 'node:test';
import { comicAIImagePlacement, applyComicAIImage, buildComicAISections } from './comicAI.mjs';
import { canRestoreComicPageSnapshot, createComicPage, fitPanelImage, panelBounds } from './comicDocument.mjs';
import { comicCanvasStatus, getComicDrawingUnits, hasComicArtwork, runComicProjectPage } from './comicProjectDrawing.mjs';

test('指定给项目页的画布按内容判断状态：成稿、分镜稿、手绘或空白画布', () => {
  const blank = createComicPage('portrait', 'grid-four');
  assert.equal(comicCanvasStatus(blank), 'drafted');
  const scripted = { ...blank, aiWorkflow: { plan: { sections: [] }, sections: {} } };
  assert.equal(comicCanvasStatus(scripted), 'scripted');
  assert.equal(hasComicArtwork(scripted), false);
  const wholePage = { ...scripted, aiWorkflow: { ...scripted.aiWorkflow, sections: { 0: { originalImage: { dataUrl: 'data:image/png;base64,AA==', width: 1, height: 1 } } } } };
  const panelArt = { ...scripted, projectDrawing: { units: { 's0/p1': { status: 'completed' }, 's0/p2': { status: 'pending' } } } };
  assert.deepEqual([comicCanvasStatus(wholePage), comicCanvasStatus(panelArt)], ['generated', 'generated']);
  assert.equal(hasComicArtwork({ ...scripted, projectDrawing: { units: { s0: { status: 'accepted' } } } }), false, '未完成的派单不算成稿');
});

function fixture(layout = 'portrait', template = 'blank') {
  let page = createComicPage(layout, template);
  const references = buildComicAISections(page)[0].referencePanels;
  const panels = [0, 1].map((index) => ({ id: references[index]?.id || 'p' + (index + 1), number: index + 1,
    summary: 'layout notes', imagePrompt: ['forest path, wide shot', 'river, close-up'][index],
    bounds: { x: 0, y: index * 0.5, width: 1, height: 0.5 } }));
  const plan = { version: 1, visualStyle: 'ink', summary: 'Travellers', characters: [{ id: 'c1', name: 'A', appearance: 'blue eyes' }],
    sections: [{ id: 0, width: layout === 'portrait' ? 832 : 1216, height: layout === 'portrait' ? 1216 : 832,
      globalPrompt: 'ink, comic, multiple views', negativePrompt: '', panels,
      instances: [{ id: 'i1', characterId: 'c1', panelId: panels[0].id, prompt: 'panel 1, black coat',
        negativePrompt: '', center: { x: 0.5, y: 0.25 } }], dialogues: [] }] };
  return { pageId: page.id, plan, revision: 1, imageModel: 'nai-diffusion-5-full', getPage: () => page,
    onUpdatePage: async (_id, update) => { page = update(page); } };
}

const blob = new Blob(['image'], { type: 'image/png' });
const result = { cachedBlob: blob, width: 832, height: 1216 };
class FileReaderFixture {
  readAsDataURL() { this.result = 'data:image/png;base64,aW1hZ2U='; this.onload(); }
}

test('逐格请求按场景过滤参考图、模型和整页布局，格内重算角色坐标', () => {
  const data = fixture();
  const args = { ...data, page: data.getPage(), imageModel: 'nai-diffusion-5-full-medium',
    referenceImages: [{ characterId: 'c1', data: 'a', type: 'character' }, { characterId: 'c2', data: 'b' }] };
  const [first, second] = getComicDrawingUnits({ ...args, mode: 'panels' });
  assert.equal(first.params.model, 'nai-diffusion-5-full');
  assert.equal(first.params.director_reference_images_cached.length, 1);
  assert.match(first.params.positivePrompt, /ink, forest path/);
  assert.doesNotMatch(first.params.positivePrompt, /multiple views|Panel 1|river/);
  assert.equal(first.params.characterControl.characterPrompts[0].center.y, 0.5);
  assert.doesNotMatch(first.params.characterControl.characterPrompts[0].prompt, /panel 1/);
  assert.equal(second.params.model, 'nai-diffusion-5-full-medium');
  assert.equal(second.params.director_reference_images_cached, undefined);
  assert.match(second.params.positivePrompt, /river/);
  assert.equal(buildComicAISections(args.page, 'rtl', { respectSingleFrame: true })[0].referencePanels.length, 1);
});

test('确实接单后只从原任务恢复；整页成图和校字保留原画框与手绘元素', async () => {
  const data = fixture('landscape');
  await data.onUpdatePage(data.pageId, (page) => ({ ...page, projectId: 'station' }));
  const original = structuredClone(data.getPage().panels);
  let submissions = 0;
  globalThis.FileReader = FileReaderFixture;
  try {
    data.generate = async (_params, { acceptedTask, onAccepted, onImageReady, comicProjectId }) => {
      assert.equal(comicProjectId, 'station');
      if (!acceptedTask) {
        submissions++;
        await onAccepted({ jobId: 'original-job', usedSeed: 42 });
        assert.equal(data.getPage().projectDrawing.units.s0.jobId, 'original-job');
        throw new Error('refresh');
      }
      assert.equal(acceptedTask.jobId, 'original-job');
      await onImageReady(result);
      return result;
    };
    await assert.rejects(runComicProjectPage(data), /refresh/);
    assert.equal((await runComicProjectPage(data)).status, 'completed');
    assert.equal((await runComicProjectPage(data)).status, 'completed');
    assert.equal(submissions, 1);
    const page = data.getPage();
    assert.deepEqual(page.panels[0], original[0]);
    const state = page.aiWorkflow.sections[0];
    assert.equal(state.originalImage.width, 832);
    const stroke = { id: 'user-stroke', points: [{ x: 50, y: 50 }], width: 3, layerId: page.panels.at(-1).layerId, order: 1, color: 'black' };
    const updated = applyComicAIImage({ ...page, strokes: [stroke] }, 0, state.originalImage, { taskId: state.taskId });
    assert.deepEqual(updated.panels[0], original[0]);
    assert.deepEqual(updated.strokes, [stroke]);
    assert.ok(updated.layers.some((layer) => layer.id === stroke.layerId));
    assert.equal(updated.panels.length, page.panels.length);
  } finally { delete globalThis.FileReader; }
});

test('逐格停止先保存返回原图，继续只画剩余格；已有图及其多边形保留', async () => {
  const data = fixture('portrait', 'two-vertical');
  const controller = new AbortController();
  const originalImage = { dataUrl: 'data:image/png;base64,YQ==', width: 30, height: 30, scale: 1, x: 1, y: 2 };
  await data.onUpdatePage(data.pageId, (page) => ({ ...page, panels: page.panels.map((p, index) => index ? p : { ...p, image: originalImage }) }));
  const firstFrame = structuredClone(data.getPage().panels[0]);
  globalThis.FileReader = FileReaderFixture;
  let calls = 0;
  const generate = async (_params, { onImageReady }) => { if (++calls === 1) controller.abort(); await onImageReady(result); return result; };
  try {
    const stopped = await runComicProjectPage({ ...data, mode: 'panels', signal: controller.signal, generate });
    assert.equal(stopped.status, 'stopped');
    assert.equal(Object.values(data.getPage().projectDrawing.units)[0].status, 'pending');
    const resumed = await runComicProjectPage({ ...data, mode: 'panels', generate });
    assert.deepEqual(resumed, { status: 'completed', completed: 2, total: 2 });
    assert.equal(calls, 2);
    assert.deepEqual(data.getPage().panels[0], firstFrame);
    assert.ok(data.getPage().panels[1].image);
    assert.deepEqual(data.getPage().panels[2].points, firstFrame.points);
  } finally { delete globalThis.FileReader; }
});

test('逐格竖图回填矮框保留上下边缘，已有手动铺满图和独立 AI 图层各自保留', async () => {
  const data = fixture('portrait', 'two-vertical');
  const rect = (x) => [{ x, y: 792.92 }, { x: x + 409, y: 792.92 }, { x: x + 409, y: 1248 }, { x, y: 1248 }];
  await data.onUpdatePage(data.pageId, (page) => ({ ...page, panels: page.panels.map((panel, i) => {
    const frame = { ...panel, points: rect(i ? 455 : 32) };
    return i ? frame : { ...frame, image: fitPanelImage(frame, { width: 832, height: 1216, dataUrl: 'manual' }) };
  }) }));
  const existing = data.getPage().panels[0];
  assert.ok(existing.image.y < 792.92);
  globalThis.FileReader = FileReaderFixture;
  try {
    const drawn = await runComicProjectPage({ ...data, mode: 'panels', generate: async (_params, { onImageReady }) => onImageReady(result) });
    assert.equal(drawn.completed, 2);
    const [manual, direct, overlay] = data.getPage().panels;
    assert.deepEqual(manual, existing);
    for (const panel of [direct, overlay]) {
      const { image } = panel, bounds = panelBounds(panel);
      assert.equal(image.y, bounds.y);
      assert.ok(image.x > bounds.x);
      assert.ok(Math.abs(image.x + image.width * image.scale / 2 - (bounds.x + bounds.width / 2)) < 1e-6);
      assert.ok(Math.abs(image.y + image.height * image.scale - (bounds.y + bounds.height)) < 1e-6);
    }
  } finally { delete globalThis.FileReader; }
});

test('回执未知时继续不重发；在途改框后原图存为待应用并保留新位置', async () => {
  const data = fixture();
  let calls = 0;
  globalThis.FileReader = FileReaderFixture;
  try {
    const generate = async (_params, { onImageReady }) => {
      if (++calls === 1) throw new Error('no receipt');
      await data.onUpdatePage(data.pageId, (page) => ({ ...page, width: page.width * 2 }));
      await onImageReady(result);
      return result;
    };
    await assert.rejects(runComicProjectPage({ ...data, generate }), /no receipt/);
    assert.equal((await runComicProjectPage({ ...data, generate })).status, 'pending');
    assert.equal(calls, 1);
    assert.equal((await runComicProjectPage({ ...data, generate, allowRedraw: true })).status, 'pending');
    assert.ok(data.getPage().projectDrawing.units.s0.originalImage);
    assert.equal(data.getPage().panels.length, 1);
    assert.equal((await runComicProjectPage({ ...data, generate, applyPending: true })).status, 'completed');
    assert.equal(calls, 2);
  } finally { delete globalThis.FileReader; }
});

test('两页通景使用一张横图和一次计数，逐格偏好不拆为两个请求', () => {
  const data = fixture('landscape');
  const [unit, ...other] = getComicDrawingUnits({ ...data, page: { ...data.getPage(), projectSpread: true }, mode: 'panels' });
  assert.equal(unit.panelId, null);
  assert.equal(other.length, 0);
  assert.ok(unit.params.width > unit.params.height);
});

test('逐格续画时前一格的成图不会把后一格人物吸到前格', () => {
  const data = fixture();
  const [section] = data.plan.sections;
  section.instances[0] = { ...section.instances[0], panelId: section.panels[1].id, center: { x: 0.5, y: 0.75 } };
  const page = data.getPage();
  const original = getComicDrawingUnits({ ...data, page, mode: 'panels' });
  const firstArt = { ...page.panels[0], id: 'render-1', comicAIRole: 'panel-image', points: original[0].points };
  const resumed = getComicDrawingUnits({ ...data, page: { ...page, panels: [...page.panels, firstArt] }, mode: 'panels' });
  assert.deepEqual(resumed[1].params.characterControl, original[1].params.characterControl);
});

test('只取原单无需当前模型或参考图资格，也不会开始从未发送的下一格', async () => {
  const data = fixture();
  globalThis.FileReader = FileReaderFixture;
  let submitted = 0, recovered = 0;
  const generate = async (params, { acceptedTask, onAccepted, onImageReady }) => {
    if (!acceptedTask) {
      submitted++;
      await onAccepted({ jobId: 'queued-original' });
      throw new Error('offline');
    }
    recovered++;
    assert.equal(params.model, 'nai-diffusion-5-full');
    assert.equal(acceptedTask.jobId, 'queued-original');
    await onImageReady(result);
  };
  try {
    await assert.rejects(runComicProjectPage({ ...data, mode: 'panels', generate }), /offline/);
    const options = { ...data, mode: 'panels', imageModel: 'unavailable', referenceImages: Array(13).fill({ data: 'x' }),
      recoverOnly: true, generate };
    const progress = await runComicProjectPage(options);
    assert.deepEqual(progress, { status: 'pending', completed: 1, total: 2 });
    assert.deepEqual(await runComicProjectPage(options), progress);
    assert.equal(submitted, 1);
    assert.equal(recovered, 1);
  } finally { delete globalThis.FileReader; }
});

test('出图前的撤销、拖拽和在途快照不能盖掉回执或原图；出图后的手改仍可撤销', async () => {
  const data = fixture();
  const beforeDrag = data.getPage();
  await data.onUpdatePage(data.pageId, (page) => ({ ...page, title: '手改中的画稿' }));
  assert.ok(canRestoreComicPageSnapshot(data.getPage(), beforeDrag));
  const save = data.onUpdatePage;
  const writes = [];
  data.onUpdatePage = async (id, update, options) => {
    await save(id, update);
    const unit = data.getPage().projectDrawing.units.s0;
    if (unit) writes.push([unit.status, options?.resultTaskId, unit.taskId]);
  };
  let acceptedPage;
  globalThis.FileReader = FileReaderFixture;
  try {
    const generate = async (_params, { onAccepted, onImageReady }) => {
      await onAccepted({ jobId: 'paid' });
      acceptedPage = data.getPage();
      assert.equal(canRestoreComicPageSnapshot(acceptedPage, beforeDrag), false);
      await onImageReady(result);
      assert.equal(canRestoreComicPageSnapshot(data.getPage(), acceptedPage), false);
    };
    await runComicProjectPage({ ...data, generate });
    const finished = data.getPage();
    assert.equal(canRestoreComicPageSnapshot(finished, beforeDrag), false);
    assert.ok(canRestoreComicPageSnapshot({ ...finished, title: '新的标题', storageRevision: 10 }, finished));
    assert.equal(finished.projectDrawing.units.s0.jobId, 'paid');
    assert.deepEqual(writes.map(([status]) => status), ['submitting','accepted','pending','completed']);
    assert.equal(writes[0][1], undefined);
    assert.ok(writes.slice(1).every(([, owner, taskId]) => owner === taskId));
  } finally { delete globalThis.FileReader; }
});

test('既有双区布局各自保留 OCR 原图，修改一区文字后续作不重画另一区', async () => {
  const data = fixture('spreadLandscape');
  const [first] = data.plan.sections;
  data.plan.sections.push({ ...structuredClone(first), id: 1 });
  let calls = 0;
  globalThis.FileReader = FileReaderFixture;
  const generate = async (_params, { onAccepted, onImageReady }) => {
    await onAccepted({ jobId: 'job-' + ++calls });
    await onImageReady(result);
  };
  try {
    assert.deepEqual(await runComicProjectPage({ ...data, generate }), { status: 'completed', completed: 2, total: 2 });
    const page = data.getPage();
    const [a, b] = Object.values(page.aiWorkflow.sections);
    assert.ok(a.originalImage && b.originalImage);
    assert.notEqual(a.taskId, b.taskId);
    const right = page.panels.filter((p) => p.section === 1);
    await data.onUpdatePage(data.pageId, (current) => applyComicAIImage(current, 0, a.originalImage, {
      taskId: a.taskId, textElements: [{ id: 'corrected', text: '改稿', kind: 'text', mask: [], width: 10, height: 10,
        x: 50, y: 50, rotation: 0, skewX: 0, skewY: 0 }],
    }));
    assert.deepEqual(data.getPage().panels.filter((p) => p.section === 1), right);
    assert.equal(data.getPage().elements.at(-1).text, '改稿');
    assert.equal(data.getPage().projectDrawing.expectedUnits, 2);
    assert.equal((await runComicProjectPage({ ...data, generate })).status, 'completed');
    assert.equal(calls, 2);
  } finally { delete globalThis.FileReader; }
});

test('破框页按整页报价和派图，出血原图贴到指定纸边，普通逐格制作保持原格数', () => {
  const { getPage, plan } = fixture('portrait', 'two-vertical');
  const page = getPage();
  const quote = () => getComicDrawingUnits({ page, plan, mode: 'panels' });
  assert.equal(quote().length, 2);
  const effect = { kind: 'breakout', panelId: plan.sections[0].panels[0].id, edge: 'right', subject: 'red paper plane' };
  plan.sections[0].frameEffect = effect;
  assert.deepEqual(quote().map((unit) => unit.panelId), [null]);
  const art = { width: 400, height: 1000 };
  const canvas = { ...page, aiWorkflow: { plan } };
  effect.kind = 'bleed';
  const placed = comicAIImagePlacement(canvas, 0, art);
  assert.equal(placed.x + placed.width * placed.scale, canvas.width);
  effect.kind = 'breakout';
  const inset = comicAIImagePlacement(canvas, 0, art);
  assert.ok(inset.x + inset.width * inset.scale < canvas.width);
});
