import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileComicSkills, COMIC_SKILLS_OUTPUT } from '../../../../scripts/build-comic-skills.mjs';
import { buildComicAIParams } from './comicAI.mjs';
import { addComicProjectMessage, applyComicProjectChanges, chatWithComicProject, COMIC_PROJECT_SCHEMAS, COMIC_PROJECT_STAGES, comicProjectProgress, compileComicPageScript, createComicProject, insertComicProjectPage, planComicChapterPages, planNewComicProject, scriptComicProjectPage } from './comicProjectPlanner.mjs';

// 按步骤返回预设结果的文字模型替身，同时记录每次请求，便于检查模型选择与输入。
function fakeClient(replies) {
  const requests = [];
  return {
    requests,
    async request(path, { body }) {
      assert.equal(path, '/comic/complete');
      const stage = Object.entries(COMIC_PROJECT_STAGES).find(([, definition]) => definition.system === body.system)[0];
      requests.push({ stage, ...body });
      const reply = replies[stage];
      return { result: typeof reply === 'function' ? reply(body.input) : reply };
    },
  };
}

const cast = {
  characters: [
    { id: 'c1', name: '小遥', role: '主角', personality: '嘴硬', want: '', need: '', flaw: '', arc: '', appearance: 'girl, long hair, black hair, red eyes', signature: '',
      outfits: [{ id: 'o1', name: '校服', tags: 'school uniform, navy pleated skirt' }, { id: 'o1', name: '重复', tags: 'pajamas' }], defaultOutfitId: 'missing',
      relationships: [{ targetId: 'c2', relation: '同学', tension: '' }, { targetId: 'nobody', relation: '?', tension: '' }] },
    { id: 'c1', name: '阿树', role: '伙伴', personality: '', want: '', need: '', flaw: '', arc: '', appearance: 'boy, short hair, brown hair', signature: '', outfits: [], defaultOutfitId: null, relationships: [] },
  ],
  items: [{ id: 'i1', kind: 'item', name: '透明伞', description: '', tags: 'transparent vinyl umbrella' }, { id: '', kind: 'weird', name: '校门', description: '', tags: 'school gate' }],
};
const page = (beat, extra = {}) => ({ beat, purpose: '起', layout: 'standard', panelCount: 2, location: '校门', time: '雨天', cast: [{ characterId: 'c1', outfitId: 'o1', stateTags: 'wet hair' }, { characterId: 'ghost', outfitId: null, stateTags: '' }], hook: '脚步声', dialogue: '', lettering: [], ...extra });

test('漫画技能 JSON 与 .claude/skills 源文件保持一致', () => {
  assert.deepEqual(JSON.parse(readFileSync(COMIC_SKILLS_OUTPUT, 'utf8')), compileComicSkills(), '修改技能后请运行 npm run build:comic-skills');
  for (const stage of Object.values(COMIC_PROJECT_STAGES)) assert.match(stage.system, /<skill name="comic-storyboard">/);
  assert.match(COMIC_PROJECT_STAGES.script.system, /<reference skill="novelai-prompt" file="references\/comic-pages\.md">/);
});

test('结构化输出的每个对象都列出全部字段并禁止额外字段', () => {
  const visit = (schema) => {
    if (schema?.type === 'object' || (Array.isArray(schema?.type) && schema.type.includes('object'))) {
      assert.deepEqual(schema.required, Object.keys(schema.properties));
      assert.equal(schema.additionalProperties, false);
      Object.values(schema.properties).forEach(visit);
    }
    if (schema?.items) visit(schema.items);
  };
  Object.values(COMIC_PROJECT_SCHEMAS).forEach(visit);
});

