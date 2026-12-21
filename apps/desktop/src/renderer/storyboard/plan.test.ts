import { describe, expect, it } from 'vitest'
import { agentRequest, readShots } from './plan'

describe('readShots', () => {
  it('imports an unnumbered shot table with optional camera notes', () => {
    expect(readShots('画面\t景别\t运镜\n候船室空了\t全景\t缓推')).toMatchObject([
      { number: '', action: '候船室空了', size: '全景', camera: '缓推' },
    ])
  })

  it('reads the horizontal table returned by the shot-list skill', () => {
    expect(
      readShots(String.raw`| Shot | 12 | 12A |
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
    expect(readShots('镜号\t画面\t人物\t场景\t声音\t时长\t参考图\t来源\n3\t合上信\t林\t甲板\t纸声\t2s\t信，缺\t林读完信')).toEqual([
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
    expect(readShots('| 镜号 | 画面 | 人物 | 场景 |\n| --- | --- | --- | --- |\n| 4 | 熄灭灯塔 | 林 | 岛上 |')).toEqual([
      { number: '4', action: '熄灭灯塔', people: '林', scene: '岛上', sound: '', duration: '', references: '', source: '' },
    ])
  })

  it('does not shift a horizontal table with a missing shot ID', () => {
    expect(() => readShots('| Shot | 4 | | 6 |\n| --- | --- | --- | --- |\n| Action | 一 | 二 | 三 |')).toThrow('分镜表缺少镜号')
  })

  it.each([
    ['| 镜号 | 画面 | 人物 |\n| --- | --- | --- |\n| 5 | 林抬头 |', '第 3 行有 2 列，应为 3 列'],
    ['剧本\n\n| Shot | 1 |\n| --- | --- |\n| Action | 一 | 二 |', '第 5 行有 3 列，应为 2 列'],
    ['片段\r\n镜号\t画面\t场景\r\n\r\n1\t回头', '第 4 行有 2 列，应为 3 列'],
  ])('points at the mismatched line in the original paste %s', (text, message) => {
    expect(() => readShots(text)).toThrow(message)
  })

  it('identifies the pasted line missing a shot number', () => {
    expect(() => readShots('海边\n镜号\t画面\n1\t回头\n\t留白')).toThrow('第 4 行缺少镜号')
  })

  it('keeps explicit scene, people and speech when making a manual first pass', () => {
    expect(readShots('场景：雨夜码头\n人物：林\n林：船要开了。\n远处的汽笛响起。')).toEqual([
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
    expect(readShots('人物：林\n画外音：船已经走远。\n场景：灯塔\n风吹灭了灯。')).toEqual([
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
      expect(readShots(line)).toMatchObject([{ people: '', source: line, sound: line }])
    },
  )

  it('keeps consecutive people and scene headings before the first action', () => {
    expect(readShots('人物：阿遥\n场景：海岛码头，黄昏\n她抬头看向远海。')).toEqual([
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
    expect(() => readShots('| Shot |\n| --- |\n| Action |')).toThrow('分镜表缺少镜号')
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
