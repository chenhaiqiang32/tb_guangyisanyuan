import './style.css'
import { loadConfig } from './config/loadConfig'
import { AppOrchestrator } from './core/app'
// import { createParamsPanel } from './ui/paramsPanel'
import {
  createBusinessFeatures,
  type BusinessFeaturesGlobal,
} from './business/features'
import { createRoofToggleButton } from './ui/roofToggleButton'
import { startOnMessage } from './message/onMessage'
import { postOnLoaded, postOnLoading, postToParent } from './message/postMessage'
import { createDeviceInteraction } from './business/deviceInteraction'
import { createDeviceStatusOverlay } from './business/deviceStatusOverlay'
import { createDeviceStatusBadge } from './business/deviceStatusBadge'
import { createCableHoverLabel } from './business/cableHoverLabel'
import { createPipeFlow, type PipeFlowApi } from './business/pipeFlow'
import { createSiteScape, type SiteScapeApi } from './business/siteScape'
import { resetCoolingTowerFans, syncCoolingTowerFans } from './business/coolingTowerFan'
import { MSG_PIPE_FLOW_DEBUG } from './message/types'

function postPipeFlowState(pipeFlow: PipeFlowApi): void {
  postToParent('pipeFlowDebugState', {
    lineNames: pipeFlow.getLineNames(),
    activeLineName: pipeFlow.getActiveLineName(),
  })
}

async function bootstrap(): Promise<void> {
  const appRoot = document.querySelector('#app')
  if (!appRoot) {
    throw new Error('#app not found')
  }

  postOnLoading()

  const canvas = document.createElement('canvas')
  canvas.tabIndex = 0
  appRoot.appendChild(canvas)

  const config = await loadConfig()
  const app = new AppOrchestrator(canvas)
  await app.init(config)
  // createParamsPanel(app)

  // 业务功能：抛出给外部 / 控制台使用
  const business = createBusinessFeatures(app)
  const g = window as unknown as BusinessFeaturesGlobal & {
    __pipeFlow?: PipeFlowApi | null
    __siteScape?: SiteScapeApi | null
  }
  g.__app = app
  g.__business = business

  // 项目初始化默认视角
  business.setCameraView('initial')

  // 设备点击信息牌 + 父页面 MODEL_UPDATE
  const deviceUi = createDeviceInteraction(app)
  const statusOverlay = createDeviceStatusOverlay(app)
  const statusBadge = createDeviceStatusBadge(app, {
    onBadgeClick(objectName) {
      deviceUi?.selectDevice(objectName)
    },
  })
  // 强弱电 / 母线槽 / 电缆箱：悬停显示节点名（无高亮）
  createCableHoverLabel(app)
  const pipeFlow = await createPipeFlow(app)
  g.__pipeFlow = pipeFlow

  // 场地景观：地面分区上色 + 标线，以及外围大地 / 树木 / 路灯 / 车辆 / 水景
  const siteScape = createSiteScape(app)
  g.__siteScape = siteScape

  // 设备模式开启时隐藏流光，退出后按工况恢复
  const syncFlowWithDeviceMode = (enabled: boolean): void => {
    pipeFlow?.setFlowVisible(!enabled)
  }
  const toggleDeviceInspectMode = business.toggleDeviceInspectMode.bind(business)
  const setDeviceInspectMode = business.setDeviceInspectMode.bind(business)
  business.toggleDeviceInspectMode = () => {
    const next = toggleDeviceInspectMode()
    if (next !== null) syncFlowWithDeviceMode(next)
    return next
  }
  business.setDeviceInspectMode = (enabled) => {
    const ok = setDeviceInspectMode(enabled)
    if (ok) syncFlowWithDeviceMode(enabled)
    return ok
  }

  // 右上角业务工具条：当前工况 + 设备模式 + 视角切换
  const toolbar = createRoofToggleButton(business)

  // 冷却塔扇叶：默认关闭，由 MODEL_UPDATE 运行信号驱动
  resetCoolingTowerFans(app)

  const syncWorkingConditionLabel = (): void => {
    toolbar.setWorkingCondition(pipeFlow?.getActiveLineName() ?? null)
  }

  startOnMessage({
    onModelUpdate(objects) {
      statusOverlay?.applyFromUpdate(objects)
      statusBadge?.applyFromUpdate(objects)
      pipeFlow?.applyFromUpdate(objects)
      syncCoolingTowerFans(app)
      for (const obj of objects) {
        deviceUi?.panel.refreshIfSame(obj.objectName, obj.metrics || {})
      }
      syncWorkingConditionLabel()
      if (pipeFlow) postPipeFlowState(pipeFlow)
    },
    onClearDeviceSelection() {
      deviceUi?.clearSelection()
    },
    onPipeFlowDebug(msg) {
      if (!pipeFlow) return
      if (msg.action === 'setLine') {
        pipeFlow.setDebugLine(msg.lineName ?? null)
      } else if (msg.action === 'setMainModelVisible') {
        pipeFlow.setMainModelVisible(!!msg.visible)
      }
      syncWorkingConditionLabel()
      postPipeFlowState(pipeFlow)
      console.info(`[message] handled ${MSG_PIPE_FLOW_DEBUG}`, msg)
    },
  })

  postOnLoaded()
  syncWorkingConditionLabel()
  if (pipeFlow) postPipeFlowState(pipeFlow)

  window.addEventListener('keydown', (ev) => {
    if (ev.key.toLowerCase() === 'i' && ev.ctrlKey && ev.shiftKey) {
      const cfg = app.getConfig()
      cfg.settings.inspectorEnabled = !cfg.settings.inspectorEnabled
      void app.applySection('settings', cfg.settings)
    }
  })
}

bootstrap().catch((err) => {
  console.error('[bootstrap] failed', err)
})
