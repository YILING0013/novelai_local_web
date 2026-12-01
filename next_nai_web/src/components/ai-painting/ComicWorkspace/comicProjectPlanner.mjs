import { createClientId } from '../../../utils/browserCapabilities.mjs';
import skills from './comic-skills.json' with { type: 'json' };
import { validateComicAIPlan } from './comicAI.mjs';

/*
 * 漫画项目按雪花写作逐层规划：立项 → 人物与设定卡 → 大纲与章节 → 当前章的页面节拍 → 正在制作的这一页的分镜。
 * 每层只在需要时展开，已经制作的页面不会被后续重新规划覆盖。
 * 这里只负责组织文字模型的输入、校验输出和合并到项目；模型请求由浏览器漫画客户端直连用户的 Provider。
 */

const FRAME_EFFECTS = ['auto', 'contained', 'breakout', 'bleed'];
const PAGE_LAYOUTS = ['standard', 'splash', 'spread'];
const LETTERING_MODES = ['natural', 'silent', 'restricted'];
const ITEM_KINDS = ['item', 'location', 'term'];
const physicalPages = (pages) => pages.reduce((total, page) => total + (page.layout === 'spread' ? 2 : 1), 0);
const MADE_STATUSES = new Set(['scripted', 'generated']);
// 用户已经建了画布（手绘分镜或指定的画布）但还没编排的页面记为 drafted：不再参与重新拆页，避免画好的分镜失去归属。
const KEPT_STATUSES = new Set(['drafted', 'scripted', 'generated']);
const MAX_MESSAGES = 60;

const text = (value, fallback = '') => typeof value === 'string' ? value.trim() : fallback;
const strings = (value) => Array.isArray(value) ? value.map((item) => text(item)).filter(Boolean) : [];
const clampInteger = (value, minimum, maximum, fallback) => Number.isFinite(Number(value)) ? Math.min(maximum, Math.max(minimum, Math.round(Number(value)))) : fallback;

/**
 * 生成给文字模型引用的短编号（c1、i1、ch1、pg1），取已用编号的最大值加一，删除过的编号不复用。
 * @param {string} prefix 编号前缀。
 * @param {Iterable<string>} used 已使用的编号。
 * @returns {string} 新编号。
 */
export function nextId(prefix, used) {
  let number = 1;
  for (const id of used) {
    const match = new RegExp(`^${prefix}(\\d+)$`).exec(id);
    if (match) number = Math.max(number, Number(match[1]) + 1);
  }
  return `${prefix}${number}`;
}

// 严格结构化输出要求每个对象列出全部字段并禁止额外字段。
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const array = (items) => ({ type: 'array', items });
const STRING = { type: 'string' };
const NULLABLE_STRING = { type: ['string', 'null'] };
const INTEGER = { type: 'integer' };
const choice = (values) => ({ type: 'string', enum: values });
const POINT = object({ x: { type: 'number' }, y: { type: 'number' } });
const BOUNDS = object({ x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } });

const CHARACTER_SCHEMA = object({
  id: STRING, name: STRING, role: STRING, personality: STRING, want: STRING, need: STRING, flaw: STRING, arc: STRING,
  appearance: STRING, signature: STRING,
  outfits: array(object({ id: STRING, name: STRING, tags: STRING })), defaultOutfitId: NULLABLE_STRING,
  relationships: array(object({ targetId: STRING, relation: STRING, tension: STRING })),
});
const ITEM_SCHEMA = object({ id: STRING, kind: choice(ITEM_KINDS), name: STRING, description: STRING, tags: STRING });
const CHAPTER_FIELDS = { title: STRING, summary: STRING, goal: STRING, conflict: STRING, turn: STRING, hook: STRING, pageCount: INTEGER, actId: NULLABLE_STRING, characterIds: array(STRING) };
const LINE = object({ text: STRING, speakerId: NULLABLE_STRING, type: choice(['speech', 'narration', 'sfx']), direction: choice(['horizontal', 'vertical']) });
const PAGE_SCHEMA = object({
  beat: STRING, purpose: STRING, layout: choice(PAGE_LAYOUTS), panelCount: INTEGER, location: STRING, time: STRING,
  cast: array(object({ characterId: STRING, outfitId: NULLABLE_STRING, stateTags: STRING })),
  hook: STRING, dialogue: STRING, lettering: array(object({ panel: INTEGER, ...LINE.properties })),
});

export const COMIC_PROJECT_SCHEMAS = {
  setup: object({
    inputType: choice(['story', 'prompt']), title: STRING, logline: STRING, premise: STRING, genre: STRING, tone: STRING, theme: STRING,
    visualStyle: STRING, negativePrompt: STRING, world: STRING, letteringMode: choice(LETTERING_MODES), dialogueLanguage: choice(['zh', 'en', 'ja']), readingDirection: choice(['ltr', 'rtl']),
    structure: choice(['kishotenketsu', 'three-act']), chapterCount: INTEGER, pagesPerChapter: INTEGER, reply: STRING,
  }),
  cast: object({ characters: array(CHARACTER_SCHEMA), items: array(ITEM_SCHEMA) }),
  outline: object({
    synopsis: STRING, acts: array(object({ id: STRING, title: STRING, summary: STRING })),
    chapters: array(object(CHAPTER_FIELDS)), foreshadowing: array(object({ setup: STRING, payoff: STRING })), reply: STRING,
  }),
  pages: object({ moments: array(STRING), chapterSummary: STRING, pages: array(PAGE_SCHEMA), reply: STRING }),
  script: object({
    summary: STRING, revisedLettering: { type: 'boolean' },
    sections: array(object({
      layout: STRING, scene: STRING, negativePrompt: STRING,
      frameEffect: object({ kind: choice(['contained', 'breakout', 'bleed']), panel: INTEGER, subject: STRING, edge: choice(['left', 'right', 'top', 'bottom']) }),
      panels: array(object({
        position: STRING, shot: STRING, description: STRING, bounds: BOUNDS, outline: array(POINT),
        instances: array(object({ characterId: NULLABLE_STRING, visibility: choice(['full', 'partial']), prompt: STRING, negativePrompt: STRING, center: POINT })),
        dialogues: array(LINE),
      })),
    })),
  }),
  chat: object({
    reply: STRING,
    project: object({ letteringMode: { type: ['string', 'null'], enum: [...LETTERING_MODES, null] }, ...Object.fromEntries(['title', 'logline', 'premise', 'genre', 'tone', 'theme', 'visualStyle', 'negativePrompt', 'world', 'synopsis'].map((key) => [key, NULLABLE_STRING])) }),
    characters: array(CHARACTER_SCHEMA), removeCharacterIds: array(STRING),
    items: array(ITEM_SCHEMA), removeItemIds: array(STRING),
    chapters: array(object({ id: NULLABLE_STRING, ...CHAPTER_FIELDS })), removeChapterIds: array(STRING),
    pages: array(object({ id: STRING, beat: NULLABLE_STRING, layout: { type: ['string', 'null'], enum: [...PAGE_LAYOUTS, null] }, panelCount: { type: ['integer', 'null'] }, framePreference: { type: ['string', 'null'], enum: [...FRAME_EFFECTS, null] }, dialogue: NULLABLE_STRING, hook: NULLABLE_STRING, panelBeats: { type: ['array', 'null'], items: STRING } })),
    replan: array(object({ chapterId: STRING, fromPage: INTEGER, instruction: STRING })),
    makePageIds: array(STRING), makeInstruction: STRING, canvasChoices: array(object({ pageId: STRING, canvasId: STRING })),
  }),
};

const skill = (name, ...references) => [
  `<skill name="${name}">\n${skills[name].body}\n</skill>`,
  ...references.map((reference) => `<reference skill="${name}" file="references/${reference}.md">\n${skills[name].references[reference]}\n</reference>`),
].join('\n\n');

function system(instruction, ...parts) {
  return `${instruction.trim()}\n\n以下技能资料是本步骤的工作规范，正文提到的参考文件已附在对应技能之后。只输出要求的 JSON，不要输出其他文字。\n\n${parts.join('\n\n')}`;
}

const SHARED_RULES = `
通用约定：
- 输入是 JSON。writingLanguage 指定叙述性字段（标题、梗概、节拍、说明、reply）使用的语言：zh 写简体中文，en 写英文。
- 所有 NovelAI 提示词字段（appearance、tags、visualStyle、negativePrompt、stateTags、layout、scene、shot、description、prompt）一律写英文标签或英文自然语言；用户原有的画师串、标签、权重和角色名逐字保留。
- 对白使用 dialogueLanguage；用户原文里已有的台词逐字保留。通常第一格就有能推进情节的台词或旁白，开篇先交代问题并让人物行动。用户指定无字、只用原句或某格静默时遵守。没有对白仍可用地点、时间或有信息量的方框旁白，完全无字则连旁白和拟声也省略。
- 每格是能一次拍下的静止画面，写看得见的姿态、视线和物件位置，使用常用名词。动作与同时说的一句话、两人同一瞬的交接可以同格。道具易手、关键发现、看到后的决定有先后时，分别选让读者看懂因果的一瞬。走近、转身等过渡让前后格的远近、朝向带出，略过中间姿势。
- reply 是写给用户看的一两句简短说明，语气自然，不复述全部内容。`;

