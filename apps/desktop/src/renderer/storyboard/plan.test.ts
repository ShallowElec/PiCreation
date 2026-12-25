import { describe, expect, it } from 'vitest'
import { emptyShot, readShots, speakersIn } from '@picreation/kernel/shared/shotTable'
import { agentRequest } from './plan'

const shotsIn = (text: string) => readShots(text).shots

describe('readShots', () => {
  it('imports an unnumbered shot table with optional camera notes', () => {
    expect(shotsIn('画面\t景别\t运镜\n候船室空了\t全景\t缓推')).toMatchObject([
      { number: '', action: '候船室空了', size: '全景', camera: '缓推' },
    ])
  })

  it('reads the horizontal table returned by the shot-list skill', () => {
    expect(
      shotsIn(String.raw`| Shot | 12 | 12A |
| --- | --- | --- |
| Source | 船靠岸 | 她下船 |
| Action | 船\|灯靠岸 | 她走上码头 |
| People | 阿澈 | 阿澈 |
| Scene | 码头 | 码头 |
| Sound | 阿澈：到了 | 海浪 |
| Duration | 3s | 2s |
| References | 船，缺参考图 | 阿澈，可用 |`),
    ).toEqual([
      {
        number: '12',
        source: '船靠岸',
        action: '船|灯靠岸',
        people: '阿澈',
        scene: '码头',
        sound: '阿澈：到了',
        duration: '3s',
        references: '船，缺参考图',
      },
      {
        number: '12A',
        source: '她下船',
        action: '她走上码头',
        people: '阿澈',
        scene: '码头',
        sound: '海浪',
        duration: '2s',
        references: '阿澈，可用',
      },
    ])
  })

  it('reads a copied Chinese tab-separated table', () => {
    expect(shotsIn('镜号\t画面\t人物\t场景\t声音\t时长\t参考图\t来源\n3\t合上信\t林\t甲板\t纸声\t2s\t信，缺\t林读完信')).toEqual([
      {
        number: '3',
        action: '合上信',
        people: '林',
        scene: '甲板',
        sound: '纸声',
        duration: '2s',
        references: '信，缺',
        source: '林读完信',
      },
    ])
  })

  it('reads a vertical Markdown table without turning its column names into shot IDs', () => {
    expect(shotsIn('| 镜号 | 画面 | 人物 | 场景 |\n| --- | --- | --- | --- |\n| 4 | 熄灭灯塔 | 林 | 岛上 |')).toEqual([
      { number: '4', action: '熄灭灯塔', people: '林', scene: '岛上', sound: '', duration: '', references: '', source: '' },
    ])
  })

  it.each([
    [
      '镜号\t景别\t画面内容\t台词\t时长（秒）\t备注\t机型',
      '1\t近景\t她转身\t林晚：走吧。\t3\t手持\tA7',
      { number: '1', size: '近景', action: '她转身', sound: '林晚：走吧。', duration: '3' },
      ['备注', '机型'],
    ],
    [
      '镜号\t机号\t景别\t技巧\t时间(s)\t画面内容\t解说词\t音响\t音乐\t备注',
      '2\t1\t特写\t摇\t4\t宿舍的窗亮着\t夜深了。\t虫鸣\t钢琴\t无',
      { number: '2', size: '特写', camera: '摇', duration: '4', action: '宿舍的窗亮着', sound: '旁白：夜深了。\n虫鸣\n钢琴' },
      ['机号'],
    ],
    [
      '场次\t镜号\t拍摄角度\t镜头运动\t画面\t动作\t出场角色\t场景地点\t时间码／时长\t',
      '1\t3\t俯拍\t跟拍\t雨夜\t他掀帘进门\t小周\t烧烤店\t4s\t重拍',
      { number: '3', camera: '跟拍', action: '雨夜\n他掀帘进门', people: '小周', scene: '烧烤店', duration: '4s' },
      ['场次', '拍摄角度', '第 10 列'],
    ],
    [
      'Scene\tShot #\tShot Size\tCamera\tCamera Movement\tDescription\tCast\tLocation\tAudio\tMusic\tLength',
      '1\t1A\tCU\tCamera B\tPush\tA kettle\tMaya\tKitchen\tHiss\tNone\t2.5',
      { number: '1A', size: 'CU', camera: 'Push', action: 'A kettle', people: 'Maya', scene: 'Kitchen', sound: 'Hiss', duration: '2.5' },
      ['Scene', 'Camera'],
    ],
    ['镜号\t画面\t时间', '5\t灯塔亮了\t0:03-0:06', { number: '5', action: '灯塔亮了', duration: '0:03-0:06' }, []],
    ['镜号\t画面\t时间', '6\t灯塔亮了\t第二天 夜', { number: '6', action: '灯塔亮了' }, ['时间']],
  ])('reads the columns %s and names what it leaves out', (header, row, shot, leftOut) => {
    expect(readShots(`${header}\n${row}`)).toEqual({ shots: [{ ...emptyShot(''), ...shot }], leftOut })
  })

  it.each([
    ['台词', '林晚', '阿澈：走吧。<br>好。', '阿澈：走吧。\n林晚：好。'],
    ['对白', '林晚（红大衣）', '走吧。', '林晚：走吧。'],
    ['对白', '林晚、阿澈', '走吧。', '对白：走吧。'],
    ['对话', '林晚 阿澈', '走吧。', '对白：走吧。'],
    ['旁白', '林晚', '夜深了。', '旁白：夜深了。'],
    ['画外音', '林晚', '喂？', '画外音：喂？'],
    ['台词', '林晚', '无', ''],
    ['台词 / 声音', '林晚', '雨声', '雨声'],
  ])('puts under %s, with %s in the picture, %s into the sound as %s', (heading, people, cell, sound) => {
    expect(shotsIn(`| 镜号 | 人物 | ${heading} | 画面 |\n| --- | --- | --- | --- |\n| 1 | ${people} | ${cell} | 码头 |`)).toMatchObject([
      { sound },
    ])
  })

  it('keeps every line of a cell that a spreadsheet copied in quotes', () => {
    expect(shotsIn('镜号\t画面\t声音\r\n1\t她说"走"\t"雨声\n林晚：""走吧。"""\r\n2\t码头\t海浪')).toMatchObject([
      { action: '她说"走"', sound: '雨声\n林晚："走吧。"' },
      { action: '码头', sound: '海浪' },
    ])
  })

  it('reads one table after the other instead of writing the second over the first', () => {
    const table = (shot: string, action: string) => `| Shot | ${shot} |\n| --- | --- |\n| Sound | 音乐 |\n| Action | ${action} |`
    expect(shotsIn(`第一场\n\n${table('1', '靠岸')}\n\n第二场\n\n${table('2', '下船')}`)).toMatchObject([
      { number: '1', action: '靠岸', sound: '音乐' },
      { number: '2', action: '下船', sound: '音乐' },
    ])
  })

  it('does not shift a horizontal table with a missing shot ID', () => {
    expect(() => shotsIn('| Shot | 4 | | 6 |\n| --- | --- | --- | --- |\n| Action | 一 | 二 | 三 |')).toThrow('分镜表缺少镜号')
  })

  it.each([
    ['| 镜号 | 画面 | 人物 |\n| --- | --- | --- |\n| 5 | 林抬头 |', '第 3 行有 2 列，应为 3 列'],
    ['剧本\n\n| Shot | 1 |\n| --- | --- |\n| Action | 一 | 二 |', '第 5 行有 3 列，应为 2 列'],
    ['片段\r\n镜号\t画面\t场景\r\n\r\n1\t回头', '第 4 行有 2 列，应为 3 列'],
  ])('points at the mismatched line in the original paste %s', (text, message) => {
    expect(() => shotsIn(text)).toThrow(message)
  })

  it('identifies the pasted line missing a shot number', () => {
    expect(() => shotsIn('海边\n镜号\t画面\n1\t回头\n\t留白')).toThrow('第 4 行缺少镜号')
  })

  it.each(['角色', '人物'])('reads who is in a shot under %s, in a script and in a table', (word) => {
    expect(shotsIn(`${word}：林\n远处的汽笛响起。`)).toMatchObject([{ people: '林', action: '远处的汽笛响起。' }])
    expect(shotsIn(`| 镜号 | 画面 | ${word} |\n| --- | --- | --- |\n| 1 | 码头 | 林 |`)).toMatchObject([{ people: '林' }])
  })

  it('keeps explicit scene, people and speech when making a manual first pass', () => {
    expect(shotsIn('场景：雨夜码头\n人物：林\n林：船要开了。\n远处的汽笛响起。')).toEqual([
      {
        number: '1',
        action: '林：船要开了。',
        people: '林',
        scene: '雨夜码头',
        sound: '林：船要开了。',
        duration: '',
        references: '',
        source: '林：船要开了。',
      },
      {
        number: '2',
        action: '远处的汽笛响起。',
        people: '林',
        scene: '雨夜码头',
        sound: '',
        duration: '',
        references: '',
        source: '远处的汽笛响起。',
      },
    ])
  })

  it('does not turn an offscreen speaker into a pictured person or carry people to a new scene', () => {
    expect(shotsIn('人物：林\n画外音：船已经走远。\n场景：灯塔\n风吹灭了灯。')).toEqual([
      {
        number: '1',
        action: '画外音：船已经走远。',
        people: '林',
        scene: '',
        sound: '画外音：船已经走远。',
        duration: '',
        references: '',
        source: '画外音：船已经走远。',
      },
      { number: '2', action: '风吹灭了灯。', people: '', scene: '灯塔', sound: '', duration: '', references: '', source: '风吹灭了灯。' },
    ])
  })

  it.each(['父亲（录音）', '林遥（画外音）', '阿姨 (VO)', '船长（电话音）'])(
    'keeps %s as audio without asking for a portrait',
    (speaker) => {
      const line = speaker + '：往左看。'
      expect(shotsIn(line)).toMatchObject([{ people: '', source: line, sound: line }])
    },
  )

  it.each(['时间：1987 年冬', '注意：灯要暗', '人物小传：林夏，二十岁', '第一场：码头'])('gives %s no speaker', (line) => {
    expect(shotsIn(line)).toMatchObject([{ people: '', sound: '', source: line }])
  })

  it('puts a sound cue into the sound of its shot, and names nobody', () => {
    expect(shotsIn('音效：雷')).toMatchObject([{ people: '', sound: '雷', source: '音效：雷' }])
  })

  it('keeps what a crowd says, whom no picture could show', () => {
    expect(shotsIn('众人：好！')).toMatchObject([{ people: '', sound: '众人：好！' }])
  })

  it('keeps consecutive people and scene headings before the first action', () => {
    expect(shotsIn('人物：阿遥\n场景：海岛码头，黄昏\n她抬头看向远海。')).toEqual([
      {
        number: '1',
        action: '她抬头看向远海。',
        people: '阿遥',
        scene: '海岛码头，黄昏',
        sound: '',
        duration: '',
        references: '',
        source: '她抬头看向远海。',
      },
    ])
  })

  it('explains a recognizable but empty shot table', () => {
    expect(() => shotsIn('| Shot |\n| --- |\n| Action |')).toThrow('分镜表缺少镜号')
  })
})