test('立项依次完成设定、角色卡、大纲和第一章页面，并逐步交给调用方保存', async () => {
  const client = fakeClient({
    setup: { inputType: 'story', title: '雨宿り', logline: '一句话', premise: '梗概', genre: '校园', tone: '青涩', theme: '和解', visualStyle: '0.6::artist:example::, monochrome', negativePrompt: 'lowres',
      world: '现代', dialogueLanguage: 'ja', readingDirection: 'rtl', structure: 'kishotenketsu', chapterCount: 50, pagesPerChapter: 4, reply: '做成一章四页。' },
    cast,
    outline: { synopsis: '完整梗概', acts: [{ id: 'a1', title: '起', summary: '' }], chapters: [{ title: '第一章', summary: 's', goal: '', conflict: '', turn: '', hook: '', pageCount: 4, actId: 'a1', characterIds: ['c1', 'ghost'] }, { title: '第二章', summary: '', goal: '', conflict: '', turn: '', hook: '', pageCount: 0, actId: 'x', characterIds: [] }], foreshadowing: [], reply: '' },
    pages: (input) => ({ moments: ['远处的校门', '屋檐下的女孩', '伞尖探出门', '少年伸手', '两人握住伞柄', '女孩抬头', '两人同撑一把伞'], chapterSummary: '更新后的概要', reply: '拆成两页。', pages: [page(`${input.chapter.title}-1`, { panelCount: 6 }), page('第二页', { layout: 'splash', panelCount: 1 })] }),
  });
  const steps = [];
  const project = await planNewComicProject(client, createComicProject({ source: '雨天放学', writingLanguage: 'zh' }), { onStep: (next, step) => steps.push([step, next.updatedAt >= next.createdAt]) });
  assert.deepEqual(steps.map(([step]) => step), ['setup', 'cast', 'outline', 'pages']);
  assert.deepEqual(client.requests.map(({ stage, modelField }) => [stage, modelField]), [['setup', 'storyModel'], ['cast', 'extractModel'], ['outline', 'storyModel'], ['pages', 'storyModel']]);
  assert.equal(project.visualStyle, '0.6::artist:example::, monochrome');
  assert.equal(project.chapterCount, 12, '章节数限制在合理范围');
  assert.deepEqual([project.language, project.readingDirection], ['ja', 'rtl']);
  // 重复编号自动换新，关系只保留存在的人物，默认服装指向有效服装。
  assert.deepEqual(project.characters.map(({ id }) => id), ['c1', 'c2']);
  assert.deepEqual(project.characters[0].outfits.map(({ id }) => id), ['o1', 'o2']);
  assert.equal(project.characters[0].defaultOutfitId, 'o1');
  assert.deepEqual(project.characters[0].relationships.map(({ targetId }) => targetId), ['c2']);
  assert.deepEqual(project.items.map(({ id, kind }) => [id, kind]), [['i1', 'item'], ['i2', 'item']]);
  assert.deepEqual(project.chapters.map(({ id, characterIds, actId, pageCount }) => [id, characterIds, actId, pageCount]), [['ch1', ['c1'], 'a1', 2], ['ch2', [], null, 1]]);
  assert.deepEqual(project.pages.map(({ id, chapterId, layout, panelCount, status }) => [id, chapterId, layout, panelCount, status]), [['pg1', 'ch1', 'standard', 6, 'planned'], ['pg2', 'ch1', 'splash', 1, 'planned']]);
  assert.deepEqual(project.pages[0].cast, [{ characterId: 'c1', outfitId: 'o1', stateTags: 'wet hair' }]);
  assert.equal(project.chapters[0].summary, '更新后的概要');
  assert.deepEqual(project.messages.map(({ text }) => text), ['做成一章四页。', '拆成两页。']);
  const progress = comicProjectProgress(project);
  assert.deepEqual([progress.plannedPages, progress.estimatedPages, progress.nextPage.id, progress.nextChapter.id], [2, 3, 'pg1', 'ch2']);
});

