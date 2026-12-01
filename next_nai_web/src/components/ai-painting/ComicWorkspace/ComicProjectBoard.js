'use client';

import { getReferenceImageLayout } from '../utils/novelAIReferenceParams.mjs';
import { useEffect, useMemo, useState } from 'react';
import { Box, Button, ButtonBase, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Divider, IconButton, MenuItem, Stack, Tab, Tabs, TextField, Tooltip, Typography, useTheme } from '@mui/material';
import { Add, AutoAwesome, ChevronRight, DeleteOutline, EditOutlined, ExpandMore } from '@mui/icons-material';
import { applyComicProjectChanges, comicProjectProgress, nextId } from './comicProjectPlanner.mjs';

import { ComicPromptField, ComicPromptText } from './ComicPrompt';

const MONO = { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 12 };

/** 失焦后才保存的输入框：项目写入浏览器数据库，逐字保存会让长文本输入卡顿。 */
function CommitField({ value, onCommit, mono = false, ...props }) {
  const [draft, setDraft] = useState(value ?? '');
  const [focused, setFocused] = useState(false);
  useEffect(() => { if (!focused) setDraft(value ?? ''); }, [value, focused]);
  const Field = mono ? ComicPromptField : TextField;
  return <Field size="small" fullWidth value={draft} {...props}
    onFocus={() => setFocused(true)} onChange={(event) => setDraft(event.target.value)}
    onBlur={() => { setFocused(false); if (draft !== (value ?? '')) onCommit(draft); }} />;
}

function Section({ title, action, children }) {
  return <Box component="section" sx={{ minWidth: 0 }}>
    <Stack direction="row" alignItems="center" gap={1} sx={{ mb: 1, minHeight: 30 }}>
      <Typography variant="subtitle2" sx={{ fontWeight: 700, flex: 1 }}>{title}</Typography>{action}
    </Stack>
    {children}
  </Box>;
}

const statusColor = { planned: 'default', drafted: 'warning', scripted: 'info', generated: 'success' };

/**
 * 漫画项目看板：分区查看和编辑故事设定、章节与页面、角色卡和设定卡。
 * 剧情页是章节与页面的树：点页面会把它设为全局当前页（画布、助手和右侧页面栏一起跟随），点章节只查看章节信息。
 * 制作类操作集中在助手顶部的当前页操作栏，看板只修改项目数据。
 * @param {object} props project 当前项目；focusedPageId 当前页；onFocusPage 切换当前页；onChange 保存修改；onPlanChapter 规划某章页面；imageModels 可选图像模型。
 * @returns {React.ReactElement} 项目看板。
 */
