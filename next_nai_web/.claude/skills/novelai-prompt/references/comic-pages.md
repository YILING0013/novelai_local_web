# V5 整页漫画提示词

V5 可以一次生成完整分格的漫画页（训练数据从旧版的二格扩展到整页多格）。但只写 "comic" 或 "画一页漫画" 时，分格、站位和对白都会乱。可靠的做法是把一页拆成四层信息：**整页结构 → 逐格内容 → 每次出场的角色框 → 对白与文字**。

## 1. 整页结构（写在主提示词前部）

按"整页 → 行 → 格"的顺序描述，用具体的几何词：

```
comic, manga page, 5 panels, Japanese manga reading order, right to left then top to bottom,
narrow white gutters, the upper two-thirds is split into a narrow left column and a wide right column,
the right column is one tall panel, the left column holds two stacked panels,
the bottom panel spans the full page width
```

- 写清格数、行列、谁宽谁窄、谁跨行跨列。同一个结构多次生成时格数和大致比例稳定，边线位置会浮动。
- 阅读方向必须写明：日漫 `right to left then top to bottom`，条漫与欧美 `left to right then top to bottom`。
- 色彩：黑白 `monochrome, greyscale, screentones, manga`；彩色 `full color, color manga page, clean lineart, cel shading`。
- 需要插格、叠格时用 `overlapping panels`、`inset panel`、`cut-in`，需要的强度可加权，例如 `1.3::overlapping panels::`。
- 不想要四格漫画排版时可用 `-2::4koma::`；不想要外框时 `-2::outer border::`。
- 单格大图（特写页、扉页）写 `full-page illustration, single panel` 并用负权重压掉分格：`-2::multiple panels::`。
- 跨页大图用横向画布，写 `two-page spread, wide panoramic shot`。

## 2. 逐格内容

每一格一句，格式："位置名 + 镜头 + 主体与动作 + 环境"：

```
Panel 1 (top right, tall): wide shot of a rainy school gate at dusk, a girl with an umbrella waits alone.
Panel 2 (top left): close-up of her phone screen showing no new messages.
Panel 3 (bottom, wide): from behind, a boy runs toward her through the rain, splashes.
```

- 用格的位置来称呼格（top right / middle left / bottom），与整页结构对应；按阅读顺序编号。
- 句子里用外观称呼指代原创角色（the silver-haired girl），不要写原创角色名；物品写成自然短语（a pale wooden broom with golden bristles），不要把整串标签塞进句子。
- 镜头要有变化：远景交代场景，中景讲动作，特写给情绪和关键道具。
- 每格的英文描述只写定格后看得见的人、手势和物件状态。例如开盒后的特写写 `open box, broken cup inside`；前一格割封条的手势留在前一格。即使一整页由同一条请求生成，各格仍各有一个时间点。
- 无人物的镜头写 `no humans`；当钟、钥匙或招牌的位置决定剧情时，可给它一个独立的定位槽。

## 3. 人物和需要定位的物件

使用常用英文名词、颜色、形状和动作。物件槽写作 `red alarm clock, back cover open, on the counter`；照片用另一槽，坐标落在钟的旁边。不要给物品加 girl、boy 或整个人物外观。角色走出画面后可以只给一只手开槽。没有位置要求的背景只写在主提示。同一张生成图中所有定位槽共用 22 个名额。

