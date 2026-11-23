/**
 * 设备拾取 + 信息牌：点击「设备_指定名称」下 BIM_* 设备弹出指标牌
 * 选中：按包围盒底部叠加自发光罩（不改模型材质）；悬停仅改指针，不高亮
 */
import { Color3 } from '@babylonjs/core/Maths/math.color'
import { PointerEventTypes } from '@babylonjs/core/Events/pointerEvents'
import type { Camera } from '@babylonjs/core/Cameras/camera'
import type { AppOrchestrator } from '../core/app'
import type { BimDeviceEntry } from '../modules/model'
import { getDeviceMetrics } from './deviceMetrics'
import { DeviceEmissiveHighlight } from './deviceEmissiveHighlight'
import { createDeviceInfoPanel, type DeviceInfoPanelApi } from '../ui/deviceInfoPanel'
import { postDeviceClick } from '../message/postMessage'

/** 选中：稍深绿色底部发光 */
const SELECTED_COLOR = Color3.FromHexString('#22C55E')

export interface DeviceInteractionApi {
  panel: DeviceInfoPanelApi
  /** 按 objectName 选中设备（与点击模型一致，含 web3dDeviceClick） */
  selectDevice: (objectName: string) => boolean
  /** 取消选中高亮（含关闭信息牌），供父页面 CLEAR_DEVICE_SELECTION 调用 */
  clearSelection: () => void
  dispose: () => void
}

export function createDeviceInteraction(app: AppOrchestrator): DeviceInteractionApi | null {
  const ctx = app.getContext()
  if (!ctx?.scene || !ctx.camera) {
    console.warn('[deviceInteraction] scene/camera 未就绪')
    return null
  }

  const scene = ctx.scene
  const canvas = ctx.canvas
  const model = () => app.getModelModule()
  const boundsFx = new DeviceEmissiveHighlight(scene)

  let pinnedObjectName: string | null = null

  const refreshHighlight = (): void => {
    if (pinnedObjectName) {
      const pinned = model().getBimDeviceEntry(pinnedObjectName)
      if (pinned) boundsFx.applySelected(pinned.meshes, SELECTED_COLOR)
      else boundsFx.clearSelected()
    } else {
      boundsFx.clearSelected()
    }

    const hover = model().pickDeviceAtPointer()
    canvas.style.cursor = hover || pinnedObjectName ? 'pointer' : 'default'
  }

  const panel = createDeviceInfoPanel(scene, ctx.camera as Camera, {
    onClose: () => {
      pinnedObjectName = null
      refreshHighlight()
    },
  })

  const openForDevice = (entry: BimDeviceEntry): void => {
    pinnedObjectName = entry.objectName
    refreshHighlight()

    const metrics = getDeviceMetrics(entry.objectName) ?? {}
    // const title = formatDeviceDisplayName(entry.objectName)
    // panel.show(entry.objectName, title, metrics, entry.node)
    // 通知父页面用模型原始名称（保留尾部 _），内部索引仍用规范化名
    postDeviceClick({ objectName: entry.node.name, metrics })
  }

  const selectDevice = (objectName: string): boolean => {
    const entry = model().getBimDeviceEntry(objectName)
    if (!entry) return false
    openForDevice(entry)
    return true
  }

  const observer = scene.onPointerObservable.add((pointerInfo) => {
    if (pointerInfo.type === PointerEventTypes.POINTERMOVE) {
      refreshHighlight()
      return
    }

    if (pointerInfo.type !== PointerEventTypes.POINTERPICK) return
    if (pointerInfo.event.button !== 0) return

    const entry = model().pickDeviceAtPointer()
    if (!entry) return

    if (panel.isOpen() && panel.getObjectName() === entry.objectName) {
      pinnedObjectName = null
      panel.hide()
      refreshHighlight()
      return
    }

    openForDevice(entry)
  })

  const clearSelection = (): void => {
    pinnedObjectName = null
    if (panel.isOpen()) {
      panel.hide() // onClose → refreshHighlight
    } else {
      refreshHighlight()
    }
  }

  const indexed = model().getBimDeviceEntries().length
  console.info(`[deviceInteraction] ready, indexed devices=${indexed}`)

  return {
    panel,
    selectDevice,
    clearSelection,
    dispose() {
      scene.onPointerObservable.remove(observer)
      pinnedObjectName = null
      boundsFx.dispose()
      panel.dispose()
    },
  }
}