export const COMIC_PROJECT_STAGES = {
  setup: { model: 'storyModel', schema: COMIC_PROJECT_SCHEMAS.setup, system: system(`
你是 NovelAI 漫画项目助手的「立项」步骤，对应雪花写作的 L0：读取用户的原始输入 source，建立整部漫画的核心。
${SHARED_RULES}
字段要求：
- inputType：source 主要是 NovelAI 提示词（英文标签、画师串、权重）时为 prompt，否则为 story。
- title、logline（一句话核心，格式参考技能）、premise（一段完整梗概：开端、发展、转折、结局）、genre、tone、theme、world（时代、地点和规则的简述）。
- 扩写从 source 给出的起点开始。用户写人带着东西来到新地方时，在 premise 交代他带着什么到哪里、先看见谁，再写他此行要办的事。若原文已经从谈话中途开始，就从那句话接起。
- visualStyle：只收集画师、画风、配色、媒介和质量相关标签。source 里已有的画风部分逐字按原顺序保留；没有时按题材选一组简洁画风（黑白漫画如 monochrome, greyscale, screentones, manga, clean lineart；彩色如 full color, color manga page, clean lineart, cel shading）。人物、动作和场景不放这里。
- negativePrompt：整个项目通用的负面提示词。不要包含 comic、multiple views、multiple panels、text、speech bubble、screentone 等会破坏漫画分格与对白的词（除非用户明确要求无字）。用户没有给画师串、画风容易漂移时，可加入 3d, realistic 稳定二次元画风（用户要求写实或 3D 时除外）。
- letteringMode：一般有声故事用 natural；全篇明确无字用 silent；仅无对白、只许原句、指定某段静默等限制用 restricted，后续结合 source 逐字执行。
- dialogueLanguage：用户指定时照用户；source 是剧情描述时跟随它的语言；source 是 NovelAI 提示词时用 writingLanguage。readingDirection 默认 ltr，只有用户明确要求日漫阅读顺序或从右到左时才用 rtl。
- structure、chapterCount、pagesPerChapter：先完成 premise，再按这段故事需要让读者亲眼看到的瞬间估算篇幅。同一地点也可以讲几页，原始输入的长短、起承转结的段数都不决定格数。简单动作可以一页讲清。用户明确指定页数或格数时遵守，篇幅不足就从扩写时省去次要情节。
`, skill('comic-storyboard'), skill('novelai-prompt')) },

  cast: { model: 'extractModel', schema: COMIC_PROJECT_SCHEMAS.cast, system: system(`
你是 NovelAI 漫画项目助手的「人物与设定」步骤，对应雪花写作 L1 的人物卡与设定卡。输入包含原始 source 和已确定的项目核心 project。
${SHARED_RULES}
字段要求：
- characters：故事需要的主要人物（通常 1–6 个，路人不建卡）。id 用 c1、c2…；已在 existingCharacters 里的人物保留原 id。
  - role 用 2–6 个字概括（如 主角、对手、伙伴、使魔）；personality、want、need、flaw、arc、signature（2–3 个区分特征）用 writingLanguage。
  - appearance：按 novelai-prompt 角色卡规则写固定外观标签，以 girl / boy / other 开头，已知角色写 角色名 (作品名)；只写长期不变的外貌，不写服装、表情、动作、镜头。source 里已有的角色标签逐字保留。
  - outfits：人类角色每套服装一组标签（id 用 o1、o2…，name 用 writingLanguage），至少一套；动物、怪物等不穿衣服的角色为空数组。defaultOutfitId 指向最常穿的一套，没有服装时为 null。
  - relationships：与其他人物的关系，targetId 必须是本次输出里的人物 id。
  - 主要人物之间的发色、发型、服装主色要拉开差异，避免同框串人。
- items：反复出现的物品（item）、地点（location）、专有名词（term）。id 用 i1、i2…；description 用 writingLanguage；tags 是可直接拼进提示词的英文标签或短语。
`, skill('novelai-prompt', 'characters'), skill('comic-storyboard')) },

  outline: { model: 'storyModel', schema: COMIC_PROJECT_SCHEMAS.outline, system: system(`
你是 NovelAI 漫画项目助手的「大纲与章节」步骤，对应雪花写作的 L1 结构与 L2 章节。输入包含项目核心 project 与人物、设定卡。
${SHARED_RULES}
字段要求：
- synopsis：扩写后的完整故事梗概。保留 source 中的入场、相遇和关键物件的去向，让后续拆页知道人物怎么来到此处；同一段移动用起点和到达交代即可。
- acts：按 project.structure 分段（起承转结用 4 段，三幕用 3 段），id 用 a1、a2…。
- chapters：一次列出全部章节，数量与 project.chapterCount 一致（除非故事确实需要调整）。每章写 title、summary、goal、conflict、turn、hook（结尾钩子）、pageCount（预计页数）、actId、characterIds（主要出场人物 id）。
- pageCount 按 synopsis 实际的场面、动作和信息揭示估算；一段结构概括可能需要好几格。项目自动估计的页数可随扩写修正。原文或用户修改意见指定篇幅时才是约束，在该篇幅内保住主要因果、原句和结局。
- foreshadowing：重要的伏笔与回收。
这一步不规划具体页面。
`, skill('comic-storyboard', 'pacing-and-layout')) },

  pages: { model: 'storyModel', schema: COMIC_PROJECT_SCHEMAS.pages, system: system(`
你是 NovelAI 漫画项目助手的「页面节拍」步骤，对应雪花写作的 L3：只把输入里的 chapter 这一章拆成页，不规划其他章节，也不写每格提示词。
${SHARED_RULES}
输入说明：keptPages 是本章已经保留的前面几页，不要重复它们，从 fromPage 开始续写。重新规划时，previousStory 和 previousLines 是待替换内容的情节与字稿，保留故事和原句，重新选择画面。previousChapter 与 nextChapter 用于衔接。chapter.preferredPageCount 若有值，是用户在章节面板填写的全章目标页数，包含保留页；优先遵守用户最新的 instruction。
字段要求：
- moments（字符串数组）：先按本章已扩写的剧情，从保留页的结束状态写到本章结尾，用 writingLanguage 顺序列出需要实际画出的瞬间，每条就是一格。先让读者看清谁在哪里、关键物在谁手中；揭示要看清揭示的内容，决定要看见人物如何回应。只在前后格足以推断时省略过门，不用对白或旁白代演尚未画出的关键动作。角色口述的假设或条件允许直接用台词表达。每条通过“一张静态照片里能同时看见吗”的检验：同一双手先后做的不同事、同一道具不同去向须分开选帧；简单移动或转身通常用已有起点和变化后的终点即可，不补每个动作阶段。不要为凑格另编尾声。
- 场面第一次出现时，按读者认识它的顺序选镜头。project.source 写人来到陌生地点办事，即使梗概只概括了办事，也要先给来人带着东西抵达的画面，再让读者看清接应的人、双方的位置，然后进入具体交涉。场面已建立的续页就直接接动作。遇到查验、清点、挑选这类影响后续结果的过程，先给一个正在操作的手势，随后才给处理完的物件落在何处、谁能拿到它；只画成品会让这一步消失。每步取最有信息的一个手势即可。
- 写入 moments 之前，对相邻三个候选画面做一次删格检查：拿掉中间一格，读者会错过哪条新信息？如果只少了迈步、抬头一半、转到一半等姿势，就删掉这格，直接接结果；只有中途的意外、阻拦或新发现才值得保留。例：背对门口读书 → 门口有人叫名字 → 两人正面相认，已经完整；在后两格间加“肩膀刚转过来”不提供信息。相反，“挑出残次品 → 对方看清裂口 → 对方拒收”中间的裂口是拒收原因，必须画出。
- pages：列完 moments 再在自然停顿、翻页揭示或行动结果处切页。从 fromPage 续写，按顺序把每个瞬间恰好分配一次，各页 panelCount 相加必须等于 moments 的条数。没有用户给出的篇幅（原文、preferredPageCount 或 instruction）时，就让场面决定实际篇幅。用户明确限长时可裁去可推断的次要动作，保留原文关键事件和结局；每格仍然只能画一个瞬间。
  - beat：本页发生的一件主要的事，写清从哪里接上一页、结束时推进到哪里。purpose：本页在章节中的作用（例如：起 / 承 / 转 / 结、交代、揭示、高潮、缓冲）。
  - layout：standard（2–6 格）、splash（单格特写页或大图页）、spread（跨页大图，每章最多一次）。panelCount：standard 为 2–6，splash 与 spread 为 1。一幅 spread 画一次横图，书内占连续两个物理页，计入章节预算。
  - location、time：地点与昼夜天气。
  - cast：本页出场人物；characterId 必须来自 characters；outfitId 来自该人物的 outfits，沿用上一页的服装除非剧情换装；stateTags 只写本页每次出场都成立的英文状态（如 wet clothes），没有就留空。只在某格出现的持物、姿态和表情写进该格的 moment。
  - hook：本页结果或翻页问题。dialogue 是概述；lettering 是要印出的逐句脚本，每句含 panel（所在页的格号，从 1 重新编号）、type、speakerId、direction 和准确 text。让台词落到合适的瞬间。一般首格已有发问、请求或一句有信息的旁白；若首格刻意无字，第二格应接话。无声停顿可以留给关键揭示，不要连续用空镜铺垫。拟声不能代替交代。对话要有回应；原文限定只说某句时逐字保留。不要把上页末句抄到本页。
- chapterSummary：根据拆页结果更新后的本章概要。
`, skill('comic-storyboard', 'pacing-and-layout', 'dialogue-and-lettering')) },

  script: { model: 'formatModel', schema: COMIC_PROJECT_SCHEMAS.script, system: system(`
你是 NovelAI 漫画项目助手的「单页分镜」步骤，对应雪花写作的 L4：把输入的 page 设计成 NovelAI V5 一次生成的整页漫画。
${SHARED_RULES}
程序会自动完成以下工作，你不要重复写：画风串 project.visualStyle 和项目负面提示词放在最前；角色卡里的固定外观、本页服装和临时状态拼进每个人物出场；每格的位置编号；对白的气泡提示与末尾的 Text 清单。
按 page.panelBeats 的先后选定每格快门按下的一瞬。page.beat 是整页概括，previousPage.lastPanelBeat 和 nextPage.firstPanelBeat 是页缝两侧的计划画面，用来接上空间、姿态和道具去向。接续处保留读者能认出的线索，直接画发生变化的状态；已经交代的人物走近、转身不再补中途姿势。
字段要求：
- sections：数量与输入 sections 相同，按顺序对应。每个 section 是一张图片。
  - layout：英文自然语言的整页结构：comic / manga page、格数、行列和每格大小关系、阅读方向（rtl 写 Japanese manga reading order, right to left then top to bottom；ltr 写 reading order left to right then top to bottom）、窄白色格间距；需要插格、叠格、无框格时写明。splash 页写单格大图并用负权重压掉分格；spread 页写横向跨页大图。输入的 referencePanels 不为空时，按点列沿用实际斜边、数量、顺序和相对位置。自由页先给转折选主格，再安排镜头：例如上半页横宽开场，下方错层，关键物件小格切入大格一角；动作方向可决定一条斜切线。选适合本场的结构，避免每行两格的平均棋盘，也不要每页复制这个示例。用一两句普通英文讲清哪格占几分之几、哪两格共享一条斜边。
  - scene：本页不同人物的人数标签（同一人出场多次仍只算一次，可加 multiple views；无人空镜页写 no humans），以及各格共用的地点、时间、天气、光影、色彩或网点、high complexity。只在某一格出现的动作、回忆或揭示留在该格。不要写对白和画风串。
  - negativePrompt：只写本页额外需要排除的内容，通常为空字符串。
  - frameEffect：依据 page.framePreference 选择一处具体效果。breakout 让相连的头发、手、衣摆或有色运动轨迹越过该格指定边，遮住一段框线，横过白沟叠到邻格。bleed 让主体在指定纸边被裁掉，该边没有白边。contained 保持主体在格内。auto 在动作、登场、转折的主格优先破框，安静对话可保持格内；已有手绘框默认保留，除非用户明确指定效果。panel 写起始格号，edge 写它被打断的边，subject 用一小段与剧情一致的具体英文名词短语；contained 写空串。只有一处越界，气泡、脸和其余格线清楚，不能只画斜框。layout 不再重复描述这条效果；原剧情中已有的破框要求必须兑现。
  - panels：自由画布依次把每条 panelBeat 落到一格，整页共 page.panelCount 格。双区画布按阅读顺序分配本页的这些格，每个分区是一张单独的图片。有手绘框的分区以 referencePanels 的数量和顺序为准；若框数更少，优先保留决定、揭示及其直接原因，让读者从前后格补全可推断的过门。不要为塞进一格再画人物分身、连续小动作或暗藏额外小格。
    - position：格的位置名（top right、middle left、bottom 等）。shot：景别与角度标签（wide shot, from above 等）。
    - description：用简短英文写这一瞬间看得见的人、姿势和物件位置。一人递票时另一人的指尖接触同一张票，可以同格；拆封、读信、把信藏进口袋各需不同手势和信纸位置，要留给相应的格。例如读信格写 The girl holds an unfolded letter at eye level. 只有这一格能看见的状态才写进本格每个角色与道具的 instances，控制槽不能偷偷加上下一步动作。对白原文放 dialogues。空镜写 no humans 和具体场景。原创人物用简短外观称呼，已知版权角色才写角色名；物品地点参考 items，用常见英文词。
    - bounds 是这一格的外接矩形。outline 是整图区间 0–1 的顺时针画框顶点，矩形可用 []。斜切、梯形或插格写实际顶点，与邻格共边且留缝；不要只在英文里声称有斜框。position 是简短英文位置名。
    - instances：这是空间定位槽。同一人物每次入镜各一个；还给剧情依赖位置的物件、动物、手部、特定标牌或前景另开槽，characterId 为 null，prompt 写可见物件、颜色、朝向或持有方式。例：交接车票时，两人各一槽，票在两手之间再占一槽；道具特写也能独占槽。共同关系在 description 中写一次。人物的 characterId 引用 characters。visibility 为 full 时，prompt 只写本格的动作、姿势、表情、视线、可见范围和互动标签（source#、target#、mutual#），不要写外貌和服装；只露手、背影剪影等局部出场时为 partial，prompt 自己写出看得见的特征。center 是人物中心点在整张图里的坐标，必须落在本格 bounds 内，同格两人至少拉开 0.15。negativePrompt 是这个出场的角色负面提示词：同一张图里有发色、服装相近的其他人物时，写入对方的区分特征（如 burgundy dress, blonde hair）防止串色，否则为空字符串。
    - dialogues：把 page.lettering 的每句放进合适的实际格，保留字面、类型和归属，不新增重复文字。既有手绘格数不同时按动作重新分配。没有既定逐句脚本时，直接按原始意图写出台词和旁白。text 用 dialogueLanguage，每条一句、尽量短；speakerId 为说话人 id，旁白和拟声词为 null；type 为 speech / narration / sfx；direction 一般为 horizontal，日文竖排漫画用 vertical。全页文字总长度不超过 textLimit。
- revisedLettering：仅在 instruction 明确要求新增、改写或去掉画内文字时为 true，按新要求把完整字稿写进 dialogues。
- summary：一句话概括本页（writingLanguage）。description 每格一到两句常用英文，一个主体、一个具体动作及对象；只有改变理解时才写背景。场景和镜头不要重复写进道具槽。自由标准页有三格以上且没有指定规整布局时，选一个真正适合的非矩形构图：斜切共边、无框跨栏或叠在主画面里的道具特写之一；给插格独立位置，明确覆盖主格哪个角。把这种结构写在 layout 开头，outline 与之吻合。普通短页只选一种变化；单格、四格条漫和用户画好的框按原要求。道具槽内只写物件的外形和状态；有人拿着它时，握持动作只给那个人，避免模型另画一只手。description 约 8–18 个日常英文词，只讲新动作；layout 一两句，scene 只保留跨格共用的场景。
分镜要遵循 comic-storyboard 的镜头、节奏和对白规则，提示词要遵循 novelai-prompt 的规则。最后一格要完成本页 beat 并为 nextPage 留下钩子或过渡。
`, skill('comic-storyboard', 'shots-and-camera', 'dialogue-and-lettering', 'examples'), skill('novelai-prompt', 'comic-pages', 'characters', 'tag-cookbook')) },

  chat: { model: 'storyModel', schema: COMIC_PROJECT_SCHEMAS.chat, system: system(`
你是 NovelAI 漫画项目助手的「对话修改」步骤。用户正在制作输入里的漫画项目，message 是用户的新消息，recentMessages 是最近的对话。
${SHARED_RULES}
先判断用户想做什么，再输出需要的修改；只是提问时只回答，不做修改。
- project：需要修改的项目字段写新值，不修改的字段为 null。用户改全篇对白策略时更新 letteringMode（natural / silent / restricted），并在受影响的未制作页的 dialogue 或 replan 写入要求。
- characters / items：需要新增或修改的人物、设定卡，写完整的新卡片（沿用原 id；新卡用新 id）。removeCharacterIds / removeItemIds：要删除的卡片。
- chapters：需要新增（id 为 null）或修改（沿用原 id）的章节，写完整字段。removeChapterIds：要删除的章节。
- pages：只修改尚未编排的页面（status 为 planned 或 drafted）的节拍、版式、格数、钩子或每格简述，不修改的字段为 null。
- replan：情节、节奏或篇幅的修改需要重新拆页时，写出章节 id、从第几页（本章内的页码，从 1 开始）开始重新规划和修改意见。用户指出一格塞入数个先后动作时，从受影响的未制作页重新选取可画的瞬间，按需增页；觉得走近、转身太拖时省略中间姿势。已有画布或已经制作的页面（status 为 drafted、scripted 或 generated）不会被重新规划。
- canvasChoices：只在用户要求用当前手绘画布或已有分镜页时，为 makePageIds 中相应页面填写 availableCanvases 里对应的 canvasId。isCurrent 为当前画布。目标不明时先在 reply 里询问，数组留空。
- makePageIds：用户要求制作、重做或重新编排某些页面的分镜时，列出页面 id；makeInstruction 写对这些页面的具体要求，没有就为空字符串。
- reply：告诉用户你理解的意图和做了哪些修改；如果某个要求做不到（例如重新规划已制作的页面），说明原因和替代做法。
修改要遵循 comic-storyboard 的「根据修改意见调整」：只改受影响的那一层，下游只重新规划尚未制作的内容。
`, skill('comic-storyboard')) },
};