function sampleProject() {
  const project = createComicProject({ source: 'x', writingLanguage: 'zh' });
  return { ...project, title: '雨宿り', visualStyle: 'artist:example, monochrome', negativePrompt: 'lowres',
    characters: [
      { id: 'c1', name: '小遥', role: '', personality: '', want: '', need: '', flaw: '', arc: '', appearance: 'girl, long hair, black hair', signature: '', outfits: [{ id: 'o1', name: '校服', tags: 'school uniform' }, { id: 'o2', name: '睡衣', tags: 'pajamas' }], defaultOutfitId: 'o1', relationships: [{ targetId: 'c2', relation: '同学', tension: '' }] },
      { id: 'c2', name: '阿树', role: '', personality: '', want: '', need: '', flaw: '', arc: '', appearance: 'boy, brown hair', signature: '', outfits: [], defaultOutfitId: null, relationships: [] },
    ],
    chapters: [{ id: 'ch1', title: '一', summary: '', goal: '', conflict: '', turn: '', hook: '', pageCount: 3, actId: null, characterIds: [] }, { id: 'ch2', title: '二', summary: '', goal: '', conflict: '', turn: '', hook: '', pageCount: 2, actId: null, characterIds: [] }],
    pages: [
      { id: 'pg1', chapterId: 'ch1', beat: '一', layout: 'standard', panelCount: 3, cast: [{ characterId: 'c1', outfitId: 'o2', stateTags: 'wet hair' }, { characterId: 'c2', outfitId: null, stateTags: '' }], panelBeats: [], hook: '', status: 'generated', comicPageId: 'canvas-1', scriptSummary: '' },
      { id: 'pg2', chapterId: 'ch1', beat: '二', layout: 'standard', panelCount: 3, cast: [{ characterId: 'c2', outfitId: null, stateTags: '' }], panelBeats: [], hook: '', status: 'planned', comicPageId: null, scriptSummary: '' },
      { id: 'pg3', chapterId: 'ch1', beat: '三', layout: 'standard', panelCount: 3, cast: [], panelBeats: [], hook: '', status: 'planned', comicPageId: null, scriptSummary: '' },
      { id: 'pg4', chapterId: 'ch2', beat: '四', layout: 'standard', panelCount: 3, cast: [], panelBeats: [], hook: '', status: 'planned', comicPageId: null, scriptSummary: '' },
    ] };
}

test('分镜编译逐字拼入角色卡外观、本页服装和临时状态，局部出场不补完整外观', async () => {
  const project = sampleProject();
  project.pages[0].panelCount = 2;
  project.pages[1].panelBeats = ['伞尖停在门边'];
  const draft = { summary: '第一页', sections: [{ layout: '2 panels, reading order left to right', scene: '1girl, 1boy, rain', negativePrompt: 'extra panels',
    panels: [
      { position: 'top', shot: 'wide shot', description: 'the black-haired girl waits', bounds: { x: 0, y: 0, width: 1, height: 0.4 },
        instances: [{ characterId: 'c1', visibility: 'full', prompt: 'standing, sad', negativePrompt: 'brown hair', center: { x: 2, y: 0.2 } }],
        dialogues: [{ text: '……才不急呢。', speakerId: 'c1', type: 'speech', direction: 'horizontal' }, { text: 'ザッ', speakerId: 'c1', type: 'sfx', direction: 'horizontal' }] },
      { position: 'bottom', shot: 'close-up', description: 'a hand holds an umbrella', bounds: { x: 0, y: 0.4, width: 1.5, height: 0.6 },
        instances: [{ characterId: 'c2', visibility: 'partial', prompt: 'hand focus, holding umbrella', negativePrompt: '', center: { x: 0.5, y: 0.7 } }, { characterId: 'ghost', visibility: 'full', prompt: '', negativePrompt: '', center: { x: 0.5, y: 0.7 } }], dialogues: [] },
    ] }] };
  const client = fakeClient({ script: draft });
  const sections = [{ id: 0, width: 832, height: 1216, referencePanels: [] }];
  const { plan, summary } = await scriptComicProjectPage(client, project, 'pg1', sections, { imageModel: 'nai-diffusion-5-curated' });
  assert.equal(summary, '第一页');
  const input = client.requests[0].input;
  assert.equal(input.textLimit, 374);
  assert.deepEqual([input.page.number, input.nextPage.beat, input.nextPage.firstPanelBeat, input.previousPage], [1, '二', '伞尖停在门边', null]);
  assert.deepEqual(input.characters.map(({ id, outfit }) => [id, outfit?.tags ?? null]), [['c1', 'pajamas'], ['c2', null]]);
  const section = plan.sections[0];
  assert.equal(section.globalPrompt, 'artist:example, monochrome, 2 panels, reading order left to right, 1girl, 1boy, rain');
  assert.equal(section.negativePrompt, 'lowres, extra panels');
  assert.equal(section.instances[0].prompt, 'girl, long hair, black hair, pajamas, wet hair, in panel 1 (upper center area), standing, sad');
  assert.deepEqual(section.instances[0].center, { x: 1, y: 0.2 });
  assert.equal(section.instances[0].negativePrompt, 'brown hair');
  assert.equal(section.instances[1].prompt, 'in panel 2 (lower center area), hand focus, holding umbrella');
  assert.equal(section.instances.length, 2, '不认识的人物且没有提示词时丢弃');
  assert.equal(section.panels[1].bounds.width, 1, '超出画面的格子收回画面内');
  assert.deepEqual(section.dialogues.map(({ speakerId, type }) => [speakerId, type]), [['c1', 'speech'], [null, 'sfx']]);
  assert.deepEqual(plan.characters.map(({ id, appearance }) => [id, appearance]), [['c1', 'girl, long hair, black hair, pajamas, wet hair'], ['c2', 'boy, brown hair']]);
  const params = buildComicAIParams(section, { characters: plan.characters, model: 'nai-diffusion-5-curated' });
  assert.match(params.positivePrompt, /Panel 1, upper center area: wide shot, the black-haired girl waits/);
  assert.equal(params.positivePrompt.split('\nText: ')[1], '……才不急呢。\n\nザッ');
  assert.match(params.characterControl.characterPrompts[0].prompt, /^girl, long hair, black hair, pajamas, wet hair, in panel 1/);
});

