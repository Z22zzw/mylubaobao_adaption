import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { InteractionInterface } from '../../contracts/interaction.ts'
import { interactionApi, meetingErrorText } from './meeting-api.ts'
import { useInteractionEntry } from './use-interaction-entry.ts'
import { usePublicInteractionEntry } from './use-public-interaction-entry.ts'

/**
 * 统一的手机入口控制层：局域网入口、公网入口、接口扫描与「互动码开关」一键自动配置。
 * 会议页顶层持有单一实例，放映模块互动码节点配置、本场互动的状态与画布二维码共用它。
 */
export function useInteractionEntrySetup(meetingId: string, cloudMode: boolean, enabled: boolean, readKey?: string) {
  const entry = useInteractionEntry(meetingId, enabled, readKey)
  const publicEntry = usePublicInteractionEntry(meetingId, enabled)
  const [interfaces, setInterfaces] = useState<InteractionInterface[] | null>(null)
  const [selected, setSelected] = useState('')
  const [scanError, setScanError] = useState('')
  const [scan, setScan] = useState(0)

  useEffect(() => {
    if (cloudMode || !enabled || entry.entry) return
    const controller = new AbortController()
    void interactionApi.interfaces(AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
      .then(({ interfaces: list }) => {
        if (controller.signal.aborted) return
        setInterfaces(list)
        setScanError('')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setInterfaces(null)
        setScanError(meetingErrorText(error, '无法读取局域网接口。'))
      })
    return () => controller.abort()
  }, [cloudMode, enabled, entry.entry?.url, scan])

  const refreshInterfaces = useCallback(() => {
    setInterfaces(null)
    setScanError('')
    setScan(current => current + 1)
  }, [])

  /** 开关点击时不能依赖后台轮询结果：现场取一次接口，保证一次点击即可建入口。 */
  const ensureInterfaces = useCallback(async () => {
    if (interfaces?.length) return interfaces
    const controller = new AbortController()
    try {
      const { interfaces: list } = await interactionApi.interfaces(
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      )
      if (!controller.signal.aborted) {
        setInterfaces(list)
        setScanError('')
      }
      return list
    } catch (cause) {
      if (!controller.signal.aborted) setScanError(meetingErrorText(cause, '无法读取局域网接口。'))
      return []
    }
  }, [interfaces])

  const activeEntry = cloudMode ? publicEntry.entry : entry.entry
  const activeQrUrl = useMemo(() => {
    if (cloudMode) {
      return publicEntry.entry ? interactionApi.publicQrUrl(meetingId, publicEntry.entry.qrVersion) : undefined
    }
    return entry.entry ? interactionApi.qrUrl(meetingId, entry.entry.qrVersion) : undefined
  }, [cloudMode, meetingId, publicEntry.entry, entry.entry])

  /** 互动码开关：开启自动识别环境配置，关闭停止对应入口。本地接口可由手动选择覆盖。 */
  // 开关点击与顶层自动补齐可能同时触发：复用进行中的请求，避免并发改入口把版本改乱。
  const configuring = useRef<Promise<void> | null>(null)
  async function autoConfigure(open: boolean) {
    if (!enabled) return
    if (configuring.current) return configuring.current
    const run = (async () => {
      if (!open) {
        if (cloudMode) await publicEntry.change(false)
        else if (entry.entry) await entry.change(null)
        return
      }
      if (cloudMode) {
        await publicEntry.ensureLoaded()
        if (!publicEntry.hasEntry) await publicEntry.change(true)
        return
      }
      if (entry.entry) return
      const list = await ensureInterfaces()
      const target = list.find(item => item.address === selected)?.address ?? list[0]?.address
      if (target) await entry.change(target)
      else setScanError('未发现可用的局域网接口，请刷新后重试。')
    })()
    configuring.current = run
    try {
      await run
    } finally {
      configuring.current = null
    }
  }

  /** 手动切换局域网接口：选中即应用（新建或改换入口）。 */
  function selectAddress(address: string) {
    setSelected(address)
    if (!cloudMode && enabled) void entry.change(address)
  }

  return {
    ...entry,
    publicEntry,
    cloudMode,
    interfaces,
    selected,
    scanError,
    refreshInterfaces,
    selectAddress,
    activeEntry,
    activeQrUrl,
    autoConfigure,
  }
}