/**
 * 新建空白漫画项目，供助手第一条消息立项使用。
 * @param {{source:string, writingLanguage:'zh'|'en'}} input 用户原始输入与界面语言。
 * @returns {object} 尚未规划内容的项目。
 */
export function createComicProject({ source, writingLanguage }) {
  const now = Date.now();
  return {
    id: createClientId(), version: 1, title: '', createdAt: now, updatedAt: now,
    source, writingLanguage, language: writingLanguage, readingDirection: 'ltr', inputType: 'story',
    logline: '', premise: '', genre: '', tone: '', theme: '', world: '', visualStyle: '', negativePrompt: '',
    structure: 'kishotenketsu', chapterCount: 1, pagesPerChapter: 4, synopsis: '', acts: [], foreshadowing: [],
    characters: [], items: [], chapters: [], pages: [], currentPageId: null, messages: [],
  };
}

/**
 * 计算页码与进度，界面和文字模型输入共用同一套编号。
 * @param {object} project 漫画项目。
 * @returns {object} chapters 带页码范围；pages 带全书页码与章内页码；以及总页数估计、已规划、已制作和下一页。
 */
export function comicProjectProgress(project) {
  let number = 0;
  let estimate = 0;
  const pages = [];
  const chapters = project.chapters.map((chapter, chapterIndex) => {
    const chapterPages = project.pages.filter((page) => page.chapterId === chapter.id);
    const first = number + 1;
    const pageTotal = physicalPages(chapterPages);
    for (const page of chapterPages) {
      const start = number + 1;
      number += page.layout === 'spread' ? 2 : 1;
      pages.push({ ...page, number: start, lastNumber: number, chapterNumber: chapterIndex + 1, pageInChapter: start - first + 1, chapterPages: pageTotal });
    }
    estimate += pageTotal || chapter.pageCount;
    return { ...chapter, number: chapterIndex + 1, firstPage: chapterPages.length ? first : null, lastPage: chapterPages.length ? number : null, pageTotal };
  });
  const made = pages.filter((page) => MADE_STATUSES.has(page.status));
  return {
    chapters, pages, estimatedPages: estimate, plannedPages: physicalPages(pages),
    scriptedPages: physicalPages(made), generatedPages: physicalPages(pages.filter((page) => page.status === 'generated')),
    currentPage: pages.find((page) => page.id === project.currentPageId) || null,
    nextPage: pages.find((page) => !MADE_STATUSES.has(page.status)) || null,
    nextChapter: chapters.find((chapter) => !chapter.pageTotal) || null,
  };
}