test('画布上已有分格时沿用其数量与位置，格数不符直接报错', () => {
  const project = sampleProject();
  const referencePanels = [{ id: 'frame-a', number: 1, center: { x: 0.75, y: 0.25 }, width: 0.5, height: 0.5 }, { id: 'frame-b', number: 2, center: { x: 0.5, y: 0.75 }, width: 1, height: 0.5 }];
  const panel = (prompt) => ({ position: '', shot: '', description: prompt, bounds: { x: 0, y: 0, width: 0.1, height: 0.1 }, instances: [], dialogues: [] });
  const plan = compileComicPageScript({ summary: '', sections: [{ layout: '', scene: '', negativePrompt: '', panels: [panel('a'), panel('b')] }] },
    { project, page: project.pages[1], sections: [{ id: 0, width: 832, height: 1216, referencePanels }] });
  assert.deepEqual(plan.sections[0].panels.map(({ id, bounds }) => [id, bounds]), [['frame-a', { x: 0.5, y: 0, width: 0.5, height: 0.5 }], ['frame-b', { x: 0, y: 0.5, width: 1, height: 0.5 }]]);
  assert.throws(() => compileComicPageScript({ summary: '', sections: [{ layout: '', scene: '', negativePrompt: '', panels: [panel('a')] }] },
    { project, page: project.pages[1], sections: [{ id: 0, width: 832, height: 1216, referencePanels }] }), /Panel count/);
});

test('重新拆页只替换本章尚未制作的页面，其他章节和顺序保持不变', async () => {
  const project = sampleProject();
  const client = fakeClient({ pages: { moments: ['a', 'b', 'c', 'd', 'e', 'f'], chapterSummary: '', reply: '已调整。', pages: [page('新二'), page('新三'), page('新增')] } });
  const next = await planComicChapterPages(client, project, 'ch1', { fromPage: 1, instruction: '加快节奏' });
  const input = client.requests[0].input;
  assert.equal(input.fromPage, 2, '已制作的第 1 页之前不能重排');
  assert.deepEqual(input.keptPages.map(({ id }) => id), ['pg1']);
  assert.equal(input.instruction, '加快节奏');
  assert.deepEqual(next.pages.map(({ id, beat }) => [id, beat]), [['pg1', '一'], ['pg5', '新二'], ['pg6', '新三'], ['pg7', '新增'], ['pg4', '四']]);
  assert.equal(next.chapters[0].pageCount, 4);
  assert.equal(next.messages.at(-1).text, '已调整。');
});

