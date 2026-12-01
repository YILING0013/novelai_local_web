# 角色卡、固定外观与多角色

角色在多张图、多页漫画里保持一致，靠的不是"每次重新描述"，而是**一份固定的外观标签 + 每次出场只追加当下的状态**。

## 1. 角色卡的结构

| 字段 | 写什么 | 不写什么 |
| --- | --- | --- |
| 身份 | 已知角色：`角色名 (作品名)`；原创角色：留空，由外观标签定义 | 不写 `1girl`（人数属于整张图） |
| 固定外观 appearance | 性别单数词（`girl` / `boy` / `other`）、年龄感、发长与发型、发色、瞳色、肤色、体型、显著标记（痣、疤、眼镜、角、尾巴、兽耳） | 表情、动作、视角、镜头、背景、临时伤痕 |
| 服装 outfits | 每套服装单独一组标签，并给出名称（校服 / 便服 / 战斗服 / 睡衣）；每件都写清颜色和款式（`black maid dress, white frilled apron`），只写 `maid` 时每次生成的颜色都可能不同 | 与固定外观重复的发型发色 |
| 性格与气质 | 用中文写给编剧看；同时给出 2–4 个"可见化"标签（常见表情、姿态） | 抽象形容词堆砌 |
| 区分特征 | 2–3 个本角色独有、高对比度的视觉记号 | 与其他主要角色共用的颜色 |

固定外观推荐顺序：`girl, 角色名 (作品名), young woman, long hair, low twintails, silver hair, hair between eyes, red eyes, pale skin, slender, mole under eye, black-framed eyeglasses`

### 原创角色要写全

知识库里没有的角色，模型只能按标签"拼"出来。写全且具体：

- 发型具体到长度 + 造型 + 刘海：`medium hair, wavy hair, side ponytail, blunt bangs`
- 颜色只用一种主色描述发色，避免 `blonde silver hair` 这种模糊混合；挑染单独写：`black hair, red streaked hair`
- 瞳色、瞳孔形状（`slit pupils`、`heart-shaped pupils`）属于强区分特征
- 加 1 个以上配饰作为记号：`red hair ribbon`、`star hair ornament`、`choker`

### 知名角色可以写少

`kafka (honkai: star rail)` 已经带有标志性外观。只在需要换装或强调时补写，例如 `kafka (honkai: star rail), casual clothes, white t-shirt`。低知名度角色（训练图少）仍要补主要特征。

## 2. 每次出场怎么写

一次出场的角色提示 = **固定外观 + 本次服装 + 本次状态**：

```
固定外观, 本次服装标签, 动作与姿势, 表情, 视线, 本格镜头里可见的部分
```

- 服装、发型状态（散发、湿发、扎起）随剧情变化时，换用对应的服装组或在本次出场里写明，不要改动固定外观。
- 局部出场只保留看得见的特征：只露手时 `hands only` / `hand focus` + 袖口服装；只拍眼睛时 `eye focus` + 瞳色。
- 剧情中的临时状态（受伤、湿透、脸红、哭过）写在本次出场，并在后续页继续沿用直到剧情解除。

## 3. 多角色同框

1. 主提示词写准确人数：`1girl, 1boy` / `2girls` / `3girls, 1boy`。
2. 每个角色一个角色框，首词 `girl` / `boy` / `other`，不写数字。
3. 共同动作和人物关系写在主提示词或一句自然语言里；角色框里只写本人。
4. 用互动标签明确主动与被动：

| 场景 | 角色 A | 角色 B |
| --- | --- | --- |
| A 拥抱 B | `source#hug` | `target#hug` |
| A 拉住 B 的衣服 | `source#grabbing another's clothes` | `target#grabbing another's clothes` |
| 握手 / 牵手 | `mutual#handshake` | `mutual#handshake` |
| A 指着 B | `source#pointing at another` | `target#pointing` |
| A 扮成 B（cosplay） | `source#cosplay` | `target#cosplay` |

   cosplay 技巧：主提示词人数改为 1（`1girl`），两个角色框坐标放在同一点，source 保留本人脸型身形，target 的服装发型转移过去。

5. 坐标：V5 用 0–1 自由坐标。同一水平线上并排的两人用相同 y、拉开 x（至少约 0.2）；前后纵深关系用 y 和体型大小区分。
6. 相似角色最容易串：两个女孩一个黑长直、一个金色短发，服装主色一冷一暖。仍然串时，把对方的特征写进本角色的负面框（例如给黑发角色的负面框写 `blonde hair`）。

## 4. 串人、缺人、长歪排查

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| A 的发色/配饰跑到 B 身上 | 两人共享大量相同语境词 | 拉开外观差异；把串过去的特征写进 B 的负面框 |
| 两人融合成一个 | 坐标过近、人数标签缺失 | 补人数标签；拉开坐标；减少两人共用的描述 |
| 第 5、6 个角色消失 | 角色越多每人资源越少 | 减少同框人数或把不重要的人写成背景路人 |
| 原创角色每次长得不一样 | 外观标签不够具体或每次措辞不同 | 固定外观逐字复用，只追加状态 |
| 知名角色走样 | 知名度低、被画风刻板印象覆盖 | 补主要外观特征；把性格翻译成可见表情 |

## 5. 物品、地点和设定卡

物品和地点也要有固定的视觉标签，后续每次出现时逐字复用：

- 物品：`ornate silver pocket watch, engraved lid, cracked glass`
- 地点：`old wooden classroom, afternoon sunlight through windows, dust particles, rows of desks`
- 专有名词（法术、组织、徽章）给出一句视觉描述和 2–4 个标签，否则模型无从画起。