// 给文字模型的项目概况：保留引用所需的编号和关键内容，长项目只附带当前章节的页面细节。
function compactProject(project, focusChapterId) {
  const progress = comicProjectProgress(project);
  const focus = focusChapterId || progress.currentPage?.chapterId || progress.nextPage?.chapterId || project.chapters[0]?.id;
  return {
    source: project.source, letteringMode: project.letteringMode, chapterCount: project.chapterCount, pagesPerChapter: project.pagesPerChapter, title: project.title, logline: project.logline, premise: project.premise, genre: project.genre, tone: project.tone, theme: project.theme,
    world: project.world, structure: project.structure, synopsis: project.synopsis, visualStyle: project.visualStyle, negativePrompt: project.negativePrompt,
    acts: project.acts, foreshadowing: project.foreshadowing,
    characters: project.characters.map(({ id, name, role, personality, appearance, outfits, defaultOutfitId, relationships }) => ({ id, name, role, personality, appearance, outfits, defaultOutfitId, relationships })),
    items: project.items,
    chapters: progress.chapters.map(({ id, number, title, summary, hook, pageCount, pageTotal, characterIds }) => ({ id, number, title, summary, hook, pageCount, plannedPages: pageTotal, characterIds })),
    pages: progress.pages.map((page) => page.chapterId === focus
      ? { id: page.id, number: page.number, chapterId: page.chapterId, pageInChapter: page.pageInChapter, status: page.status, beat: page.beat, layout: page.layout, panelCount: page.panelCount, framePreference: page.framePreference || 'auto', hook: page.hook, panelBeats: page.panelBeats, dialogue: page.dialogue }
      : { id: page.id, number: page.number, chapterId: page.chapterId, pageInChapter: page.pageInChapter, status: page.status, beat: page.beat }),
    progress: { estimatedPages: progress.estimatedPages, plannedPages: progress.plannedPages, madePages: progress.scriptedPages, currentPage: progress.currentPage?.number || null, nextPage: progress.nextPage?.number || null },
  };
}

async function askModel(client, stage, input, signal) {
  const { model, system: instructions, schema } = COMIC_PROJECT_STAGES[stage];
  const { result } = await client.request('/comic/complete', { method: 'POST', body: { modelField: model, system: instructions, input, schema }, signal });
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('模型没有返回有效的 JSON / The model returned no JSON object');
  return result;
}

function normalizeCharacters(list, existing = []) {
  const used = new Set();
  const characters = (Array.isArray(list) ? list : []).filter((item) => text(item?.name) || text(item?.appearance)).map((item) => {
    let id = text(item.id);
    if (!id || used.has(id)) id = nextId('c', [...used, ...existing.map((character) => character.id)]);
    used.add(id);
    const outfitIds = new Set();
    const outfits = (Array.isArray(item.outfits) ? item.outfits : []).filter((outfit) => text(outfit?.tags)).map((outfit) => {
      let outfitId = text(outfit.id);
      if (!outfitId || outfitIds.has(outfitId)) outfitId = nextId('o', outfitIds);
      outfitIds.add(outfitId);
      return { id: outfitId, name: text(outfit.name) || outfitId, tags: text(outfit.tags) };
    });
    return {
      id, ...(existing.find((entry) => entry.id === id)?.reference && { reference: existing.find((entry) => entry.id === id).reference }),
      ...(item.reference && { reference: item.reference }), name: text(item.name) || id, role: text(item.role), personality: text(item.personality), want: text(item.want), need: text(item.need),
      flaw: text(item.flaw), arc: text(item.arc), appearance: text(item.appearance), signature: text(item.signature), outfits,
      defaultOutfitId: outfits.some((outfit) => outfit.id === item.defaultOutfitId) ? item.defaultOutfitId : outfits[0]?.id || null,
      relationships: Array.isArray(item.relationships) ? item.relationships.filter((relation) => text(relation?.targetId)).map((relation) => ({ targetId: text(relation.targetId), relation: text(relation.relation), tension: text(relation.tension) })) : [],
    };
  });
  return characters;
}

// 关系只能指向现有人物，删改人物后同步清理，界面上的关系网不会出现断线。
function linkCharacters(characters) {
  const ids = new Set(characters.map((character) => character.id));
  return characters.map((character) => ({ ...character, relationships: character.relationships.filter((relation) => relation.targetId !== character.id && ids.has(relation.targetId)) }));
}

function normalizeItems(list, existing = []) {
  const used = new Set();
  return (Array.isArray(list) ? list : []).filter((item) => text(item?.name)).map((item) => {
    let id = text(item.id);
    if (!id || used.has(id)) id = nextId('i', [...used, ...existing.map((entry) => entry.id)]);
    used.add(id);
    return { id, kind: ITEM_KINDS.includes(item.kind) ? item.kind : 'item', name: text(item.name), description: text(item.description), tags: text(item.tags) };
  });
}

