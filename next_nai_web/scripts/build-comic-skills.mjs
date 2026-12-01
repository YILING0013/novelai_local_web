/**
 * 把 .claude/skills 里的漫画技能编译成浏览器可直接导入的 JSON。
 * 技能 Markdown 是唯一来源；修改技能后运行 npm run build:comic-skills，测试会检查两者一致。
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const COMIC_SKILL_NAMES = ['novelai-prompt', 'comic-storyboard'];
export const COMIC_SKILLS_OUTPUT = join(root, 'src/components/ai-painting/ComicWorkspace/comic-skills.json');

// 前置信息只供 Claude Code 判断何时加载技能，运行时提示词只需要正文。
const readMarkdown = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n+/, '').trim();

/**
 * 读取全部漫画技能，返回运行时提示词使用的正文和参考资料。
 * @returns {object} 以技能名为键，每项含 body 与按文件名排列的 references。
 */
export function compileComicSkills() {
  return Object.fromEntries(COMIC_SKILL_NAMES.map((name) => {
    const directory = join(root, '.claude/skills', name);
    const references = Object.fromEntries(readdirSync(join(directory, 'references')).filter((file) => file.endsWith('.md')).sort()
      .map((file) => [file.replace(/\.md$/, ''), readMarkdown(join(directory, 'references', file))]));
    return [name, { body: readMarkdown(join(directory, 'SKILL.md')), references }];
  }));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(COMIC_SKILLS_OUTPUT, `${JSON.stringify(compileComicSkills(), null, 2)}\n`);
  console.log(`已写入 ${COMIC_SKILLS_OUTPUT}`);
}