test('用户已建画布（手绘分镜）的页面在重新拆页时保留，只重排它之后的页面', async () => {
  const project = sampleProject();
  project.pages[1] = { ...project.pages[1], status: 'drafted', comicPageId: 'hand-drawn' };
  const client = fakeClient({ pages: { moments: ['a', 'b'], chapterSummary: '', reply: '', pages: [page('新三')] } });
  const next = await planComicChapterPages(client, project, 'ch1', { fromPage: 1 });
  assert.equal(client.requests[0].input.fromPage, 3);
  assert.deepEqual(next.pages.map(({ id, comicPageId }) => [id, comicPageId]), [['pg1', 'canvas-1'], ['pg2', 'hand-drawn'], ['pg5', null], ['pg4', null]]);
  const patched = applyComicProjectChanges(next, { pages: [{ id: 'pg2', beat: '改过的节拍', layout: null, panelCount: null, hook: null, panelBeats: null }] }).project;
  assert.equal(patched.pages[1].beat, '改过的节拍', '已建画布但未编排的页面仍可修改节拍');
});

test('先选画面再分页：纠正遗漏的格数后，按原顺序保留全部动作和页内台词', async () => {
  const project = sampleProject();
  project.pages[0].panelBeats = ['女孩站在街对面'];
  const moments = ['女孩站在柜台前', '店主的手指拨开两张钞票', '钞票在柜台上', '摊开的信纸上是地图', '女孩的指尖把钱推回给店主'];
  const line = { panel: 3, text: '够了。', type: 'speech', speakerId: 'c1', direction: 'horizontal' };
  const client = fakeClient({ pages: (input) => input.previousMoments
    ? { moments, pages: [page('谈价', { panelCount: 3, lettering: [line] }), page('拒绝')] }
    : { moments, pages: [page('谈价'), page('拒绝')] } });
  const next = await planComicChapterPages(client, project, 'ch1');
  assert.deepEqual(client.requests[1].input.previousMoments, moments);
  assert.equal(client.requests[1].input.keptPages[0].lastPanelBeat, '女孩站在街对面');
  const [, first, second] = next.pages;
  assert.deepEqual([first.panelBeats, second.panelBeats], [moments.slice(0, 3), moments.slice(3)]);
  assert.deepEqual(first.lettering, [line]);
  assert.equal(next.pages[0], project.pages[0]);
});

test('重排旧的一页作品时只传旧情节和台词，允许按剧情扩页，也传递用户手填的页数', async () => {
  const project = sampleProject();
  project.pages = [{ ...project.pages[1], beat: '交货并验收', panelBeats: ['递箱、开箱、拒收'], lettering: [{ panel: 1, text: '里面是什么？', speakerId: 'c2', type: 'speech' }] }];
  project.pagesPerChapter = 1;
  project.chapters[0].pageCount = 1;
  const client = fakeClient({ pages: { moments: ['柜前递箱', '手指挑开箱盖', '裂开的杯柄', '顾客推回箱子'], pages: [page('交货'), page('验收')] } });
  const next = await planComicChapterPages(client, project, 'ch1');
  const { input } = client.requests[0];
  assert.equal(input.previousStory, '交货并验收');
  assert.deepEqual(input.previousLines, [{ text: '里面是什么？', type: 'speech', speakerId: 'c2' }]);
  assert.doesNotMatch(JSON.stringify(input), /递箱、开箱、拒收|"pagesPerChapter"|"pageCount"|"plannedPages"/);
  assert.equal(next.chapters[0].pageCount, 2);
  project.chapters[0].preferredPageCount = 2;
  await planComicChapterPages(client, project, 'ch1');
  assert.equal(client.requests[1].input.chapter.preferredPageCount, 2);
});

test('两次拆页仍把台词放到不存在的格时，报告失败并保留原规划', async () => {
  const project = sampleProject();
  const client = fakeClient({ pages: { moments: ['远处', '近处'], pages: [page('来到门前', { lettering: [{ panel: 3, text: '到了。' }] })] } });
  await assert.rejects(planComicChapterPages(client, project, 'ch1'), /拆页未能/);
  assert.equal(client.requests.length, 2);
  assert.deepEqual(project.pages.map(({ id }) => id), ['pg1', 'pg2', 'pg3', 'pg4']);
});