function normalizeChapter(item, id, project) {
  const characterIds = new Set(project.characters.map((character) => character.id));
  const actIds = new Set(project.acts.map((act) => act.id));
  return {
    id, title: text(item.title) || id, summary: text(item.summary), goal: text(item.goal), conflict: text(item.conflict), turn: text(item.turn), hook: text(item.hook),
    pageCount: clampInteger(item.pageCount, 1, 40, project.pagesPerChapter || 4), actId: actIds.has(item.actId) ? item.actId : null,
    characterIds: strings(item.characterIds).filter((characterId) => characterIds.has(characterId)),
  };
}

function normalizePage(item, id, chapterId, project) {
  const layout = PAGE_LAYOUTS.includes(item.layout) ? item.layout : 'standard';
  const panelCount = layout === 'standard' ? clampInteger(item.panelCount, 2, 6, 4) : 1;
  const characters = new Map(project.characters.map((character) => [character.id, character]));
  const cast = (Array.isArray(item.cast) ? item.cast : []).filter((entry) => characters.has(entry?.characterId)).map((entry) => {
    const character = characters.get(entry.characterId);
    return { characterId: entry.characterId, outfitId: character.outfits.some((outfit) => outfit.id === entry.outfitId) ? entry.outfitId : character.defaultOutfitId, stateTags: text(entry.stateTags) };
  });
  return {
    id, chapterId, beat: text(item.beat), purpose: text(item.purpose), layout, panelCount, framePreference: FRAME_EFFECTS.includes(item.framePreference) ? item.framePreference : 'auto', location: text(item.location), time: text(item.time),
    cast: cast.filter((entry, index) => cast.findIndex((other) => other.characterId === entry.characterId) === index),
    lettering: Array.isArray(item.lettering) ? item.lettering.filter((line) => text(line?.text)) : undefined,
    panelBeats: strings(item.panelBeats), hook: text(item.hook), dialogue: text(item.dialogue),
    status: 'planned', comicPageId: null, scriptSummary: '',
  };
}

/**
 * 读取浏览器中按片段和节拍保存的旧作品，把原编号接到新版章节、页面和画布上。
 * @param {object} stored 浏览器里保存的作品。
 * @param {Map<string,object>} canvases 按编号索引的画布，用于恢复旧页的制作进度。
 * @returns {object} 看板可直接使用的项目，旧版独有的记录仍随作品保留。
 */
export function readStoredComicProject(stored, canvases) {
  if (stored.version === 1) return stored;
  const { outline, beats, chat } = stored;
  const project = {
    ...createComicProject({ source: stored.source || '', writingLanguage: stored.language === 'en' ? 'en' : 'zh' }),
    ...stored, updatedAt: stored.updatedAt ?? stored.createdAt,
    inputType: outline?.inputType === 'prompt' ? 'prompt' : 'story', premise: text(outline?.premise),
    synopsis: text(outline?.story), visualStyle: text(outline?.visualStyle), currentPageId: stored.currentBeatId || null,
  };
  const cards = outline?.cards || [];
  project.characters = linkCharacters(normalizeCharacters(cards.filter((card) => card.kind === 'character').map((card) => ({
    ...card, signature: card.description, relationships: (outline.relationships || []).filter((edge) => edge.from === card.id)
      .map((edge) => ({ targetId: edge.to, relation: edge.label })),
  }))));
  project.items = normalizeItems(cards.filter((card) => card.kind !== 'character').map((card) => ({ ...card, tags: card.appearance })));
  project.chapters = (outline?.segments || []).map((segment) => normalizeChapter({
    title: [segment.chapter, segment.title].filter(Boolean).join(' · '), goal: segment.goal,
    summary: segment.entry, hook: segment.exit, pageCount: segment.pageBudget,
    characterIds: [...new Set(beats.filter((beat) => beat.segmentId === segment.id).flatMap((beat) => beat.cardIds))],
  }, segment.id, project));
  if (project.chapters.length) project.chapterCount = project.chapters.length;
  project.pages = beats.map((beat) => {
    const canvas = canvases.get(beat.pageId);
    const units = Object.values(canvas?.projectDrawing?.units || {});
    const drawn = units.length > 0 && units.length === canvas.projectDrawing.expectedUnits && units.every((unit) => unit.status === 'completed');
    const page = normalizePage({
      beat: beat.action || beat.title, purpose: beat.title, layout: beat.layout, panelCount: canvas?.panels.length,
      dialogue: (beat.sourceLines || []).join('\n'), hook: beat.ending,
      cast: beat.cardIds.map((characterId) => ({ characterId, stateTags: beat.stateChanges?.find((change) => change.cardId === characterId)?.state })),
    }, beat.id, beat.segmentId, project);
    return { ...page, versions: (beat.versions || []).map((version) => version.pageId), comicPageId: beat.pageId || null, status: drawn ? 'generated' : canvas?.aiWorkflow?.plan ? 'scripted' : 'planned' };
  });
  project.messages = chat.flatMap((entry) => [
    { id: entry.id + '-user', role: 'user', text: entry.instruction },
    { id: entry.id + '-assistant', role: 'assistant', text: entry.summary },
  ].filter((message) => message.text));
  return project;
}

function touch(project, changes) {
  return { ...project, ...changes, updatedAt: Date.now() };
}

/**
 * 记录一条对话消息，只保留最近的记录，避免项目无限增长。
 * @param {object} project 漫画项目。
 * @param {'user'|'assistant'} role 发言方。
 * @param {string} content 消息文字。
 * @returns {object} 追加消息后的项目副本。
 */
export function addComicProjectMessage(project, role, content) {
  if (!content) return project;
  return touch(project, { messages: [...project.messages, { id: createClientId(), role, text: content, createdAt: Date.now() }].slice(-MAX_MESSAGES) });
}

/**
 * 立项并依次完成人物与设定卡、大纲与章节、第一章页面节拍，每完成一步就交给调用方保存。
 * @param {object} client 浏览器漫画客户端。
 * @param {object} project createComicProject 创建的项目。
 * @param {{signal?:AbortSignal, onStep:(project:object, step:string)=>Promise<void>|void}} options 取消信号与每步保存回调。
 * @returns {Promise<object>} 规划完成的项目。
 */
export async function planNewComicProject(client, project, { signal, onStep }) {
  const base = { source: project.source, writingLanguage: project.writingLanguage };
  const setup = await askModel(client, 'setup', base, signal);
  project = touch(project, {
    letteringMode: LETTERING_MODES.includes(setup.letteringMode) ? setup.letteringMode : undefined,
    inputType: setup.inputType === 'prompt' ? 'prompt' : 'story', title: text(setup.title) || project.source.slice(0, 24),
    ...Object.fromEntries(['logline', 'premise', 'genre', 'tone', 'theme', 'world', 'visualStyle', 'negativePrompt'].map((key) => [key, text(setup[key])])),
    language: ['zh', 'en', 'ja'].includes(setup.dialogueLanguage) ? setup.dialogueLanguage : project.language,
    readingDirection: setup.readingDirection === 'rtl' ? 'rtl' : 'ltr', structure: setup.structure === 'three-act' ? 'three-act' : 'kishotenketsu',
    chapterCount: clampInteger(setup.chapterCount, 1, 12, 1), pagesPerChapter: clampInteger(setup.pagesPerChapter, 1, 24, 4),
  });
  project = addComicProjectMessage(project, 'assistant', text(setup.reply));
  await onStep(project, 'setup');

  const cast = await askModel(client, 'cast', { ...base, project: compactProject(project), existingCharacters: [] }, signal);
  project = touch(project, { characters: linkCharacters(normalizeCharacters(cast.characters)), items: normalizeItems(cast.items) });
  await onStep(project, 'cast');

  project = await outlineComicProject(client, project, { signal });
  await onStep(project, 'outline');

  if (project.chapters[0]) {
    project = await planComicChapterPages(client, project, project.chapters[0].id, { signal });
    await onStep(project, 'pages');
  }
  return project;
}

async function outlineComicProject(client, project, { signal }) {
  const outline = await askModel(client, 'outline', { writingLanguage: project.writingLanguage, dialogueLanguage: project.language, project: compactProject(project) }, signal);
  const acts = (Array.isArray(outline.acts) ? outline.acts : []).filter((act) => text(act?.title) || text(act?.summary))
    .map((act, index) => ({ id: text(act.id) || `a${index + 1}`, title: text(act.title), summary: text(act.summary) }));
  project = touch(project, { synopsis: text(outline.synopsis), acts, foreshadowing: (Array.isArray(outline.foreshadowing) ? outline.foreshadowing : []).map((entry) => ({ setup: text(entry?.setup), payoff: text(entry?.payoff) })).filter((entry) => entry.setup) });
  const used = [];
  const chapters = (Array.isArray(outline.chapters) ? outline.chapters : []).filter((chapter) => text(chapter?.title) || text(chapter?.summary)).map((chapter) => {
    const id = nextId('ch', used); used.push(id);
    return normalizeChapter(chapter, id, project);
  });
  if (!chapters.length) throw new Error('大纲没有包含章节 / The outline has no chapters');
  return addComicProjectMessage(touch(project, { chapters }), 'assistant', text(outline.reply));
}