describe('agentRequest', () => {
  it('asks the external Agent for an editable table without authorizing generation', () => {
    const request = agentRequest('林走向码头。')
    expect(request).toContain('不要生成媒体、修改项目')
    expect(request).toContain('People、Scene')
    expect(request).toContain('林走向码头。')
  })
})

it.each([
  ['each who speaks once, without how they say it', '林夏：等等。\n陈伯（低声）：没有船了。\n林夏: 我等的不是船。', ['林夏', '陈伯']],
  ['no field of a storyboard and no voice of nobody', '场景：码头\n人物：林夏\n旁白：夜里。\n字幕：三年后\n声音：海浪', []],
  ['nobody out of prose', '她回头，说：等等。\n他低声说：走吧。\n林夏看着陈伯。\n林夏心想：糟了。\n墙上写着：禁止入内。', []],
  ['who speaks on the next line, and nobody without words', '林夏：\n等等。\n\n陈伯：\n\n路人1：借过。', ['林夏', '路人1']],
  [
    'no heading of a scene, size of a shot or cut',
    '第一场：码头\n场景一：灯塔\n镜头1：海面\nINT. HOUSE: NIGHT\n近景：她的手\nCUT TO: 灯塔',
    [],
  ],
  [
    'nothing of a title page, a time, an address or a voice of nobody',
    '导演：林\n注意：灯要暗\n开场：海面\n结尾：灯塔\n服装：雨衣\n人物小传：林夏，二十岁\n晚上10:30 出发\nhttps://a.b/c\nNARRATOR: Night.',
    [],
  ],
])('speakersIn finds %s', (_, script, names) => expect(speakersIn(script)).toEqual(names))