test('手动插页放在当前页之后、同一章内，没有章节时建立第一章', () => {
  const { project, pageId } = insertComicProjectPage(sampleProject(), 'pg2');
  assert.deepEqual(project.pages.map(({ id, chapterId }) => [id, chapterId]), [['pg1', 'ch1'], ['pg2', 'ch1'], [pageId, 'ch1'], ['pg3', 'ch1'], ['pg4', 'ch2']]);
  assert.equal(pageId, 'pg5');
  assert.deepEqual([project.currentPageId, project.chapters[0].pageCount], ['pg5', 4]);
  assert.deepEqual(project.pages[2], { ...project.pages[2], status: 'planned', comicPageId: null, beat: '', layout: 'standard', panelCount: 4, cast: [] });
  const empty = insertComicProjectPage(createComicProject({ source: 'x', writingLanguage: 'zh' }), null);
  assert.deepEqual(empty.project.chapters.map(({ id, title }) => [id, title]), [['ch1', '第一章']]);
  assert.deepEqual(empty.project.pages.map(({ id, chapterId }) => [id, chapterId]), [['pg1', 'ch1']]);
});

test('对话修改只改尚未制作的页面，删除人物同步清理关系和出场，并返回后续任务', async () => {
  const project = addComicProjectMessage(sampleProject(), 'user', '删掉阿树，第二页改成特写');
  const client = fakeClient({ chat: {
    reply: '已删除阿树。', project: { title: null, logline: '新的一句话', premise: null, genre: null, tone: null, theme: null, visualStyle: null, negativePrompt: null, world: null, synopsis: null },
    characters: [], removeCharacterIds: ['c2'], items: [{ id: 'i9', kind: 'location', name: '天台', description: '', tags: 'rooftop' }], removeItemIds: [],
    chapters: [{ id: null, title: '番外', summary: '', goal: '', conflict: '', turn: '', hook: '', pageCount: 2, actId: null, characterIds: ['c2'] }], removeChapterIds: ['ch1'],
    pages: [{ id: 'pg1', beat: '不应修改', layout: null, panelCount: null, hook: null, panelBeats: null }, { id: 'pg2', beat: '特写', layout: 'splash', panelCount: 4, hook: null, panelBeats: null }],
    replan: [{ chapterId: 'ch2', fromPage: 0, instruction: '更紧凑' }], makePageIds: ['pg2', 'nope'], makeInstruction: '强调雨',
  } });
  const { project: changed, reply, followUps } = await chatWithComicProject(client, project, '删掉阿树，第二页改成特写');
  assert.equal(reply, '已删除阿树。');
  assert.deepEqual(client.requests[0].input.recentMessages, [], '本条消息单独传入，不重复出现在历史里');
  assert.equal(changed.logline, '新的一句话');
  assert.deepEqual(changed.characters.map(({ id, relationships }) => [id, relationships]), [['c1', []]]);
  assert.deepEqual(changed.items.map(({ id }) => id), ['i9']);
  assert.deepEqual(changed.chapters.map(({ id, title, characterIds }) => [id, title, characterIds]), [['ch1', '一', []], ['ch2', '二', []], ['ch3', '番外', []]], '有已制作页面的章节不能删除');
  assert.equal(changed.pages[0].beat, '一');
  assert.deepEqual(changed.pages[0].cast.map(({ characterId }) => characterId), ['c1']);
  assert.deepEqual([changed.pages[1].beat, changed.pages[1].layout, changed.pages[1].panelCount, changed.pages[1].cast], ['特写', 'splash', 1, []]);
  assert.deepEqual(followUps, [{ kind: 'replan', chapterId: 'ch2', fromPage: 1, instruction: '更紧凑' }, { kind: 'make', pageId: 'pg2', instruction: '强调雨' }]);
});