// 校验模型给出的页界和页内格号，保证每条画面都能按顺序落格，每句字稿能找到对应格。
function pagesFitMoments(pages, moments) {
  if (!Array.isArray(pages) || !pages.length || !moments.length) return false;
  let total = 0;
  for (const page of pages) {
    if (!text(page?.beat) || !PAGE_LAYOUTS.includes(page.layout)) return false;
    const count = page.panelCount;
    if (!Number.isInteger(count) || (page.layout === 'standard' ? count < 2 || count > 6 : count !== 1)) return false;
    if (!Array.isArray(page.lettering) || page.lettering.some((line) => !Number.isInteger(line?.panel) || line.panel < 1 || line.panel > count)) return false;
    total += count;
  }
  return total === moments.length;
}

/**
 * 只为一章规划页面节拍；fromPage 之前的页面和所有已制作的页面保持不变。
 * @param {object} client 浏览器漫画客户端。
 * @param {object} project 漫画项目。
 * @param {string} chapterId 要拆页的章节。
 * @param {{fromPage?:number, instruction?:string, signal?:AbortSignal}} options 从本章第几页开始重排、修改意见与取消信号。
 * @returns {Promise<object>} 合并新页面后的项目。
 */
export async function planComicChapterPages(client, project, chapterId, { fromPage = 1, instruction = '', signal } = {}) {
  const chapterIndex = project.chapters.findIndex((chapter) => chapter.id === chapterId);
  if (chapterIndex < 0) throw new Error('章节不存在 / Chapter not found');
  const chapter = project.chapters[chapterIndex];
  const chapterPages = project.pages.filter((page) => page.chapterId === chapterId);
  // 已制作或已建画布的页面不重排：重新规划只能从最后一张这样的页之后开始。
  const lastMade = chapterPages.findLastIndex((page) => KEPT_STATUSES.has(page.status));
  const requested = clampInteger(fromPage, 1, physicalPages(chapterPages) + 1, 1);
  let firstReplaceable = 0, physical = 1;
  while (firstReplaceable < chapterPages.length) {
    const span = chapterPages[firstReplaceable].layout === 'spread' ? 2 : 1;
    if (physical + span > requested) break;
    physical += span; firstReplaceable++;
  }
  firstReplaceable = Math.max(firstReplaceable, lastMade + 1);
  const keptPages = chapterPages.slice(0, firstReplaceable);
  const start = physicalPages(keptPages) + 1;
  if (firstReplaceable === chapterPages.length && start > chapter.pageCount) return project;
  const previousChapter = project.chapters[chapterIndex - 1];
  const lastPreviousPages = previousChapter ? project.pages.filter((page) => page.chapterId === previousChapter.id).slice(-2) : [];
  const replaceablePages = chapterPages.slice(firstReplaceable);
  // 拆页只读取故事。把旧页数和旧分镜一起传回，会让模型继续按旧稿的篇幅压缩动作。
  const input = {
    writingLanguage: project.writingLanguage, dialogueLanguage: project.language, readingDirection: project.readingDirection,
    project: {
      source: project.source, title: project.title, premise: project.premise, synopsis: project.synopsis, genre: project.genre, tone: project.tone, world: project.world,
      letteringMode: project.letteringMode, acts: project.acts, foreshadowing: project.foreshadowing, characters: project.characters, items: project.items,
    },
    chapter: {
      id: chapter.id, number: chapterIndex + 1, title: chapter.title, summary: chapter.summary, goal: chapter.goal, conflict: chapter.conflict,
      turn: chapter.turn, hook: chapter.hook, characterIds: chapter.characterIds, preferredPageCount: chapter.preferredPageCount,
    },
    fromPage: start,
    keptPages: keptPages.map(({ id, beat, layout, panelCount, hook, cast, panelBeats }) => ({ id, beat, layout, panelCount, hook, cast, lastPanelBeat: panelBeats?.at(-1) })),
    previousStory: replaceablePages.flatMap((page) => [page.beat, page.lettering?.length ? '' : page.dialogue]).filter(Boolean).join('\n'),
    previousLines: replaceablePages.flatMap((page) => page.lettering?.map(({ text, type, speakerId }) => ({ text, type, speakerId })) ?? []),
    previousChapter: previousChapter ? { title: previousChapter.title, summary: previousChapter.summary, hook: previousChapter.hook, lastPages: lastPreviousPages.map(({ beat, hook, cast, panelBeats }) => ({ beat, hook, cast, lastPanelBeat: panelBeats?.at(-1) })) } : null,
    nextChapter: project.chapters[chapterIndex + 1] ? { title: project.chapters[chapterIndex + 1].title, summary: project.chapters[chapterIndex + 1].summary } : null,
    instruction,
  };
  let result = await askModel(client, 'pages', input, signal);
  let moments = strings(result.moments);
  // 格数写错时保留已选的瞬间，只让模型重新分页和分配台词，避免静默丢掉末尾的动作。
  if (!pagesFitMoments(result.pages, moments)) {
    result = await askModel(client, 'pages', {
      ...input, previousMoments: moments,
      correction: '上次分页或台词格号不匹配。沿用 previousMoments 的全部画面及顺序；若列表为空则重新选取画面。只为这些画面分配页面和页内台词，确认总格数与列表长度相等。',
    }, signal);
    if (!moments.length) moments = strings(result.moments);
    if (!pagesFitMoments(result.pages, moments)) throw new Error('拆页未能把每个画面和台词放进对应的格，请重新规划 / Could not assign every moment and line to a panel. Please replan.');
  }
  const used = project.pages.map((page) => page.id);
  let offset = 0;
  const planned = result.pages.map((page) => {
    const id = nextId('pg', used); used.push(id);
    const panelBeats = moments.slice(offset, offset + page.panelCount);
    offset += page.panelCount;
    return normalizePage({ ...page, panelBeats }, id, chapterId, project);
  });
  // 保持章节顺序：本章页面整体替换，其他章节的页面原样保留。
  const replaced = new Set(replaceablePages.map((page) => page.id));
  const before = project.pages.filter((page) => !replaced.has(page.id));
  const insertAt = before.findLastIndex((page) => page.chapterId === chapterId || project.chapters.findIndex((item) => item.id === page.chapterId) < chapterIndex) + 1;
  const pages = [...before.slice(0, insertAt), ...planned, ...before.slice(insertAt)];
  const chapters = project.chapters.map((item) => item.id === chapterId ? { ...item, summary: text(result.chapterSummary) || item.summary, pageCount: physicalPages(keptPages) + physicalPages(planned) } : item);
  return addComicProjectMessage(touch(project, { pages, chapters }), 'assistant', text(result.reply));
}

/**
 * 返回 NovelAI 画面可写文字的上限，按模型区分。
 * @param {string} model 图像模型 ID。
 * @returns {number} 含空格与换行的字符数上限。
 */
export function comicTextLimit(model) {
  return model === 'nai-diffusion-5-curated' ? 374 : 750;
}

const areaName = (bounds) => {
  const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
  return `${y < 1 / 3 ? 'upper' : y > 2 / 3 ? 'lower' : 'middle'} ${x < 1 / 3 ? 'left' : x > 2 / 3 ? 'right' : 'center'} area`;
};
const clamp01 = (value, fallback) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;

/**
 * 把单页分镜结果转换为现有漫画生图使用的编排，角色卡外观在这里逐字拼入，保证每次出场一致。
 * @param {object} draft 文字模型返回的分镜。
 * @param {{project:object, page:object, sections:Array}} source 项目、页面节拍与画布分区（含用户画好的参考分格）。
 * @returns {object} version 1 漫画编排，可直接交给 buildComicAIParams 生图。
 */