export default function ComicProjectBoard({ project, language, busy, planningDisabled, imageModels, focusedPageId, onFocusPage, onChange, onPlanChapter }) {
  const w = (zh, en) => language === 'zh' ? zh : en;
  const theme = useTheme();
  const [tab, setTab] = useState('overview');
  const progress = useMemo(() => comicProjectProgress(project), [project]);
  // 树上的选中项：页面跟随全局当前页；点章节时只在看板里查看章节信息。
  const [chapterView, setChapterView] = useState(null);
  const [expanded, setExpanded] = useState(() => new Set());
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [editingCharacter, setEditingCharacter] = useState(null);
  const [editingItem, setEditingItem] = useState(null);
  const page = progress.pages.find((item) => item.id === focusedPageId) || null;
  const chapter = progress.chapters.find((item) => item.id === chapterView) || null;

  useEffect(() => {
    // 当前页从任何地方切换后（右侧页面栏、助手、画布），树展开到这一页并显示页面信息。
    const focused = comicProjectProgress(project).pages.find((item) => item.id === focusedPageId);
    if (!focused) return;
    setChapterView(null); setConfirmRemove(false);
    setExpanded((current) => current.has(focused.chapterId) ? current : new Set([...current, focused.chapterId]));
  }, [focusedPageId]); // eslint-disable-line react-hooks/exhaustive-deps

  const update = (changes) => onChange({ ...project, ...changes, updatedAt: Date.now() });
  const updateChapter = (id, changes) => update({ chapters: project.chapters.map((item) => item.id === id ? { ...item, ...changes } : item) });
  const updatePage = (id, changes) => update({ pages: project.pages.map((item) => item.id === id ? { ...item, ...changes } : item) });
  const character = (id) => project.characters.find((item) => item.id === id);
  const statusLabel = { planned: w('待制作', 'Planned'), drafted: w('已有画布', 'Has canvas'), scripted: w('已编排', 'Scripted'), generated: w('已出图', 'Generated') };
  const layoutLabel = { standard: w('标准页', 'Standard'), splash: w('特写页', 'Splash'), spread: w('跨页', 'Spread') };

  const header = <Box sx={{ px: 2, pt: 1.5, borderBottom: 1, borderColor: 'divider', bgcolor: 'background.paper' }}>
    <Stack direction={{ xs: 'column', md: 'row' }} alignItems={{ md: 'center' }} gap={1}>
      <Typography variant="h6" sx={{ fontSize: 17, fontWeight: 700, flex: 1, minWidth: 0 }} noWrap>{project.title || w('未命名项目', 'Untitled project')}</Typography>
      <Stack direction="row" gap={0.75} flexWrap="wrap" alignItems="center">
        <Chip size="small" label={w(`${progress.chapters.length} 章`, `${progress.chapters.length} chapters`)} />
        <Chip size="small" label={w(`已规划 ${progress.plannedPages} / 约 ${progress.estimatedPages} 页`, `${progress.plannedPages} of ~${progress.estimatedPages} pages planned`)} />
        <Chip size="small" color={progress.generatedPages ? 'success' : 'default'} label={w(`已出图 ${progress.generatedPages}`, `${progress.generatedPages} generated`)} />
      </Stack>
    </Stack>
    <Tabs value={tab} onChange={(_, value) => setTab(value)} variant="scrollable" allowScrollButtonsMobile sx={{ minHeight: 40, '& .MuiTab-root': { minHeight: 40, textTransform: 'none', fontSize: 13 } }}>
      <Tab value="overview" label={w('概览', 'Overview')} />
      <Tab value="story" label={w('剧情与页面', 'Story & pages')} />
      <Tab value="characters" label={`${w('角色', 'Characters')} ${project.characters.length}`} />
      <Tab value="world" label={`${w('设定', 'World')} ${project.items.length}`} />
    </Tabs>
  </Box>;

  const overview = <Box sx={{ p: 2, display: 'grid', gap: 3, gridTemplateColumns: { xs: '1fr', lg: 'minmax(0,1.2fr) minmax(0,1fr)' }, alignItems: 'start' }}>
    <Stack spacing={3} sx={{ minWidth: 0 }}>
      <Section title={w('故事核心', 'Story core')}>
        <Stack spacing={1.5}>
          <CommitField label={w('标题', 'Title')} value={project.title} onCommit={(value) => update({ title: value })} disabled={busy} />
          <CommitField label={w('一句话核心', 'Logline')} value={project.logline} onCommit={(value) => update({ logline: value })} multiline minRows={2} disabled={busy} />
          <CommitField label={w('故事梗概', 'Synopsis')} value={project.synopsis || project.premise} onCommit={(value) => update({ synopsis: value })} multiline minRows={4} maxRows={14} disabled={busy} />
          <Stack direction={{ xs: 'column', sm: 'row' }} gap={1.5}>
            <CommitField label={w('类型', 'Genre')} value={project.genre} onCommit={(value) => update({ genre: value })} disabled={busy} />
            <CommitField label={w('基调', 'Tone')} value={project.tone} onCommit={(value) => update({ tone: value })} disabled={busy} />
            <CommitField label={w('主题', 'Theme')} value={project.theme} onCommit={(value) => update({ theme: value })} disabled={busy} />
          </Stack>
        </Stack>
      </Section>
      {project.acts.length > 0 && <Section title={w('故事结构', 'Structure')}>
        <Box sx={{ display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr', sm: `repeat(${Math.min(4, project.acts.length)}, minmax(0,1fr))` } }}>
          {project.acts.map((act, index) => <Box key={act.id} sx={{ p: 1.25, borderLeft: 3, borderColor: 'primary.main', bgcolor: 'action.hover' }}>
            <Typography variant="caption" color="text.secondary">{index + 1}</Typography>
            <Typography variant="body2" fontWeight={700}>{act.title}</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>{act.summary}</Typography>
          </Box>)}
        </Box>
      </Section>}
      {project.foreshadowing.length > 0 && <Section title={w('伏笔与回收', 'Setups & payoffs')}>
        <Stack divider={<Divider flexItem />}>
          {project.foreshadowing.map((entry, index) => <Box key={index} sx={{ py: 0.75, display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 1, alignItems: 'start' }}>
            <Typography variant="body2">{entry.setup}</Typography><Typography variant="body2" color="text.secondary">→</Typography><Typography variant="body2">{entry.payoff}</Typography>
          </Box>)}
        </Stack>
      </Section>}
    </Stack>
    <Stack spacing={3} sx={{ minWidth: 0 }}>
      <Section title={w('画面', 'Visuals')}>
        <Stack spacing={1.5}>
          <Tooltip title={w('画师串与画风标签，每页提示词都以它开头', 'Artist and style tags placed at the start of every page prompt')} placement="top-start">
            <Box><CommitField label={w('画风', 'Style')} value={project.visualStyle} onCommit={(value) => update({ visualStyle: value })} multiline minRows={3} mono disabled={busy} /></Box>
          </Tooltip>
          <CommitField label={w('负面提示词', 'Negative prompt')} value={project.negativePrompt} onCommit={(value) => update({ negativePrompt: value })} multiline minRows={2} mono disabled={busy} />
          <Stack direction={{ xs: 'column', sm: 'row' }} gap={1.5}>
            <TextField select size="small" fullWidth label={w('对白语言', 'Dialogue language')} value={project.language} disabled={busy} onChange={(event) => update({ language: event.target.value })}>
              {[['zh', '中文'], ['en', 'English'], ['ja', '日本語']].map(([value, label]) => <MenuItem key={value} value={value}>{label}</MenuItem>)}
            </TextField>
            <TextField select size="small" fullWidth label={w('阅读方向', 'Reading direction')} value={project.readingDirection} disabled={busy} onChange={(event) => update({ readingDirection: event.target.value })}>
              <MenuItem value="ltr">{w('从左到右', 'Left to right')}</MenuItem><MenuItem value="rtl">{w('从右到左', 'Right to left')}</MenuItem>
            </TextField>
            <TextField select size="small" fullWidth label={w('图像模型', 'Image model')} value={imageModels.some(({ value }) => value === project.imageModel) ? project.imageModel : imageModels[0]?.value || ''} disabled={busy || !imageModels.length}
              onChange={(event) => update({ imageModel: event.target.value })}>
              {imageModels.map(({ value, label }) => <MenuItem key={value} value={value}>{label}</MenuItem>)}
            </TextField>
          </Stack>
        </Stack>
      </Section>
      <Section title={w('世界观', 'World')}>
        <CommitField value={project.world} onCommit={(value) => update({ world: value })} multiline minRows={3} maxRows={10} disabled={busy} slotProps={{ htmlInput: { 'aria-label': w('世界观', 'World') } }} />
      </Section>
      <Section title={w('原始输入', 'Original input')}>
        <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 160, overflowY: 'auto', ...(project.inputType === 'prompt' ? MONO : {}) }} component="div">{project.inputType === 'prompt' ? <ComicPromptText text={project.source} /> : project.source}</Typography>
      </Section>
    </Stack>
  </Box>;

  const pageDetail = page && <Box sx={{ minWidth: 0, maxWidth: 880 }}>
    <Stack direction="row" alignItems="center" gap={1} sx={{ mb: 2 }}>
      <Typography fontWeight={700} sx={{ flex: 1 }}>{w(`第 ${page.number} 页`, `Page ${page.number}`)}<Typography component="span" variant="body2" color="text.secondary">{w(` · 第 ${page.chapterNumber} 章 ${page.pageInChapter}/${page.chapterPages}`, ` · Chapter ${page.chapterNumber}, ${page.pageInChapter}/${page.chapterPages}`)}</Typography></Typography>
      <Chip size="small" color={statusColor[page.status]} label={statusLabel[page.status]} />
      {confirmRemove
        ? <><Button size="small" onClick={() => setConfirmRemove(false)}>{w('取消', 'Cancel')}</Button>
          <Tooltip title={page.comicPageId ? w('页面的画布会保留在右侧“未分配画布”中', 'Its canvas is kept under Unassigned canvases') : ''}>
            <Button size="small" color="error" variant="contained" onClick={() => { setConfirmRemove(false); update({ pages: project.pages.filter((item) => item.id !== page.id), currentPageId: null }); }}>{w('确认删除', 'Delete')}</Button>
          </Tooltip></>
        : <Tooltip title={w('删除这一页', 'Delete this page')}><span><IconButton size="small" aria-label={w('删除这一页', 'Delete this page')} disabled={busy} onClick={() => setConfirmRemove(true)}><DeleteOutline fontSize="small" /></IconButton></span></Tooltip>}
    </Stack>
    <Stack spacing={1.5}>
      <CommitField label={w('本页节拍', 'Page beat')} value={page.beat} onCommit={(value) => updatePage(page.id, { beat: value })} multiline minRows={2} disabled={busy} />
      <Stack direction="row" gap={1.5}>
        <TextField select size="small" fullWidth label={w('版式', 'Layout')} value={page.layout} disabled={busy}
          onChange={(event) => updatePage(page.id, { layout: event.target.value, panelCount: event.target.value === 'standard' ? Math.max(2, page.panelCount) : 1 })}>
          {Object.entries(layoutLabel).map(([value, label]) => <MenuItem key={value} value={value}>{label}</MenuItem>)}
        </TextField>
        <TextField select size="small" fullWidth label={w('格数', 'Panels')} value={page.panelCount} disabled={busy || page.layout !== 'standard'}
          onChange={(event) => updatePage(page.id, { panelCount: Number(event.target.value) })}>
          {(page.layout === 'standard' ? [2, 3, 4, 5, 6] : [1]).map((count) => <MenuItem key={count} value={count}>{count}</MenuItem>)}
        </TextField>
      </Stack>
      <TextField select size="small" fullWidth label={w('框线表现', 'Panel border effect')} value={page.framePreference || 'auto'} disabled={busy}
        helperText={page.comicPageId && (page.scriptedFramePreference || 'auto') !== (page.framePreference || 'auto') ? w('重新编排本页后生效。', 'Rescript this page to apply the change.') : undefined}
        onChange={(event) => updatePage(page.id, { framePreference: event.target.value })}>
        {[['auto', w('由助手按剧情选择', 'Choose for the scene')], ['breakout', w('破框 · 主体越过格线', 'Breakout · cross a panel border')],
          ['bleed', w('出血 · 画到纸边', 'Bleed · extend to the paper edge')], ['contained', w('格内构图', 'Stay inside the frame')]].map(([value, label]) => <MenuItem key={value} value={value}>{label}</MenuItem>)}
      </TextField>
      <Stack direction="row" gap={1.5}>
        <CommitField label={w('地点', 'Location')} value={page.location} onCommit={(value) => updatePage(page.id, { location: value })} disabled={busy} />
        <CommitField label={w('时间', 'Time')} value={page.time} onCommit={(value) => updatePage(page.id, { time: value })} disabled={busy} />
      </Stack>
      <CommitField label={w('每格简述（一行一格）', 'Panel beats (one per line)')} value={page.panelBeats.join('\n')} multiline minRows={3} disabled={busy}
        onCommit={(value) => updatePage(page.id, { panelBeats: value.split('\n').map((line) => line.trim()).filter(Boolean) })} />
      <CommitField label={w('翻页钩子', 'Page-turn hook')} value={page.hook} onCommit={(value) => updatePage(page.id, { hook: value })} disabled={busy} />
      <CommitField label={w('对白要点', 'Dialogue notes')} value={page.dialogue} onCommit={(value) => updatePage(page.id, { dialogue: value, lettering: undefined })} multiline disabled={busy} />
      <Box>
        <Stack direction="row" alignItems="center" sx={{ mb: 0.75 }}>
          <Typography variant="body2" fontWeight={700} sx={{ flex: 1 }}>{w('出场人物', 'Cast')}</Typography>
          <TextField select size="small" value="" disabled={busy} sx={{ minWidth: 140 }} slotProps={{ select: { displayEmpty: true, inputProps: { 'aria-label': w('添加出场人物', 'Add cast member') } } }}
            onChange={(event) => { const added = character(event.target.value); if (added) updatePage(page.id, { cast: [...page.cast, { characterId: added.id, outfitId: added.defaultOutfitId, stateTags: '' }] }); }}>
            <MenuItem value="" disabled>{w('添加人物', 'Add character')}</MenuItem>
            {project.characters.filter((item) => !page.cast.some((entry) => entry.characterId === item.id)).map((item) => <MenuItem key={item.id} value={item.id}>{item.name}</MenuItem>)}
          </TextField>
        </Stack>
        <Stack divider={<Divider flexItem />} sx={{ borderTop: 1, borderBottom: 1, borderColor: 'divider' }}>
          {page.cast.map((entry) => {
            const member = character(entry.characterId);
            const changeEntry = (changes) => updatePage(page.id, { cast: page.cast.map((item) => item.characterId === entry.characterId ? { ...item, ...changes } : item) });
            return <Box key={entry.characterId} sx={{ py: 1, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '110px minmax(0,1fr) minmax(0,1fr) auto' }, gap: 1, alignItems: 'center' }}>
              <Typography variant="body2" fontWeight={600} noWrap>{member?.name}</Typography>
              <TextField select size="small" label={w('服装', 'Outfit')} value={entry.outfitId || ''} disabled={busy || !member?.outfits.length} onChange={(event) => changeEntry({ outfitId: event.target.value })}>
                {member?.outfits.map((outfit) => <MenuItem key={outfit.id} value={outfit.id}>{outfit.name}</MenuItem>)}
              </TextField>
              <CommitField label={w('临时状态标签', 'State tags')} value={entry.stateTags} onCommit={(value) => changeEntry({ stateTags: value })} mono disabled={busy} />
              <IconButton size="small" aria-label={w(`移除 ${member?.name}`, `Remove ${member?.name}`)} disabled={busy} onClick={() => updatePage(page.id, { cast: page.cast.filter((item) => item.characterId !== entry.characterId) })}><DeleteOutline fontSize="small" /></IconButton>
            </Box>;
          })}
          {!page.cast.length && <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>{w('无人物出场', 'No characters')}</Typography>}
        </Stack>
      </Box>
      {page.scriptSummary && <Typography variant="body2" color="text.secondary">{w('分镜概括：', 'Script: ')}{page.scriptSummary}</Typography>}
    </Stack>
  </Box>;

  // 章节-页面树：章节可展开收起，页面直接挂在章节下面。
  const tree = <Box component="nav" aria-label={w('章节与页面', 'Chapters and pages')} sx={{ borderRight: { md: 1 }, borderBottom: { xs: 1, md: 0 }, borderColor: 'divider', bgcolor: 'action.hover', py: 1, overflowY: 'auto', maxHeight: { xs: 280, md: 'none' } }}>
    {progress.chapters.map((item) => {
      const open = expanded.has(item.id);
      const pages = progress.pages.filter((entry) => entry.chapterId === item.id);
      return <Box key={item.id}>
        <Stack direction="row" alignItems="center" sx={{ px: 0.5, bgcolor: chapter?.id === item.id ? 'background.paper' : 'transparent' }}>
          <IconButton size="small" aria-label={open ? w('收起章节', 'Collapse chapter') : w('展开章节', 'Expand chapter')} aria-expanded={open}
            onClick={() => setExpanded((current) => { const next = new Set(current); if (open) next.delete(item.id); else next.add(item.id); return next; })}>
            {open ? <ExpandMore fontSize="small" /> : <ChevronRight fontSize="small" />}
          </IconButton>
          <ButtonBase onClick={() => { setChapterView(item.id); setExpanded((current) => new Set([...current, item.id])); }} aria-current={chapter?.id === item.id ? 'true' : undefined}
            sx={{ flex: 1, minWidth: 0, justifyContent: 'flex-start', textAlign: 'left', py: 0.9, pr: 1 }}>
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="body2" fontWeight={700} noWrap>{w(`第 ${item.number} 章`, `Chapter ${item.number}`)} · {item.title}</Typography>
              <Typography variant="caption" color="text.secondary">{item.pageTotal ? w(`${item.pageTotal} 页`, `${item.pageTotal} pages`) : w(`约 ${item.pageCount} 页 · 未拆页`, `~${item.pageCount} pages · not planned`)}</Typography>
            </Box>
          </ButtonBase>
        </Stack>
        {open && pages.map((entry) => {
          const selected = !chapter && entry.id === page?.id;
          return <ButtonBase key={entry.id} onClick={() => { setChapterView(null); onFocusPage(entry.id); }} aria-current={selected ? 'page' : undefined}
            sx={{ display: 'grid', gridTemplateColumns: '42px minmax(0,1fr) 10px', gap: 0.75, alignItems: 'center', width: '100%', textAlign: 'left', pl: 4.5, pr: 1.25, py: 0.6,
              bgcolor: selected ? 'action.selected' : 'transparent', borderLeft: 3, borderColor: selected ? 'primary.main' : 'transparent', '&:hover': { bgcolor: 'action.hover' } }}>
            <Typography variant="caption" fontWeight={700}>P{entry.number}{entry.lastNumber > entry.number ? '–' + entry.lastNumber : ''}</Typography>
            <Typography variant="caption" color="text.secondary" noWrap>{entry.beat || w('（未填写节拍）', '(no beat yet)')}</Typography>
            <Tooltip title={statusLabel[entry.status]}><Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.status === 'planned' ? 'action.disabled' : `${statusColor[entry.status]}.main` }} /></Tooltip>
          </ButtonBase>;
        })}
        {open && !pages.length && <Typography variant="caption" color="text.secondary" component="div" sx={{ pl: 5.5, py: 0.6 }}>{w('未拆页', 'Not planned')}</Typography>}
      </Box>;
    })}
  </Box>;

  const story = <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '260px minmax(0,1fr)' }, minHeight: '100%', alignItems: 'stretch' }}>
    {tree}
    <Box sx={{ p: 2, minWidth: 0 }}>
      {!chapter && !page && <Typography variant="body2" color="text.secondary">{w('在左侧选择章节或页面。', 'Choose a chapter or page on the left.')}</Typography>}
      {!chapter && pageDetail}
      {chapter && <Box sx={{ maxWidth: 880 }}><Section title={w(`第 ${chapter.number} 章 · ${chapter.title}`, `Chapter ${chapter.number} · ${chapter.title}`)} action={<Button size="small" startIcon={<AutoAwesome />} disabled={busy || planningDisabled}
        onClick={() => onPlanChapter(chapter.id)}>{chapter.pageTotal ? w('重新规划未制作页面', 'Replan unmade pages') : w('规划本章页面', 'Plan pages')}</Button>}>
        <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: { xs: '1fr', lg: 'repeat(2, minmax(0,1fr))' } }}>
          <TextField type="number" size="small" label={w('本章预计页数', 'Chapter page budget')} key={chapter.id + ':' + chapter.pageCount} defaultValue={chapter.pageCount}
            disabled={busy} slotProps={{ htmlInput: { min: 1, max: 40 } }} onBlur={(event) => {
              const value = Number(event.target.value);
              if (Number.isInteger(value) && value >= 1 && value <= 40 && value !== chapter.pageCount) updateChapter(chapter.id, { pageCount: value, preferredPageCount: value });
              else event.target.value = chapter.pageCount;
            }} />
          <CommitField label={w('本章概要', 'Summary')} value={chapter.summary} onCommit={(value) => updateChapter(chapter.id, { summary: value })} multiline minRows={2} disabled={busy} />
          <CommitField label={w('目标与冲突', 'Goal and conflict')} value={[chapter.goal, chapter.conflict].filter(Boolean).join('\n')} multiline minRows={2} disabled={busy}
            onCommit={(value) => { const [goal = '', ...rest] = value.split('\n'); updateChapter(chapter.id, { goal, conflict: rest.join('\n') }); }} />
          <CommitField label={w('转折', 'Turn')} value={chapter.turn} onCommit={(value) => updateChapter(chapter.id, { turn: value })} disabled={busy} />
          <CommitField label={w('结尾钩子', 'Ending hook')} value={chapter.hook} onCommit={(value) => updateChapter(chapter.id, { hook: value })} disabled={busy} />
        </Box>
      </Section></Box>}
    </Box>
  </Box>;

  const characters = <Box sx={{ p: 2 }}>
    {project.characters.length > 1 && <Section title={w('关系网', 'Relationships')}><RelationshipGraph characters={project.characters} theme={theme} /></Section>}
    <Section title={w('角色卡', 'Character cards')} action={<Button size="small" startIcon={<Add />} disabled={busy}
      onClick={() => setEditingCharacter({ id: nextId('c', project.characters.map((item) => item.id)), name: '', role: '', personality: '', want: '', need: '', flaw: '', arc: '', appearance: 'girl, ', signature: '', outfits: [], defaultOutfitId: null, relationships: [] })}>{w('新建角色', 'New character')}</Button>}>
      <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
        {project.characters.map((item) => <Box key={item.id} component="article" sx={{ p: 1.5, border: 1, borderColor: 'divider', borderRadius: 1.5, bgcolor: 'background.paper', minWidth: 0 }}>
          <Stack direction="row" alignItems="center" gap={1}>
            <Typography fontWeight={700} noWrap sx={{ flex: 1 }}>{item.name}</Typography>
            {item.role && <Chip size="small" label={item.role} />}
            <IconButton size="small" aria-label={w(`编辑 ${item.name}`, `Edit ${item.name}`)} disabled={busy} onClick={() => setEditingCharacter(item)}><EditOutlined fontSize="small" /></IconButton>
          </Stack>
          {item.personality && <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>{item.personality}</Typography>}
          <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 1 }}>{w('固定外观', 'Fixed appearance')}</Typography>
          <Typography sx={{ ...MONO, overflowWrap: 'anywhere' }} component="div"><ComicPromptText text={item.appearance} /></Typography>
          {item.outfits.map((outfit) => <Box key={outfit.id} sx={{ mt: 0.75 }}>
            <Typography variant="caption" color="text.secondary">{outfit.name}{outfit.id === item.defaultOutfitId ? w(' · 默认', ' · default') : ''}</Typography>
            <Typography sx={{ ...MONO, overflowWrap: 'anywhere' }} component="div"><ComicPromptText text={outfit.tags} /></Typography>
          </Box>)}
          {item.arc && <Typography variant="body2" sx={{ mt: 1 }}><Typography component="span" variant="caption" color="text.secondary">{w('成长弧线 ', 'Arc ')}</Typography>{item.arc}</Typography>}
        </Box>)}
      </Box>
    </Section>
  </Box>;

  const kindLabel = { item: w('物品', 'Items'), location: w('地点', 'Locations'), term: w('名词', 'Terms') };
  const world = <Box sx={{ p: 2 }}>
    <Stack spacing={3}>
      {Object.entries(kindLabel).map(([kind, label]) => <Section key={kind} title={label} action={<Button size="small" startIcon={<Add />} disabled={busy}
        onClick={() => setEditingItem({ id: nextId('i', project.items.map((item) => item.id)), kind, name: '', description: '', tags: '' })}>{w('新建', 'New')}</Button>}>
        <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
          {project.items.filter((item) => item.kind === kind).map((item) => <Box key={item.id} component="article" sx={{ p: 1.5, border: 1, borderColor: 'divider', borderRadius: 1.5, bgcolor: 'background.paper', minWidth: 0 }}>
            <Stack direction="row" alignItems="center"><Typography fontWeight={700} noWrap sx={{ flex: 1 }}>{item.name}</Typography>
              <IconButton size="small" aria-label={w(`编辑 ${item.name}`, `Edit ${item.name}`)} disabled={busy} onClick={() => setEditingItem(item)}><EditOutlined fontSize="small" /></IconButton></Stack>
            {item.description && <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>{item.description}</Typography>}
            {item.tags && <Typography sx={{ ...MONO, mt: 0.75, overflowWrap: 'anywhere' }} component="div"><ComicPromptText text={item.tags} /></Typography>}
          </Box>)}
        </Box>
        {!project.items.some((item) => item.kind === kind) && <Typography variant="body2" color="text.secondary">{w('暂无', 'None')}</Typography>}
      </Section>)}
    </Stack>
  </Box>;

  return <Box data-testid="comic-project-board" sx={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, bgcolor: 'background.default' }}>
    {header}
    <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
      {tab === 'overview' && overview}
      {tab === 'story' && story}
      {tab === 'characters' && characters}
      {tab === 'world' && world}
    </Box>
    {editingCharacter && <CharacterDialog character={editingCharacter} characters={project.characters} language={language}
      onClose={() => setEditingCharacter(null)}
      onDelete={project.characters.some((item) => item.id === editingCharacter.id) ? () => { onChange(applyComicProjectChanges(project, { removeCharacterIds: [editingCharacter.id] }).project); setEditingCharacter(null); } : null}
      onSave={(next) => { onChange(applyComicProjectChanges(project, { characters: [next] }).project); setEditingCharacter(null); }} />}
    {editingItem && <ItemDialog item={editingItem} language={language} onClose={() => setEditingItem(null)}
      onDelete={project.items.some((item) => item.id === editingItem.id) ? () => { onChange(applyComicProjectChanges(project, { removeItemIds: [editingItem.id] }).project); setEditingItem(null); } : null}
      onSave={(next) => { onChange(applyComicProjectChanges(project, { items: [next] }).project); setEditingItem(null); }} />}
  </Box>;
}