test('首格漏写的旁白按页纲进入 Text，物件独立定位，明确无字时清空画内文字', () => {
  const project = sampleProject();
  const sections = [{ id: 0, width: 832, height: 1216, referencePanels: [] }];
  const page = { ...project.pages[0], lettering: [{ panel: 1, text: '停电的第三晚。', speakerId: null, type: 'narration', direction: 'horizontal' }] };
  const panel = { position: 'top', shot: 'close-up', description: 'a key under the door', bounds: { x: 0, y: 0, width: 1, height: 0.6 },
    outline: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 0.4 }, { x: 0, y: 0.6 }], dialogues: [],
    instances: [{ characterId: null, prompt: 'brass key', center: { x: 0.7, y: 0.35 } }] };
  const draft = { sections: [{ layout: 'diagonal gutter', scene: 'dark hallway', panels: [panel] }] };
  const plan = compileComicPageScript(draft, { project, page, sections });
  const params = buildComicAIParams(plan.sections[0]);
  assert.match(params.positivePrompt, /narrator box/);
  assert.equal(params.positivePrompt.split('\nText: ')[1], '停电的第三晚。');
  assert.deepEqual(params.characterControl.v4_prompt_char_captions[0].centers, [{ x: 0.7, y: 0.35 }]);
  assert.match(params.characterControl.v4_prompt_char_captions[0].char_caption, /brass key/);
  assert.deepEqual(plan.sections[0].panels[0].points, panel.outline);
  const silent = compileComicPageScript(draft, { project: { ...project, letteringMode: 'silent' }, page, sections });
  assert.doesNotMatch(buildComicAIParams(silent.sections[0]).positivePrompt, /Text:|narrator box/);
});

test('自由页首两格缺字时只重试分镜，显式静默故事不触发补字', async () => {
  const project = { ...sampleProject(), letteringMode: 'natural' };
  project.pages[0].panelCount = 1;
  const panel = { description: 'an empty hall', bounds: { x: 0, y: 0, width: 1, height: 1 }, instances: [], dialogues: [] };
  const draft = { sections: [{ layout: 'single panel', panels: [panel] }] };
  const client = fakeClient({ script: (input) => input.previousDraft ? { revisedLettering: true, sections: [{ panels: [{ ...panel, dialogues: [
    { text: '打烊了。', type: 'narration', direction: 'horizontal', speakerId: null },
  ] }] }] } : draft });
  const sections = [{ id: 0, width: 832, height: 1216, referencePanels: [] }];
  const options = { imageModel: 'nai-diffusion-5-full' };
  const { plan } = await scriptComicProjectPage(client, project, 'pg1', sections, options);
  assert.equal(plan.sections[0].dialogues[0].text, '打烊了。');
  assert.equal(client.requests.length, 2);
  await scriptComicProjectPage(client, { ...project, letteringMode: 'silent' }, 'pg1', sections, options);
  assert.equal(client.requests.length, 3);
});

test('单区自由页格数不足和开场缺字合并重排一次，仍少格时拒绝生成', async () => {
  const project = { ...sampleProject(), letteringMode: 'natural' };
  project.pages[0].panelBeats = ['男孩的手撑在柜台上', '店主的手指点着钞票', '钞票摊在柜台上'];
  const first = { sections: [{ panels: [{ description: 'The boy leans on the counter.', dialogues: [] }] }] };
  const client = fakeClient({ script: (input) => input.previousDraft ? { sections: [{ panels: [
    { description: 'The boy leans on the counter.', dialogues: [{ text: '这够吗？', type: 'speech', speakerId: 'c1' }] },
    { description: 'The owner counts the notes.' }, { description: 'Three notes lie on the counter.' },
  ] }] } : first });
  const sections = [{ id: 0, width: 832, height: 1216, referencePanels: [] }];
  const options = { imageModel: 'nai-diffusion-5-full' };
  const { plan } = await scriptComicProjectPage(client, project, 'pg1', sections, options);
  assert.equal(client.requests.length, 2);
  assert.deepEqual(client.requests[1].input.page.panelBeats, project.pages[0].panelBeats);
  assert.equal(plan.sections[0].panels.length, 3);
  assert.equal(plan.sections[0].dialogues[0].text, '这够吗？');
  const stillShort = fakeClient({ script: first });
  await assert.rejects(scriptComicProjectPage(stillShort, project, 'pg1', sections, options), /本页计划 3 格/);
  assert.equal(stillShort.requests.length, 2);
});