export function compileComicPageScript(draft, { project, page, sections, instruction = '' }) {
  if (!Array.isArray(draft?.sections) || draft.sections.length !== sections.length || draft.sections.some((section) => !Array.isArray(section?.panels) || !section.panels.length)) {
    throw new Error('分镜未包含所有分区 / The script must include every section');
  }
  const characters = new Map(project.characters.map((character) => [character.id, character]));
  const cast = new Map(page.cast.map((entry) => [entry.characterId, entry]));
  // 只露局部的出场不拼完整外观，避免手部特写被补出整个人。
  const wardrobe = (character) => {
    const entry = cast.get(character.id);
    const outfit = character.outfits.find((item) => item.id === (entry?.outfitId || character.defaultOutfitId));
    return [outfit?.tags, entry?.stateTags].filter(Boolean).join(', ');
  };
  const planned = draft.sections.map((section, index) => {
    const { id, width, height, referencePanels } = sections[index];
    if (referencePanels.length && section.panels.length !== referencePanels.length) throw new Error('分镜格数与画布分格不一致 / Panel count differs from the canvas panels');
    const panels = [], instances = [], dialogues = [];
    for (const [offset, panel] of section.panels.entries()) {
      const reference = referencePanels[offset];
      const number = reference?.number ?? offset + 1;
      const panelId = reference?.id ?? (id === 0 ? `p${number}` : `s${id}p${number}`);
      let bounds = reference ? { x: reference.center.x - reference.width / 2, y: reference.center.y - reference.height / 2, width: reference.width, height: reference.height } : null;
      if (!bounds && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(panel.bounds?.[key])) && panel.bounds.width > 0 && panel.bounds.height > 0) {
        const x = clamp01(panel.bounds.x, 0), y = clamp01(panel.bounds.y, 0);
        bounds = { x, y, width: Math.max(0.05, Math.min(1 - x, panel.bounds.width)), height: Math.max(0.05, Math.min(1 - y, panel.bounds.height)) };
      }
      const points = reference?.points || (panel.outline?.length >= 3 ? panel.outline : null);
      panels.push({ id: panelId, number, ...(points && { points }), summary: [text(panel.shot), text(panel.description)].filter(Boolean).join(', '), ...(bounds ? { bounds } : {}) });
      const location = `in panel ${number}${bounds ? ` (${areaName(bounds)})` : ''}`;
      for (const instance of Array.isArray(panel.instances) ? panel.instances : []) {
        const character = characters.get(instance?.characterId);
        if (!text(instance?.prompt) && !character) continue;
        const full = character && instance.visibility !== 'partial';
        const fallback = bounds ? { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 } : { x: 0.5, y: 0.5 };
        instances.push({
          id: `i${instances.length + 1}`, panelId, characterId: character ? character.id : null,
          prompt: [full && character.appearance, full && wardrobe(character), location, text(instance.prompt)].filter(Boolean).join(', '),
          negativePrompt: text(instance.negativePrompt), center: { x: clamp01(instance.center?.x, fallback.x), y: clamp01(instance.center?.y, fallback.y) },
        });
      }
      for (const line of Array.isArray(panel.dialogues) ? panel.dialogues : []) {
        if (!text(line?.text)) continue;
        const order = dialogues.length + 1;
        const type = ['speech', 'narration', 'sfx'].includes(line.type) ? line.type : 'speech';
        dialogues.push({ id: `d${order}`, order, panelId, speakerId: type === 'speech' && characters.has(line.speakerId) ? line.speakerId : null,
          text: text(line.text), type, direction: line.direction === 'vertical' ? 'vertical' : 'horizontal' });
      }
    }
    const preference = page.framePreference || 'auto';
    const requested = section.frameEffect;
    const kind = preference === 'auto' ? requested?.kind : preference;
    let frameEffect = null;
    let edgePrompt = '';
    if (['breakout', 'bleed'].includes(kind)) {
      const panel = panels.find((item) => item.number === requested?.panel);
      if (!panel || !text(requested.subject) || !['top', 'bottom', 'left', 'right'].includes(requested.edge)) {
        throw new Error('分镜缺少越框主体或边线，请重新编排。 / Specify the subject and edge for the panel effect.');
      }
      const { edge, subject } = requested;
      frameEffect = { kind, panelId: panel.id, edge, subject: subject.trim() };
      edgePrompt = kind === 'bleed'
        ? `Panel ${panel.number}: ${subject} extends all the way to the ${edge} edge of the paper and is cropped there. No margin at that paper edge.`
        : `Panel ${panel.number}: ${subject} extends past the ${edge} panel border into the white gutter. It hides the black border behind it. Leave the rest of the border visible.`;
    }
    return {
      id, width, height, panels, instances, dialogues, frameEffect, useCoords: true, characterPromptsComplete: true,
      globalPrompt: [project.visualStyle, text(section.layout), edgePrompt, text(section.scene)].filter(Boolean).join(', '),
      negativePrompt: [project.negativePrompt, text(section.negativePrompt)].filter(Boolean).join(', '),
    };
  });
  // 一页可能由两个生成区域组成。整页字稿只分配一次，同一句不能被两个分区分别补印。
  const reviseText = Boolean(instruction && draft.revisedLettering);
  const noText = project.letteringMode === 'silent' || (project.letteringMode === 'restricted' && page.lettering?.length === 0);
  if (!reviseText && noText) {
    for (const section of planned) section.dialogues = [];
  } else if (!reviseText && page.lettering?.length) {
    const frames = planned.flatMap((section) => section.panels.map((panel) => ({ section, panelId: panel.id })));
    const candidates = planned.flatMap((section) => section.dialogues.map((line) => ({ section, line })));
    for (const section of planned) section.dialogues = [];
    for (const line of page.lettering) {
      const at = candidates.findIndex((item) => item.line.text === line.text && item.line.speakerId === line.speakerId);
      const match = at >= 0 ? candidates.splice(at, 1)[0] : null;
      const fallback = frames[clampInteger(line.panel, 1, frames.length, 1) - 1];
      const section = match?.section || fallback.section;
      const order = section.dialogues.length + 1;
      section.dialogues.push({ id: 'd' + order, order, panelId: match?.line.panelId || fallback.panelId, text: line.text,
        type: line.type, direction: line.direction, speakerId: line.type === 'speech' ? line.speakerId : null });
    }
  }
  const castCharacters = [...new Set([...page.cast.map((entry) => entry.characterId), ...planned.flatMap((section) => section.instances.map((entry) => entry.characterId))])].map((id) => characters.get(id)).filter(Boolean);
  return validateComicAIPlan({
    version: 1, summary: text(draft.summary) || page.beat, storyDraft: page.beat, visualStyle: project.visualStyle,
    characters: castCharacters.map((character) => ({ id: character.id, name: character.name, appearance: [character.appearance, wardrobe(character)].filter(Boolean).join(', ') })),
    sections: planned,
  }, { forGeneration: false });
}

/**
 * 为一页写出可直接生图的分镜；会读取上一页结尾和下一页节拍保证衔接。
 * @param {object} client 浏览器漫画客户端。
 * @param {object} project 漫画项目。
 * @param {string} pageId 要制作的项目页。
 * @param {Array} sections buildComicAISections 得到的画布分区。
 * @param {{imageModel:string, instruction?:string, signal?:AbortSignal}} options 生图模型、修改意见与取消信号。
 * @returns {Promise<{plan:object, summary:string}>} 漫画编排与本页概括。
 */
export async function scriptComicProjectPage(client, project, pageId, sections, { imageModel, instruction = '', signal }) {
  const progress = comicProjectProgress(project);
  const index = progress.pages.findIndex((page) => page.id === pageId);
  if (index < 0) throw new Error('页面不存在 / Page not found');
  const page = progress.pages[index];
  const previous = progress.pages[index - 1];
  const next = progress.pages[index + 1];
  const chapter = progress.chapters.find((item) => item.id === page.chapterId);
  const castIds = new Set(page.cast.map((entry) => entry.characterId));
  const input = {
    writingLanguage: project.writingLanguage, dialogueLanguage: project.language, readingDirection: project.readingDirection,
    imageModel, textLimit: comicTextLimit(imageModel),
    project: { source: project.source, letteringMode: project.letteringMode, title: project.title, genre: project.genre, tone: project.tone, world: project.world, visualStyle: project.visualStyle },
    chapter: chapter && { number: chapter.number, title: chapter.title, summary: chapter.summary, hook: chapter.hook },
    page: { id: page.id, number: page.number, totalPages: progress.estimatedPages, pageInChapter: page.pageInChapter, chapterPages: page.chapterPages,
      beat: page.beat, purpose: page.purpose, layout: page.layout, panelCount: page.panelCount, framePreference: page.framePreference || 'auto', location: page.location, time: page.time,
      cast: page.cast, panelBeats: page.panelBeats, hook: page.hook, dialogue: page.dialogue, lettering: page.lettering },
    previousPage: previous ? { beat: previous.beat, lastPanelBeat: previous.panelBeats?.at(-1), hook: previous.hook, summary: previous.scriptSummary, printedLines: previous.printedLines || previous.lettering?.map((line) => line.text) } : null,
    nextPage: next ? { beat: next.beat, firstPanelBeat: next.panelBeats?.[0] } : null,
    // 外观与服装只供分辨人物和描写局部出场，完整出场时由程序拼接，模型不必重复。
    characters: project.characters.filter((character) => castIds.has(character.id)).map((character) => {
      const entry = page.cast.find((item) => item.characterId === character.id);
      const outfit = character.outfits.find((item) => item.id === entry.outfitId);
      return { id: character.id, name: character.name, personality: character.personality, signature: character.signature,
        appearance: character.appearance, outfit: outfit ? { name: outfit.name, tags: outfit.tags } : null, stateTags: entry.stateTags };
    }),
    items: project.items.map(({ id, kind, name, tags }) => ({ id, kind, name, tags })),
    sections, instruction,
  };
  // 一页可能分两区独立生图，计划格数属于整页。已画的框由编译器按实际几何逐区核对。
  const matchPageCount = page.panelCount >= sections.length && sections.every((section) => !section.referencePanels.length);
  const wrongCount = (draft) => matchPageCount && draft?.sections?.length === sections.length
    && draft.sections.reduce((total, section) => total + (section?.panels?.length ?? 0), 0) !== page.panelCount;
  const needsOpening = project.letteringMode === 'natural' && index === 0 && !instruction;
  const hasOpening = (plan) => plan.sections.flatMap(({ panels, dialogues }) => panels.map(({ id }) =>
    dialogues.some((line) => line.panelId === id && ['speech', 'narration'].includes(line.type))
  )).slice(0, 2).includes(true);
  let draft = await askModel(client, 'script', input, signal);
  let plan = wrongCount(draft) ? null : compileComicPageScript(draft, { project, page, sections, instruction });
  // 格数与开场文字可以在同一次重试中修正。仅改格数不能授权模型替换用户指定的字稿。
  if (!plan || (needsOpening && !hasOpening(plan))) {
    const repair = [instruction,
      !plan && `请按本页计划让所有分区合计输出 ${page.panelCount} 格，每个定格单独占一格，按顺序画全 page.panelBeats。`,
      needsOpening && '把本页现有对白或旁白放进首两格。若没有对白或旁白才补一句，此时 revisedLettering 为 true。逐字保留本页其余字稿。',
    ].filter(Boolean).join('\n');
    draft = await askModel(client, 'script', { ...input, instruction: repair, previousDraft: draft }, signal);
    if (wrongCount(draft)) throw new Error(`本页计划 ${page.panelCount} 格，分镜格数仍不符，请重新编排。 / This page needs ${page.panelCount} panels. Please rescript it.`);
    const canAddOpening = needsOpening && !page.lettering?.some((line) => ['speech', 'narration'].includes(line.type));
    plan = compileComicPageScript(draft, { project, page, sections, instruction: canAddOpening ? repair : instruction });
    if (needsOpening && !hasOpening(plan)) throw new Error('开场缺少对白或旁白，请重新编排本页。 / The opening needs dialogue or a caption. Please rescript it.');
  }
  return { plan, summary: text(draft.summary) };
}

