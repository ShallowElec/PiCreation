import { useEffect, useState } from 'react'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { shareUrl, type ShareInfo } from '@picreation/kernel/shared/delivery'
import * as act from '../../actions'
import { api } from '../../bridge'
import { useStore, type Store } from '../../store'
import { Heart } from '../../icons'
import { Chip, Stat } from '../../ui/labels'
import { copyLink } from '../ExportCard'
import { LanShareOptions, useLanShare } from '../LanShare'
import { Foot, Group, Row } from './primitives'
import { dateTime } from '../../labels'

/**
 * The open project's share links, newest first, with what viewers did with them; they change as viewers like. On a
 * server, a project another person shared is theirs to publish: the page only says so, as the kernel shows the links to
 * no one else.
 */
export function ShareList({ store }: { store: Store }) {
  const owner = useStore(store, (s) => s.project.owner)
  const [shares, setShares] = useState<ShareInfo[] | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  const lan = useLanShare()
  useEffect(() => {
    if (owner !== undefined) return
    const stop = api.on('shares', setShares)
    void api.listShares().then(setShares, act.failed)
    return stop
  }, [owner])
  if (owner !== undefined)
    return (
      <Group title="分享链接">
        <Row label="这个项目是别人共享给你的" note={`只有项目的主人${owner}能查看、创建和撤销分享链接。`} />
      </Group>
    )
  if (!shares) return null
  return (
    <>
      <Group title="分享链接">
        <LanShareOptions lan={lan} Line={Row} />
        {shares.length === 0 ? (
          <Row label="尚未分享" note="在画布上选中图片，点击选择栏中的「分享」即可创建只读链接。" />
        ) : (
          <ul className="library">
            {shares.map((s) => {
              const likes = s.pictures.reduce((n, p) => n + p.likes.length, 0)
              return (
                <li key={s.id} className="library-item share">
                  <div className="library-text">
                    <span className="library-name">
                      {s.title}
                      <Chip>{s.pictures.length} 张</Chip>
                    </span>
                    <span className="library-facts">
                      <Stat label="创建于">{dateTime(s.created)}</Stat>
                      <Stat label="访问" mono>
                        {s.views} 次
                      </Stat>
                      <Stat label="喜欢" mono>
                        {likes} 次
                      </Stat>
                    </span>
                    <span className="share-pictures">
                      {s.pictures.map((p, i) => {
                        const names = p.likes.flatMap((l) => (l.name ? [l.name] : []))
                        const anonymous = p.likes.length - names.length
                        const who = [...names, ...(anonymous ? [`${anonymous} 位未署名的访客`] : [])].join('、')
                        return (
                          <span
                            key={i}
                            className="share-picture"
                            data-tip={p.likes.length ? `${p.name}：${who} 喜欢` : `${p.name}：暂无喜欢`}
                          >
                            <img src={thumbUrl(p.asset)} alt={p.name} />
                            {p.likes.length > 0 && (
                              <span className="share-likes">
                                <Heart filled />
                                {p.likes.length}
                              </span>
                            )}
                          </span>
                        )
                      })}
                    </span>
                  </div>
                  <span className="links">
                    <button className="link" onClick={() => void copyLink(shareUrl(lan.origin, s))}>
                      复制链接
                    </button>
                    {revoking === s.id ? (
                      <button className="link bad" onClick={() => void api.revokeShare(s.id).catch(act.failed)}>
                        确认撤销
                      </button>
                    ) : (
                      <button className="link quiet-link" onClick={() => setRevoking(s.id)}>
                        撤销
                      </button>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </Group>
      <Foot text="撤销后链接立即失效，访客无法再打开；项目中的图片不受影响。">{null}</Foot>
    </>
  )
}