/** 环形排布的人物关系图，连线文字来自角色卡里的关系描述。 */
function RelationshipGraph({ characters, theme }) {
  const size = 360, radius = 130, center = size / 2;
  // 从左侧开始排布：两人时左右并排，关系文字横向书写不会压在连线上。
  const points = new Map(characters.map((item, index) => {
    const angle = Math.PI + (index / characters.length) * Math.PI * 2;
    return [item.id, { x: center + Math.cos(angle) * radius, y: center + Math.sin(angle) * radius }];
  }));
  const edges = characters.flatMap((item) => item.relationships.map((relation) => ({ from: points.get(item.id), to: points.get(relation.targetId), label: relation.relation, key: `${item.id}-${relation.targetId}` })))
    .filter((edge) => edge.from && edge.to);
  return <Box sx={{ mb: 3, display: 'flex', justifyContent: 'center', bgcolor: 'action.hover', borderRadius: 1.5 }}>
    <Box component="svg" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="relationships" sx={{ width: '100%', maxWidth: 420, height: 'auto', display: 'block' }}>
      <defs><marker id="comic-relation-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill={theme.palette.text.secondary} /></marker></defs>
      {edges.map((edge) => {
        const dx = edge.to.x - edge.from.x, dy = edge.to.y - edge.from.y, length = Math.hypot(dx, dy) || 1;
        // 起止点让出节点圆的半径，双向关系各自偏移，避免两条线重叠。
        const offset = { x: -dy / length * 5, y: dx / length * 5 };
        const from = { x: edge.from.x + dx / length * 24 + offset.x, y: edge.from.y + dy / length * 24 + offset.y };
        const to = { x: edge.to.x - dx / length * 26 + offset.x, y: edge.to.y - dy / length * 26 + offset.y };
        return <g key={edge.key}>
          <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke={theme.palette.text.secondary} strokeWidth={1.2} markerEnd="url(#comic-relation-arrow)"><title>{edge.label}</title></line>
          <text x={(from.x + to.x) / 2 + offset.x * 3} y={(from.y + to.y) / 2 + offset.y * 3 + 3} fontSize={10} textAnchor="middle" fill={theme.palette.text.primary}>{edge.label.length > 8 ? `${edge.label.slice(0, 8)}…` : edge.label}</text>
        </g>;
      })}
      {characters.map((item) => {
        const point = points.get(item.id);
        return <g key={item.id}>
          <circle cx={point.x} cy={point.y} r={22} fill={theme.palette.primary.main} />
          <text x={point.x} y={point.y + 4} fontSize={11} fontWeight={700} textAnchor="middle" fill={theme.palette.primary.contrastText}>{item.name.length > 4 ? `${item.name.slice(0, 4)}…` : item.name}</text>
        </g>;
      })}
    </Box>
  </Box>;
}