test('计划格数服从手绘画框，双区按整页分配，同页不重复套用格数', async () => {
  const project = sampleProject();
  project.pages[0].panelBeats = ['女孩的手握住伞柄'];
  const section = { id: 0, width: 832, height: 1216, referencePanels: [] };
  const panel = { description: 'A folded umbrella rests by the door.' };
  const options = { imageModel: 'nai-diffusion-5-full' };
  const fixed = fakeClient({ script: { sections: [{ panels: [panel] }] } });
  const drawn = { ...section,
    referencePanels: [{ id: 'drawn', number: 1, center: { x: 0.5, y: 0.5 }, width: 1, height: 1 }],
  };
  const { plan } = await scriptComicProjectPage(fixed, project, 'pg2', [drawn], options);
  assert.equal(plan.sections[0].panels[0].id, 'drawn');
  assert.equal(fixed.requests.length, 1);
  assert.equal(fixed.requests[0].input.previousPage.lastPanelBeat, '女孩的手握住伞柄');
  const twoSections = [section, { ...section, id: 1 }];
  const shortDraft = { sections: [{ panels: [panel] }, { panels: [panel] }] };
  const repaired = { sections: [{ panels: [panel] }, { panels: [
    { ...panel, dialogues: [{ text: '雨停了。', type: 'narration' }] }, panel,
  ] }] };
  const freeCanvas = fakeClient({ script: (input) => input.previousDraft ? repaired : shortDraft });
  const result = await scriptComicProjectPage(freeCanvas, { ...project, letteringMode: 'natural' }, 'pg1', twoSections, options);
  assert.deepEqual(result.plan.sections.map((item) => item.panels.length), [1, 2]);
  assert.equal(freeCanvas.requests.length, 2, '两区合计少一格时重试，跨区第二格的旁白计入自然开场');
  const mixed = fakeClient({ script: shortDraft });
  const mixedResult = await scriptComicProjectPage(mixed, project, 'pg2', [drawn, twoSections[1]], options);
  assert.deepEqual(mixedResult.plan.sections.map((item) => item.panels.length), [1, 1]);
  assert.equal(mixed.requests.length, 1);
});

test('跨页通景只编排一次，后续页码和重排起点按物理页计算', async () => {
  const project = sampleProject();
  project.pages[0].layout = 'spread';
  const progress = comicProjectProgress(project);
  assert.deepEqual(progress.pages.map((page) => [page.number, page.lastNumber]), [[1, 2], [3, 3], [4, 4], [5, 5]]);
  const client = fakeClient({ pages: { moments: ['a', 'b'], pages: [page('新结尾')] } });
  const next = await planComicChapterPages(client, project, 'ch1', { fromPage: 4 });
  assert.equal(client.requests[0].input.fromPage, 4);
  assert.deepEqual(next.pages.slice(0, 2).map((entry) => entry.id), ['pg1', 'pg2']);
});

test('框线偏好写入实际正面提示，普通格内页不沿用模型提议的破框', () => {
  const project = sampleProject(), page = project.pages[0];
  const sections = [{ id: 0, width: 832, height: 1216, referencePanels: [] }];
  const draft = { sections: [{ panels: [{ description: 'red paper plane', instances: [], dialogues: [] }],
    frameEffect: { kind: 'breakout', panel: 1, subject: 'the red paper plane', edge: 'bottom' } }] };
  const section = (preference) => compileComicPageScript(draft, { project, page: { ...page, framePreference: preference }, sections }).sections[0];
  assert.match(buildComicAIParams(section('auto')).positivePrompt, /red paper plane extends past the bottom panel border/);
  assert.match(buildComicAIParams(section('bleed')).positivePrompt, /bottom edge of the paper/);
  assert.equal(section('contained').frameEffect, null);
  assert.doesNotMatch(buildComicAIParams(section('contained')).positivePrompt, /gutter|paper edge/);
});