/**
 * 把对话里的修改应用到项目，返回需要继续执行的重新拆页和制作页面请求。
 * @param {object} project 漫画项目。
 * @param {object} result 文字模型返回的修改。
 * @returns {{project:object, followUps:Array<object>}} 修改后的项目与后续任务。
 */
export function applyComicProjectChanges(project, result) {
  const changes = Object.fromEntries(Object.entries(result.project || {}).filter(([, value]) => typeof value === 'string' && value.trim()).map(([key, value]) => [key, value.trim()]));
  project = touch(project, changes);
  const removeCharacters = new Set(strings(result.removeCharacterIds));
  let characters = project.characters.filter((character) => !removeCharacters.has(character.id));
  for (const character of normalizeCharacters(result.characters, characters)) {
    const index = characters.findIndex((item) => item.id === character.id);
    characters = index < 0 ? [...characters, character] : characters.map((item, position) => position === index ? character : item);
  }
  characters = linkCharacters(characters);
  const removeItems = new Set(strings(result.removeItemIds));
  let items = project.items.filter((item) => !removeItems.has(item.id));
  for (const item of normalizeItems(result.items, items)) {
    const index = items.findIndex((entry) => entry.id === item.id);
    items = index < 0 ? [...items, item] : items.map((entry, position) => position === index ? item : entry);
  }
  project = touch(project, { characters, items });
  // 已有画布的页面所属章节不能删除，否则画布页会失去项目归属。
  const madeChapters = new Set(project.pages.filter((page) => KEPT_STATUSES.has(page.status)).map((page) => page.chapterId));
  const removeChapters = new Set(strings(result.removeChapterIds).filter((id) => !madeChapters.has(id)));
  let chapters = project.chapters.filter((chapter) => !removeChapters.has(chapter.id));
  for (const chapter of Array.isArray(result.chapters) ? result.chapters : []) {
    const existing = chapters.find((item) => item.id === chapter.id);
    const id = existing ? existing.id : nextId('ch', [...chapters, ...project.chapters].map((item) => item.id));
    const next = normalizeChapter(chapter, id, project);
    if (existing?.preferredPageCount && next.pageCount === existing.pageCount) next.preferredPageCount = existing.preferredPageCount;
    chapters = existing ? chapters.map((item) => item.id === id ? next : item) : [...chapters, next];
  }
  const characterIds = new Set(characters.map((character) => character.id));
  const pages = project.pages.filter((page) => !removeChapters.has(page.chapterId)).map((page) => {
    const patch = (Array.isArray(result.pages) ? result.pages : []).find((item) => item.id === page.id);
    let next = { ...page, cast: page.cast.filter((entry) => characterIds.has(entry.characterId)) };
    if (FRAME_EFFECTS.includes(patch?.framePreference)) next.framePreference = patch.framePreference;
    if (patch && (page.status === 'planned' || page.status === 'drafted')) {
      const layout = PAGE_LAYOUTS.includes(patch.layout) ? patch.layout : next.layout;
      next = { ...next, ...(typeof patch.dialogue === 'string' && { dialogue: patch.dialogue, lettering: undefined }), layout, beat: text(patch.beat) || next.beat, hook: text(patch.hook) || next.hook,
        panelBeats: Array.isArray(patch.panelBeats) ? strings(patch.panelBeats) : next.panelBeats,
        panelCount: layout === 'standard' ? clampInteger(patch.panelCount ?? next.panelCount, 2, 6, 4) : 1 };
    }
    return next;
  });
  project = touch(project, { chapters, pages });
  const followUps = [];
  for (const entry of Array.isArray(result.replan) ? result.replan.slice(0, 1) : []) {
    if (chapters.some((chapter) => chapter.id === entry.chapterId)) followUps.push({ kind: 'replan', chapterId: entry.chapterId, fromPage: clampInteger(entry.fromPage, 1, 999, 1), instruction: text(entry.instruction) });
  }
  for (const pageId of strings(result.makePageIds)) {
    if (pages.some((page) => page.id === pageId)) followUps.push({ kind: 'make', pageId, instruction: text(result.makeInstruction) });
  }
  return { project, followUps };
}

/**
 * 在当前页之后插入一张空白页面，供用户手动补页；没有当前页时追加到第一章（或新建的第一章）末尾。
 * @param {object} project 漫画项目。
 * @param {string|null} afterPageId 插在哪一页之后。
 * @param {string} writingLanguage 新章节标题使用的语言。
 * @returns {{project:object, pageId:string}} 插入后的项目和新页面编号。
 */
export function insertComicProjectPage(project, afterPageId, writingLanguage = project.writingLanguage) {
  let chapters = project.chapters;
  if (!chapters.length) chapters = [{ ...normalizeChapter({ title: writingLanguage === 'en' ? 'Chapter 1' : '第一章', pageCount: 1 }, 'ch1', project) }];
  const after = project.pages.find((page) => page.id === afterPageId);
  const chapterId = after?.chapterId || chapters[0].id;
  const pageId = nextId('pg', project.pages.map((page) => page.id));
  const page = { ...normalizePage({ layout: 'standard', panelCount: 4 }, pageId, chapterId, project), panelBeats: [] };
  const index = after ? project.pages.indexOf(after) + 1 : project.pages.findLastIndex((entry) => entry.chapterId === chapterId) + 1;
  const pages = [...project.pages.slice(0, index), page, ...project.pages.slice(index)];
  const count = pages.filter((entry) => entry.chapterId === chapterId).length;
  chapters = chapters.map((chapter) => chapter.id === chapterId ? { ...chapter, pageCount: Math.max(chapter.pageCount, count) } : chapter);
  return { project: touch(project, { chapters, pages, currentPageId: pageId }), pageId };
}

/**
 * 处理用户在助手里的修改意见或提问。
 * @param {object} client 浏览器漫画客户端。
 * @param {object} project 漫画项目（已记录本条用户消息）。
 * @param {string} message 用户的新消息。
 * @param {{signal?:AbortSignal}} options 取消信号。
 * @returns {Promise<{project:object, reply:string, followUps:Array<object>}>} 修改后的项目、回复与后续任务。
 */
export async function chatWithComicProject(client, project, message, { signal, availableCanvases = [] } = {}) {
  const result = await askModel(client, 'chat', {
    writingLanguage: project.writingLanguage, dialogueLanguage: project.language, project: compactProject(project),
    availableCanvases,
    recentMessages: project.messages.slice(-9, -1).map(({ role, text: content }) => ({ role, text: content })), message,
  }, signal);
  const { project: changed, followUps } = applyComicProjectChanges(project, result);
  for (const action of followUps) {
    if (action.kind !== 'make') continue;
    const chosen = result.canvasChoices?.find((item) => item.pageId === action.pageId);
    if (chosen && availableCanvases.some((canvas) => canvas.id === chosen.canvasId)) action.canvasId = chosen.canvasId;
  }
  return { project: changed, reply: text(result.reply), followUps };
}