function CharacterDialog({ character, characters, language, onClose, onSave, onDelete }) {
  const w = (zh, en) => language === 'zh' ? zh : en;
  const [referenceError, setReferenceError] = useState('');
  const [draft, setDraft] = useState(character);
  const field = (key, label, props = {}) => <TextField size="small" fullWidth label={label} value={draft[key]} onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} {...props} />;
  const setOutfit = (id, changes) => setDraft({ ...draft, outfits: draft.outfits.map((outfit) => outfit.id === id ? { ...outfit, ...changes } : outfit) });
  const setRelation = (index, changes) => setDraft({ ...draft, relationships: draft.relationships.map((relation, position) => position === index ? { ...relation, ...changes } : relation) });
  return <Dialog open onClose={onClose} fullWidth maxWidth="md" aria-labelledby="comic-character-title">
    <DialogTitle id="comic-character-title">{draft.name || w('新角色', 'New character')}</DialogTitle>
    <DialogContent dividers>
      <Stack spacing={2}>
        <Stack direction={{ xs: 'column', sm: 'row' }} gap={1.5}>{field('name', w('名字', 'Name'))}{field('role', w('定位', 'Role'))}</Stack>
        <ComicPromptField label={w('固定外观标签', 'Fixed appearance tags')} value={draft.appearance} minRows={2} onChange={(event) => setDraft({ ...draft, appearance: event.target.value })} />
        <Box>
          <Stack direction="row" alignItems="center" sx={{ mb: 1 }}>
            <Typography variant="body2" fontWeight={700} sx={{ flex: 1 }}>{w('服装', 'Outfits')}</Typography>
            <Button size="small" startIcon={<Add />} onClick={() => setDraft({ ...draft, outfits: [...draft.outfits, { id: nextId('o', draft.outfits.map((outfit) => outfit.id)), name: '', tags: '' }] })}>{w('添加服装', 'Add outfit')}</Button>
          </Stack>
          <Stack spacing={1}>
            {draft.outfits.map((outfit) => <Stack key={outfit.id} direction={{ xs: 'column', sm: 'row' }} gap={1} alignItems={{ sm: 'center' }}>
              <TextField size="small" label={w('名称', 'Name')} value={outfit.name} onChange={(event) => setOutfit(outfit.id, { name: event.target.value })} sx={{ width: { sm: 140 } }} />
              <ComicPromptField label={w('标签', 'Tags')} value={outfit.tags} onChange={(event) => setOutfit(outfit.id, { tags: event.target.value })} slotProps={{ htmlInput: { style: MONO } }} />
              <Tooltip title={w('设为默认服装', 'Use as default outfit')}><Chip size="small" clickable color={draft.defaultOutfitId === outfit.id ? 'primary' : 'default'} label={w('默认', 'Default')} onClick={() => setDraft({ ...draft, defaultOutfitId: outfit.id })} /></Tooltip>
              <IconButton size="small" aria-label={w('删除服装', 'Delete outfit')} onClick={() => setDraft({ ...draft, outfits: draft.outfits.filter((item) => item.id !== outfit.id), defaultOutfitId: draft.defaultOutfitId === outfit.id ? null : draft.defaultOutfitId })}><DeleteOutline fontSize="small" /></IconButton>
            </Stack>)}
          </Stack>
        </Box>
        <Divider />
        <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0,1fr))' } }}>
          {field('personality', w('性格', 'Personality'), { multiline: true })}{field('signature', w('区分特征', 'Signature traits'), { multiline: true })}
          {field('want', w('想要什么', 'Want'), { multiline: true })}{field('need', w('真正需要', 'Need'), { multiline: true })}
          {field('flaw', w('缺点', 'Flaw'), { multiline: true })}{field('arc', w('成长弧线', 'Arc'), { multiline: true })}
        </Box>
        <Box>
          <Stack direction="row" alignItems="center" sx={{ mb: 1 }}>
            <Typography variant="body2" fontWeight={700} sx={{ flex: 1 }}>{w('关系', 'Relationships')}</Typography>
            <Button size="small" startIcon={<Add />} disabled={characters.filter((item) => item.id !== draft.id).length === 0}
              onClick={() => setDraft({ ...draft, relationships: [...draft.relationships, { targetId: characters.find((item) => item.id !== draft.id).id, relation: '', tension: '' }] })}>{w('添加关系', 'Add relationship')}</Button>
          </Stack>
          <Stack spacing={1}>
            {draft.relationships.map((relation, index) => <Stack key={index} direction={{ xs: 'column', sm: 'row' }} gap={1} alignItems={{ sm: 'center' }}>
              <TextField select size="small" label={w('对象', 'With')} value={relation.targetId} onChange={(event) => setRelation(index, { targetId: event.target.value })} sx={{ width: { sm: 140 } }}>
                {characters.filter((item) => item.id !== draft.id).map((item) => <MenuItem key={item.id} value={item.id}>{item.name}</MenuItem>)}
              </TextField>
              <TextField size="small" fullWidth label={w('关系', 'Relation')} value={relation.relation} onChange={(event) => setRelation(index, { relation: event.target.value })} />
              <TextField size="small" fullWidth label={w('张力', 'Tension')} value={relation.tension} onChange={(event) => setRelation(index, { tension: event.target.value })} />
              <IconButton size="small" aria-label={w('删除关系', 'Delete relationship')} onClick={() => setDraft({ ...draft, relationships: draft.relationships.filter((_, position) => position !== index) })}><DeleteOutline fontSize="small" /></IconButton>
            </Stack>)}
          </Stack>
        </Box>
      </Stack>
    </DialogContent>
    <Box sx={{ px: 3, py: 1 }}>
      <Button component="label" size="small">{w('绑定角色参考图', 'Attach character reference')}
        <input type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={async (event) => {
          const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
          try {
            const bitmap = await createImageBitmap(file);
            const size = getReferenceImageLayout(bitmap.width, bitmap.height, true);
            const canvas = document.createElement('canvas'); canvas.width = size.canvasWidth; canvas.height = size.canvasHeight;
            canvas.getContext('2d').drawImage(bitmap, size.x, size.y, size.drawWidth, size.drawHeight); bitmap.close();
            const src = canvas.toDataURL('image/png');
            setDraft((item) => ({ ...item, reference: { src, enabled: false } })); setReferenceError('');
          } catch { setReferenceError(w('无法读取参考图。', 'Could not read the reference image.')); }
        }} /></Button>
      {draft.reference && <Stack direction="row" alignItems="center" spacing={1}>
        <Box component="img" src={draft.reference.src} alt={draft.name} sx={{ width: 48, height: 48, objectFit: 'contain' }} />
        <Button size="small" variant={draft.reference.enabled ? 'contained' : 'outlined'} aria-pressed={Boolean(draft.reference.enabled)}
          onClick={() => setDraft({ ...draft, reference: { ...draft.reference, enabled: !draft.reference.enabled } })}>{draft.reference.enabled ? w('出场时使用参考图', 'Reference enabled') : w('启用出场参考', 'Enable reference')}</Button>
      </Stack>}
      {referenceError && <Typography color="error" variant="caption">{referenceError}</Typography>}
    </Box>
    <DialogActions>
      {onDelete && <Button color="error" startIcon={<DeleteOutline />} onClick={onDelete} sx={{ mr: 'auto' }}>{w('删除角色', 'Delete character')}</Button>}
      <Button onClick={onClose}>{w('取消', 'Cancel')}</Button>
      <Button variant="contained" disabled={!draft.name.trim() || !draft.appearance.trim()} onClick={() => onSave(draft)}>{w('保存', 'Save')}</Button>
    </DialogActions>
  </Dialog>;
}

