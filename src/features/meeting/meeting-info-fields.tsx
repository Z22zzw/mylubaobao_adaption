import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Button, Field } from '../../components/ui/controls.tsx'
import type { MeetingSnapshot } from '../../contracts/meeting.ts'

/**
 * 会议信息：主题、演讲人。保存方案时随方案一并写入，档案库据此命名，不再出现「未命名会议」。
 * 演讲时长与倒计时统一在控台「现场 → 倒计时」中设置，这里不再重复。
 */
export function MeetingInfoFields({ snapshot, disabled, onMetadata }: {
  snapshot: MeetingSnapshot
  disabled?: boolean
  onMetadata: (topic: string, speaker: string) => void
}) {
  const [topic, setTopic] = useState(snapshot.topic)
  const [speaker, setSpeaker] = useState(snapshot.speaker)

  useEffect(() => { setTopic(snapshot.topic) }, [snapshot.topic])
  useEffect(() => { setSpeaker(snapshot.speaker) }, [snapshot.speaker])

  const metadataDirty = topic !== snapshot.topic || speaker !== snapshot.speaker

  function saveMetadata(event: FormEvent) {
    event.preventDefault()
    if (disabled || !metadataDirty) return
    onMetadata(topic.trim(), speaker.trim())
  }

  return (
    <div className="meeting-info-fields">
      <form className="layout-controls" onSubmit={saveMetadata}>
        <label>
          主题
          <Field aria-label="会议主题" value={topic} maxLength={120} disabled={disabled}
            placeholder="例如：季度产品培训" onChange={event => setTopic(event.currentTarget.value)} />
        </label>
        <label>
          演讲人
          <Field aria-label="演讲人" value={speaker} maxLength={80} disabled={disabled}
            placeholder="例如：张三" onChange={event => setSpeaker(event.currentTarget.value)} />
        </label>
        <div className="layout-button-row">
          <Button type="submit" disabled={disabled || !metadataDirty}>保存主题与演讲人</Button>
        </div>
      </form>
    </div>
  )
}
