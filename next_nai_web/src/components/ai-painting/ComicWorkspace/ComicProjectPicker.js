'use client';

import { useState } from 'react';
import { Box, Button, Divider, List, ListItemButton, ListItemIcon, ListItemText, Popover, TextField } from '@mui/material';
import { Add, Check, Close, DeleteOutline, ExpandMore, FolderOutlined } from '@mui/icons-material';

/**
 * 编排面板顶部的项目管理：显示当前项目，展开后可搜索切换、新建项目、改为独立画布或删除当前项目。
 * @param {object} props projects 全部项目；activeProjectId 当前项目；creating 是否正在新建；onSelect(id|null) 切换；onCreate 新建；onDelete(project) 删除。
 * @returns {React.ReactElement} 项目按钮与下拉面板。
 */
export default function ComicProjectPicker({ projects, activeProjectId, creating, language, disabled, onSelect, onCreate, onDelete }) {
  const w = (zh, en) => language === 'zh' ? zh : en;
  const [anchor, setAnchor] = useState(null);
  const [query, setQuery] = useState('');
  const active = projects.find((item) => item.id === activeProjectId) || null;
  const untitled = w('未命名项目', 'Untitled project');
  const shown = projects.filter((item) => (item.title || untitled).toLowerCase().includes(query.trim().toLowerCase()));
  const close = () => { setAnchor(null); setQuery(''); };
  const choose = (action) => { close(); action(); };
  return <>
    <Button fullWidth size="small" disabled={disabled} startIcon={<FolderOutlined />} endIcon={<ExpandMore />} aria-haspopup="dialog" aria-expanded={Boolean(anchor)}
      onClick={(event) => setAnchor(event.currentTarget)}
      sx={{ justifyContent: 'flex-start', color: 'text.primary', fontWeight: 600, minWidth: 0, '& .MuiButton-endIcon': { ml: 'auto' } }}>
      <Box component="span" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {creating ? w('新建项目', 'New project') : active ? active.title || untitled : w('独立画布', 'Independent canvases')}
      </Box>
    </Button>
    <Popover open={Boolean(anchor)} anchorEl={anchor} onClose={close} anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
      slotProps={{ paper: { sx: { width: 300, maxWidth: 'calc(100vw - 24px)', borderRadius: 2, p: 0.75 } } }}>
      <TextField fullWidth size="small" autoFocus placeholder={w('搜索项目', 'Search projects')} value={query} onChange={(event) => setQuery(event.target.value)}
        slotProps={{ htmlInput: { 'aria-label': w('搜索项目', 'Search projects') } }} sx={{ mb: 0.5 }} />
      <List dense disablePadding sx={{ maxHeight: 320, overflowY: 'auto' }} aria-label={w('漫画项目', 'Comic projects')}>
        {shown.map((item) => <ListItemButton key={item.id} selected={item.id === activeProjectId && !creating} sx={{ borderRadius: 1 }} onClick={() => choose(() => onSelect(item.id))}>
          <ListItemIcon sx={{ minWidth: 30 }}><FolderOutlined fontSize="small" /></ListItemIcon>
          <ListItemText primary={item.title || untitled} slotProps={{ primary: { noWrap: true } }} />
          {item.id === activeProjectId && !creating && <Check fontSize="small" />}
        </ListItemButton>)}
      </List>
      <Divider sx={{ my: 0.5 }} />
      <List dense disablePadding>
        <ListItemButton sx={{ borderRadius: 1 }} onClick={() => choose(onCreate)}>
          <ListItemIcon sx={{ minWidth: 30 }}><Add fontSize="small" /></ListItemIcon><ListItemText primary={w('新建项目', 'New project')} />
        </ListItemButton>
        <ListItemButton sx={{ borderRadius: 1 }} selected={!activeProjectId && !creating} onClick={() => choose(() => onSelect(null))}>
          <ListItemIcon sx={{ minWidth: 30 }}><Close fontSize="small" /></ListItemIcon><ListItemText primary={w('不在项目中工作 · 独立画布', 'Work without a project')} />
        </ListItemButton>
        {active && !creating && <ListItemButton sx={{ borderRadius: 1, color: 'error.main' }} onClick={() => choose(() => onDelete(active))}>
          <ListItemIcon sx={{ minWidth: 30, color: 'inherit' }}><DeleteOutline fontSize="small" /></ListItemIcon><ListItemText primary={w('删除当前项目', 'Delete this project')} />
        </ListItemButton>}
      </List>
    </Popover>
  </>;
}