function ItemDialog({ item, language, onClose, onSave, onDelete }) {
  const w = (zh, en) => language === 'zh' ? zh : en;
  const [draft, setDraft] = useState(item);
  return <Dialog open onClose={onClose} fullWidth maxWidth="sm" aria-labelledby="comic-item-title">
    <DialogTitle id="comic-item-title">{draft.name || w('新设定', 'New entry')}</DialogTitle>
    <DialogContent dividers>
      <Stack spacing={2}>
        <Stack direction="row" gap={1.5}>
          <TextField select size="small" label={w('类型', 'Kind')} value={draft.kind} onChange={(event) => setDraft({ ...draft, kind: event.target.value })} sx={{ width: 130 }}>
            <MenuItem value="item">{w('物品', 'Item')}</MenuItem><MenuItem value="location">{w('地点', 'Location')}</MenuItem><MenuItem value="term">{w('名词', 'Term')}</MenuItem>
          </TextField>
          <TextField size="small" fullWidth label={w('名称', 'Name')} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </Stack>
        <TextField size="small" fullWidth multiline minRows={2} label={w('说明', 'Description')} value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
        <ComicPromptField label={w('画面标签', 'Visual tags')} value={draft.tags} onChange={(event) => setDraft({ ...draft, tags: event.target.value })} slotProps={{ htmlInput: { style: MONO } }} />
      </Stack>
    </DialogContent>
    <DialogActions>
      {onDelete && <Button color="error" startIcon={<DeleteOutline />} onClick={onDelete} sx={{ mr: 'auto' }}>{w('删除', 'Delete')}</Button>}
      <Button onClick={onClose}>{w('取消', 'Cancel')}</Button>
      <Button variant="contained" disabled={!draft.name.trim()} onClick={() => onSave(draft)}>{w('保存', 'Save')}</Button>
    </DialogActions>
  </Dialog>;
}