官方 V5 示例允许用自然语言描述分格、文字载体和位置。项目调用 API 时显式组装 Text 清单。参考 [V5 发布说明](https://blognew.novelai.net/image-generation-novelai-diffusion-v5-is-here-c2df7c6b8d2d/) 和 [文字渲染文档](https://docs.novelai.net/en/image/textrendering/)。

### 每次人物出场

同一个角色出现在 3 格里，就占 3 个角色框，每个框写明所在格：

```
girl, [固定外观], [本次服装], in panel 1 (top right panel), standing under an umbrella, looking down, sad
girl, [固定外观], [本次服装], in panel 3 (bottom panel), turning around, surprised, wide-eyed
```

- 主提示词的人数标签写**本页出现的不同人物数**（同一人出场多次仍是 `1girl`），可补 `multiple views`。
- 角色框坐标放在该格的中心区域（整张图 0–1 坐标），同格两人按左右或前后拉开。
- 社区实测：在界面上给每个角色框设定位置（坐标）对分格和站位稳定性影响很大，只靠文字描述站位容易乱。
- 互动标签照常使用，但两个角色框必须在同一格。

## 4. 对白、旁白与拟声词

- 对白：在说话人的角色框（或该格描述）里写 `speech bubble containing "台词"`；竖排日文写 `vertical speech bubble`；按说话人固定气泡颜色有助于对应关系。
- 画外音：在该格描述里写 `speech bubble coming from outside the panel containing "台词"`。
- 旁白：`narration box at the top of panel 1 containing "台词"`。
- 拟声词：单独一句，不进气泡：`free-standing bold handwritten sound effect text "ドン" over the door`。不要和对白写在同一个分句里。
- 主提示词最后另起一行写 `Text:`，按阅读顺序列出对白，每段之间空一行。不要同时写 `no text`。
- 文字越短越准：每个气泡一句话，整页总字数在上限内（V5 Full 750 字符、Curated 374 字符，含空格换行）。日文、英文渲染最好；中文对白更容易错字，可以先生成再在编辑器里替换文字。

## 5. 一页完整示例（彩色、从左到右）

主提示词：

```
[画风串], comic, color manga page, 4 panels, reading order left to right then top to bottom, narrow white gutters,
top row has two equal panels, bottom row has one wide panel and one small reaction panel on the right,
1girl, 1boy, multiple views, school rooftop, afternoon, clear sky, warm sunlight,
Panel 1 (top left): wide shot of the rooftop, the girl leans on the fence holding a bento box.
Panel 2 (top right): medium shot, the boy opens the rooftop door, out of breath.
Panel 3 (bottom left, wide): the girl holds out the bento box toward the boy, the boy freezes, cherry petals drift.
Panel 4 (bottom right, small): extreme close-up of the boy's blushing face.
text, english text, high complexity, very aesthetic, masterpiece
Text: You're late.

...is that for me?
```

角色框（各自带坐标）：

```
girl, [固定外观], school uniform, in panel 1 (top left panel), leaning on fence, holding bento box, smug, speech bubble containing "You're late."
boy, [固定外观], school uniform, in panel 2 (top right panel), opening door, sweating, panting
girl, [固定外观], school uniform, in panel 3 (bottom left panel), holding out bento box, looking away, blush
boy, [固定外观], school uniform, in panel 3 (bottom left panel), frozen, surprised, speech bubble containing "...is that for me?"
boy, [固定外观], in panel 4 (bottom right panel), face close-up, deep blush, wide-eyed
```

## 6. 常见失败与修正

| 现象 | 修正 |
| --- | --- |
| 格数比要求多或少 | 整页结构里同时写格数和行列；减少格数（单页 2–6 格最稳）；去掉与分格冲突的负面预设 |
| 角色跑到别的格 | 角色框写明 `in panel N (位置)`，坐标放进该格；同格人物不要过多 |
| 两个同类角色互换外观 | 外观差异拉大；每个角色框只写本人；必要时在角色框负面写对方特征 |
| 对白进错气泡 | 对白写在说话人的角色框里，并在 `Text:` 中按阅读顺序排列；固定气泡颜色 |
| 拟声词被塞进气泡 | 拟声词单独成句，写 `free-standing`，不和对白同句 |
| 文字错字 | 缩短台词；中文对白生成后用编辑器替换 |
| 画面只有一大格 | 负面里去掉 `multiple views`、`comic`；正向加强 `multiple panels` 与具体格数 |
