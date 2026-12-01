# 完整示例：从一句话到一页分镜

## 输入

> 雨天放学，没带伞的女孩在校门口等雨停，一直被她嫌弃的男生撑着伞跑了过来。

## L0 种子

- 标题：雨宿り
- 一句话核心：当嘴硬的女孩被困在雨里，她必须接受讨厌的同学递来的伞，否则只能一个人淋雨回家。
- 类型与基调：校园日常 / 青涩、轻喜剧
- 规模：1 章 4 页
- 画风：用户未指定，采用彩色漫画 `full color, color manga page, clean lineart, cel shading`
- 阅读方向：从右到左（日漫）

## L1 故事核心

- 起：雨天放学，女孩在校门口等雨，嘴上说"才不急"。
- 承：男生撑伞出现，女孩嘴硬拒绝。
- 转：男生把伞塞给她，自己冲进雨里。
- 结：女孩追上去，两人共撑一把伞，女孩小声说谢谢。

人物卡（节选）：

| 角色 | 作用 | 固定外观 | 服装 |
| --- | --- | --- | --- |
| 小遥 c1 | 主角 | `girl, long hair, black hair, hime cut, red eyes, small red hair ribbon` | 校服：`school uniform, white shirt, red neck ribbon, navy pleated skirt, brown cardigan` |
| 阿树 c2 | 伙伴 | `boy, short hair, messy hair, brown hair, green eyes, tall` | 校服：`school uniform, white shirt, loose necktie, black pants` |

物品卡：`transparent vinyl umbrella`（透明塑料伞，全篇唯一的伞）。

## L2 章节

第 1 章「雨宿り」：目标是让两人从对立走向共撑一把伞；结尾钩子是女孩脸红的背影。预计 4 页。

## L3 页面节拍

| 页 | 节拍 | 版式 | 钩子 |
| --- | --- | --- | --- |
| 1 | 雨中校门，小遥独自等雨，嘴硬 | 标准 4 格 | 背后传来脚步声 |
| 2 | 阿树撑伞出现，小遥拒绝 | 标准 3 格 | 阿树沉默地递出伞 |
| 3 | 阿树把伞塞给她，冲进雨里 | 标准 3 格（最后一格大） | 小遥握着伞愣住 |
| 4 | 小遥追上阿树，和他共撑一把伞 | 2 格：远处是阿树跑开的背影，小遥举伞迈出屋檐；下一格两人已在同一把伞下，小遥向他说谢谢 | 全篇落点 |

## L4 第 1 页分镜

| 格 | 位置 | 景别 / 角度 | 内容 | 对白 |
| --- | --- | --- | --- | --- |
| 1 | 上方通栏 | 大远景 | 雨中的校门，放学的学生撑伞离开，小遥在屋檐下 | 旁白「六月，放学后。」 |
| 2 | 中排右 | 中景 | 小遥抱着书包望着雨，表情不耐 | 小遥「……才不急呢。」 |
| 3 | 中排左 | 特写 | 手机屏幕，没有新消息 | 无 |
| 4 | 下方通栏 | 背影中景，俯拍 | 小遥身后的走廊，一个撑伞的人影出现 | 拟声「ザッ」 |

对应的 NovelAI 主提示词：

```
full color, color manga page, clean lineart, cel shading,
comic, manga page, 4 panels, Japanese manga reading order, right to left then top to bottom, narrow white gutters,
the top panel spans the full width, the middle row has two panels, the bottom panel spans the full width,
1girl, 1boy, multiple views, school gate, rainy afternoon, overcast, wet ground, puddles,
Panel 1 (top, wide): very wide shot of a school gate in heavy rain, students with umbrellas leaving, a girl stands alone under the roof eave, narration box at the top containing "六月、放課後。".
Panel 2 (middle right): cowboy shot of the girl hugging her school bag, looking at the rain, annoyed.
Panel 3 (middle left): close-up of a smartphone screen with no new messages, raindrops on the screen.
Panel 4 (bottom, wide): from above, from behind the girl, a silhouette of a boy holding a transparent vinyl umbrella appears at the end of the hallway, free-standing handwritten sound effect text "ザッ" near his feet.
text, japanese text, high complexity, very aesthetic, masterpiece
Text: 六月、放課後。

……別に急いでないし。
```

角色框：

```
girl, long hair, black hair, hime cut, red eyes, small red hair ribbon, school uniform, white shirt, red neck ribbon, navy pleated skirt, brown cardigan, in panel 1 (top panel), standing under roof eave, small figure, from afar
girl, long hair, black hair, hime cut, red eyes, small red hair ribbon, school uniform, white shirt, red neck ribbon, navy pleated skirt, brown cardigan, in panel 2 (middle right panel), hugging bag, looking away, annoyed, pout, vertical speech bubble containing "……別に急いでないし。"
girl, long hair, black hair, hime cut, small red hair ribbon, school uniform, brown cardigan, in panel 4 (bottom panel), from behind, standing
boy, short hair, messy hair, brown hair, school uniform, in panel 4 (bottom panel), silhouette, holding transparent vinyl umbrella, far away
```

说明：

- 对白语言跟随用户（这里用户要日漫风，所以对白改用日文更容易渲染；如果用户写的是中文台词，就保留中文并在生成后替换文字）。
- 第 3 格是空镜，没有角色框。
- 第 4 格男生只露剪影，角色框只写看得见的发色和伞，为下一页登场留悬念。
- 页尾的脚步声就是翻页钩子，第 2 页第一格让阿树正式登场。
