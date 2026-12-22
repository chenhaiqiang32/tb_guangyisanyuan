import type { BusinessFeatures } from '../business/features'
import type { CameraPoseSnapshot } from '../modules/camera'

/** 工况内部名 → 展示名（与 PL_主管_<name> / WORKING_CONDITION_LINE_NAMES 一致） */
const CONDITION_LABELS: Record<string, string> = {
  '蓄冰+基载供冷': '蓄冰+基载供冷',
  蓄冰机组单独供冷: '蓄冰机组单独供冷',
  蓄冰槽单独供冷: '蓄冰槽单独供冷',
  联合供冷: '联合供冷',
  供热: '供热',
}

export interface BizToolbarApi {
  root: HTMLDivElement
  setWorkingCondition: (conditionKey: string | null) => void
}

function formatVec3(v: [number, number, number]): string {
  return `[${v.join(', ')}]`
}

/** 生成可粘贴到 CAMERA_VIEW_PRESETS 的位姿片段 */
function formatPosePresetCode(snap: CameraPoseSnapshot): string {
  return [
    '{',
    `  position: ${formatVec3(snap.cameraPosition)},`,
    `  rotationDeg: ${formatVec3(snap.cameraRotationDeg)},`,
    `  target: ${formatVec3(snap.controllerTarget)},`,
    '}',
  ].join('\n')
}

function showCameraPoseDialog(snap: CameraPoseSnapshot): void {
  document.getElementById('biz-pose-dialog')?.remove()

  const presetCode = formatPosePresetCode(snap)

  const overlay = document.createElement('div')
  overlay.id = 'biz-pose-dialog'
  overlay.className = 'biz-pose-dialog'
  overlay.innerHTML = `
    <div class="biz-pose-dialog__panel" role="dialog" aria-modal="true" aria-labelledby="biz-pose-title">
      <div class="biz-pose-dialog__header">
        <span id="biz-pose-title" class="biz-pose-dialog__title">当前相机 / 控制器位姿</span>
        <button type="button" class="biz-pose-dialog__close" aria-label="关闭">×</button>
      </div>
      <div class="biz-pose-dialog__body">
        <p class="biz-pose-dialog__hint">可复制下方代码到 features.ts 的 CAMERA_VIEW_PRESETS</p>
        <pre class="biz-pose-dialog__code"></pre>
        <dl class="biz-pose-dialog__meta">
          <div><dt>相机位置</dt><dd></dd></div>
          <div><dt>旋转 (°)</dt><dd></dd></div>
          <div><dt>控制器 target</dt><dd></dd></div>
          <div><dt>alpha / beta / radius</dt><dd></dd></div>
        </dl>
      </div>
      <div class="biz-pose-dialog__footer">
        <button type="button" class="biz-btn biz-pose-dialog__copy">复制预设代码</button>
        <button type="button" class="biz-btn biz-pose-dialog__ok">关闭</button>
      </div>
    </div>
  `

  const codeEl = overlay.querySelector('.biz-pose-dialog__code') as HTMLPreElement
  codeEl.textContent = presetCode

  const dds = overlay.querySelectorAll('.biz-pose-dialog__meta dd')
  dds[0].textContent = formatVec3(snap.cameraPosition)
  dds[1].textContent = formatVec3(snap.cameraRotationDeg)
  dds[2].textContent = formatVec3(snap.controllerTarget)
  dds[3].textContent = `${snap.alpha} / ${snap.beta} / ${snap.radius}`

  const close = (): void => {
    overlay.remove()
    window.removeEventListener('keydown', onKey)
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') close()
  }

  overlay.querySelector('.biz-pose-dialog__close')?.addEventListener('click', close)
  overlay.querySelector('.biz-pose-dialog__ok')?.addEventListener('click', close)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })

  const copyBtn = overlay.querySelector('.biz-pose-dialog__copy') as HTMLButtonElement
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(presetCode)
      copyBtn.textContent = '已复制'
      window.setTimeout(() => {
        copyBtn.textContent = '复制预设代码'
      }, 1500)
    } catch {
      // 降级：选中文本便于 Ctrl+C
      const range = document.createRange()
      range.selectNodeContents(codeEl)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
      copyBtn.textContent = '请手动复制'
    }
  })

  window.addEventListener('keydown', onKey)
  document.body.appendChild(overlay)
}

/**
 * 右上角业务工具条：当前工况 + 设备模式 + 视角切换 + 获取位姿
 */
export function createRoofToggleButton(business: BusinessFeatures): BizToolbarApi {
  const bar = document.createElement('div')
  bar.className = 'biz-toolbar'

  const conditionEl = document.createElement('span')
  conditionEl.className = 'biz-condition'
  conditionEl.textContent = '工况：—'
  conditionEl.title = '根据 MODEL_UPDATE 匹配的当前工况'

  const setWorkingCondition = (conditionKey: string | null): void => {
    if (!conditionKey) {
      conditionEl.textContent = '工况：无匹配'
      conditionEl.dataset.active = '0'
      conditionEl.title = '未匹配到工况'
      return
    }
    const label = CONDITION_LABELS[conditionKey] ?? conditionKey
    conditionEl.textContent = `工况：${label}`
    conditionEl.dataset.active = '1'
    conditionEl.title = conditionKey
  }

  const roofBtn = document.createElement('button')
  roofBtn.type = 'button'
  roofBtn.className = 'biz-btn'
  roofBtn.textContent = '设备模式'
  roofBtn.title = 'BIM 设备保持原样，其余模型半透明；流光隐藏，便于查看设备'

  const syncRoofLabel = (): void => {
    const inspecting = business.isDeviceInspectMode()
    roofBtn.textContent = inspecting ? '退出设备模式' : '设备模式'
    roofBtn.dataset.visible = inspecting ? '0' : '1'
    roofBtn.dataset.active = inspecting ? '1' : '0'
  }

  roofBtn.addEventListener('click', () => {
    const next = business.toggleDeviceInspectMode()
    if (next === null) {
      roofBtn.textContent = '未找到设备组'
      return
    }
    syncRoofLabel()
  })

  // const energyBtn = document.createElement('button')
  // energyBtn.type = 'button'
  // energyBtn.className = 'biz-btn'
  // energyBtn.textContent = '切换到能源站视角'
  // energyBtn.title = '切换到能源站视角'
  // energyBtn.addEventListener('click', () => {
  //   business.setCameraView('energyStation')
  // })

  // const terminalBtn = document.createElement('button')
  // terminalBtn.type = 'button'
  // terminalBtn.className = 'biz-btn'
  // terminalBtn.textContent = '切换到末端视角'
  // terminalBtn.title = '切换到末端视角'
  // terminalBtn.addEventListener('click', () => {
  //   business.setCameraView('terminal')
  // })

  const poseBtn = document.createElement('button')
  poseBtn.type = 'button'
  poseBtn.className = 'biz-btn'
  poseBtn.textContent = '获取当前视角'
  poseBtn.style.display = 'none'
  poseBtn.title = '读取当前相机与控制器位姿，用于修改预设视角'
  poseBtn.addEventListener('click', () => {
    const snap = business.getCameraPose()
    if (!snap) {
      window.alert('相机未就绪')
      return
    }
    business.printCameraPose()
    showCameraPoseDialog(snap)
  })

  syncRoofLabel()
  // bar.append(conditionEl, roofBtn, energyBtn, terminalBtn, poseBtn)
  bar.append(conditionEl, roofBtn, poseBtn)
  document.body.appendChild(bar)
  return { root: bar, setWorkingCondition }
}
