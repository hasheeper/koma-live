import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import {
  attachmentPoint,
  buildAutoHeadMorphs,
  createRig,
  editRig,
  emptyRig,
  neutral,
  sliceManifestSchema,
  workManifestSchema,
} from '@koma-rig/rig-core'
import { readPngAlpha } from './png-alpha.mjs'
import { digest, workspace } from './workspace.mjs'

async function optionalFile(path) {
  try {
    return await readFile(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function resolveRigDir(dir) {
  const abs = resolve(dir)
  const workPath = join(abs, 'koma-work.json')
  if (existsSync(workPath)) {
    const work = workManifestSchema.parse(JSON.parse(await readFile(workPath, 'utf8')))
    return resolve(abs, work.rig)
  }
  return abs
}

/** Validate all yaw/pitch samples and both roll extremes, including hidden expression variants. */
export function validateHeadMorphs(manifest, doc, model, { targetIds, yaw, pitch, roll, faceId, anchor, pinNeck }) {
  const isGenerated = (m) =>
    targetIds.has(m.layerId) &&
    ((m.axes.length === 2 && m.axes[0].parameter === yaw && m.axes[1].parameter === pitch) ||
      (roll && m.autoHead === 'roll' && m.axes[0].parameter === roll))

  const values = neutral(model.caps).values
  const allVisible = createRig(
    {
      ...manifest,
      layers: manifest.layers.map((l) => (targetIds.has(l.layerId) ? { ...l, visible: true, opacity: 1 } : l)),
    },
    {
      ...doc,
      eyes: [],
      morphs: doc.morphs.map((m) => (isGenerated(m) ? { ...m, minRatio: Math.max(0.15, m.minRatio ?? 0) } : m)),
      layerSettings: doc.layerSettings?.map((s) => (targetIds.has(s.layerId) ? { ...s, visible: true } : s)),
      bindings: doc.bindings?.map((b) => (targetIds.has(b.layerId) ? { ...b, variant: undefined } : b)),
    },
  )
  const without = createRig(manifest, { ...doc, morphs: doc.morphs.filter((m) => !isGenerated(m)) })
  if (JSON.stringify(model.pose().parts) !== JSON.stringify(without.pose().parts)) {
    throw new Error('中性 Morph 改变了原始顶点')
  }

  const [left, top, width, height] = manifest.layers.find((l) => l.layerId === faceId).rect
  const local = [anchor[0] - left, anchor[1] - top]
  const checkNeck =
    Boolean(pinNeck) && targetIds.has(faceId) && local[0] >= 0 && local[0] <= width && local[1] >= 0 && local[1] <= height

  let maxNeckDriftPx = 0
  const rollSamples = roll ? [-1, 0, 1] : [0]
  for (const tilt of rollSamples) for (const py of [-1, -0.5, 0, 0.5, 1]) {
    for (const px of [-1, -0.5, 0, 0.5, 1]) {
      const parameters = { ...values, [yaw]: px, [pitch]: py, ...(roll ? { [roll]: tilt } : {}) }
      model.pose(parameters)
      const posed = allVisible.pose(parameters)
      if (posed.parts.some((p) => targetIds.has(p.layerId) && !p.visible)) {
        throw new Error('目标图层未通过可见性体检')
      }
      if (checkNeck) {
        const project = (p) => attachmentPoint(p.parts.find((part) => part.layerId === faceId), [width, height], local)
        const a = project(posed)
        const b = project(without.pose(parameters))
        maxNeckDriftPx = Math.max(maxNeckDriftPx, Math.hypot(a[0] - b[0], a[1] - b[1]))
      }
    }
  }
  if (maxNeckDriftPx > 0.05) {
    throw new Error(`生成后的颈部锚点偏移 ${maxNeckDriftPx.toFixed(4)} px`)
  }
  return { validatedSamples: 25 * rollSamples.length, maxNeckDriftPx: checkNeck ? Number(maxNeckDriftPx.toFixed(6)) : null }
}

// Track material points on the painted alpha contour. The rest gap is part of the artwork.
async function measureShell(manifest, model, dir, shell, yaw, pitch) {
  const ids = [shell.crown, ...shell.rear.map(r => r.layerId)]
  const points = new Map()
  for (const id of ids) {
    const layer = manifest.layers.find(l => l.layerId === id)
    const { width, height, alpha } = await readPngAlpha(join(dir, layer.texture))
    const [, y, w, h] = layer.rect
    const rows = new Map()
    for (const row of shell.sampleRows) {
      const line = Math.floor((row - y) * height / h)
      if (line < 0 || line >= height) throw new Error(id + ' · 壳厚采样高度超出切片 ' + row)
      const pixels = alpha.subarray(line * width, (line + 1) * width)
      const left = pixels.findIndex(a => a >= 128), right = pixels.findLastIndex(a => a >= 128)
      if (left < 0) throw new Error(id + ' · 壳厚采样行无可见轮廓 ' + row)
      rows.set(row, [left, right].map(ix => [(ix + 0.5) * w / width, (line + 0.5) * h / height]))
    }
    points.set(id, { size: [w, h], rows })
  }
  const values = neutral(model.caps).values
  const worst = { deltaPx: 0 }
  let minWidthPct = Infinity, maxWidthPct = 0, maxCenterDriftPx = 0
  const asMap = pose => new Map(pose.parts.map(part => [part.layerId, part]))
  const rest = asMap(model.pose())
  const leftWings = shell.rear.filter(r => r.side === 'left')
  const rightWings = shell.rear.filter(r => r.side === 'right')
  for (const py of [-1, 0, 1]) for (const px of [-1, 0, 1]) {
    const posed = asMap(model.pose({ ...values, [yaw]: px, [pitch]: py }))
    for (const row of shell.sampleRows) {
      const edge = (parts, id, side) => {
        const { size, rows } = points.get(id)
        return attachmentPoint(parts.get(id), size, rows.get(row)[side])
      }
      const movement = (id, side) => {
        const a = edge(rest, id, side), b = edge(posed, id, side)
        return [b[0] - a[0], b[1] - a[1]]
      }
      const inner = [movement(shell.crown, 0), movement(shell.crown, 1)]
      const measureWidth = (leftId, rightId) => {
        const left = edge(rest, leftId, 0), right = edge(rest, rightId, 1)
        const restWidth = right[0] - left[0]
        if (restWidth <= 0) throw new Error('壳宽采样点重合或顺序错误 ' + row)
        const dxLeft = edge(posed, leftId, 0)[0] - left[0]
        const dxRight = edge(posed, rightId, 1)[0] - right[0]
        const pct = 100 * (1 + (dxRight - dxLeft) / restWidth)
        minWidthPct = Math.min(minWidthPct, pct)
        maxWidthPct = Math.max(maxWidthPct, pct)
        maxCenterDriftPx = Math.max(maxCenterDriftPx, Math.abs((dxLeft + dxRight) / 2))
      }
      measureWidth(shell.crown, shell.crown)
      for (const l of leftWings) for (const r of rightWings) measureWidth(l.layerId, r.layerId)
      for (const { layerId, side } of shell.rear) {
        if (side === 'both') measureWidth(layerId, layerId)
        for (const index of side === 'both' ? [0, 1] : [side === 'left' ? 0 : 1]) {
          const outer = movement(layerId, index)
          const delta = Math.hypot(outer[0] - inner[index][0], outer[1] - inner[index][1])
          if (delta > worst.deltaPx) Object.assign(worst, { deltaPx: delta, layerId, row, side: index ? 'right' : 'left', yaw: px, pitch: py })
        }
      }
    }
  }
  const round = n => Number(n.toFixed(4))
  if (shell.maxThicknessDeltaPx !== undefined && worst.deltaPx > shell.maxThicknessDeltaPx) {
    throw new Error(`壳厚变化 ${round(worst.deltaPx)} px 超过 ${shell.maxThicknessDeltaPx} px · ${worst.layerId} y=${worst.row} ${worst.side} yaw=${worst.yaw} pitch=${worst.pitch}`)
  }
  return { sampleRows: shell.sampleRows, widthPct: [round(minWidthPct), round(maxWidthPct)],
    maxCenterDriftPx: round(maxCenterDriftPx), worst: { ...worst, deltaPx: round(worst.deltaPx) } }
}

export async function runAutoHead(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  })
  if (positionals.length !== 1) {
    throw new Error('用法: rig auto-head <作品或切片目录> [--config head-rig.json] [--dry-run]')
  }
  const source = resolve(positionals[0])
  const dir = await resolveRigDir(source)
  let configPath = values.config ? resolve(values.config) : join(source, 'head-rig.json')
  if (!values.config && dir === source && !existsSync(configPath) && (await resolveRigDir(dirname(dir))) === dir) {
    configPath = join(dirname(dir), 'head-rig.json')
  }

  const [rawConfig, rawManifest, rawRig] = await Promise.all([
    readFile(configPath),
    readFile(join(dir, 'manifest.json')),
    optionalFile(join(dir, 'rig.json')),
  ])
  const manifest = sliceManifestSchema.parse(JSON.parse(rawManifest))
  const { morphs, faceLayer, neckAnchor, pinNeck, yaw, pitch, roll, shellDome, calibration, diagnostics } = buildAutoHeadMorphs(
    manifest,
    JSON.parse(rawConfig),
  )

  const setupPath = join(dir, 'setup.json')
  const rawSetup = rawRig ? null : await optionalFile(setupPath)
  const setup = rawSetup ? JSON.parse(rawSetup) : []
  const original = rawRig ? JSON.parse(rawRig) : emptyRig(manifest.sourceId)
  const rig = setup.length ? editRig(manifest, original, setup) : original

  const edits = [...setup]
  for (const [id, meaning] of [
    [yaw, '左右转头（向右为正）'],
    [pitch, '俯仰（向下为正）'],
    ...(roll ? [[roll, '头部歪斜修形（顺时针为正）']] : []),
  ]) {
    const old = rig.semantics.parameters.find((p) => p.id === id)
    if (!old) {
      edits.push({ op: 'set-parameter', parameter: { id, meaning, unit: 'normalized', min: -1, max: 1, default: 0 } })
    } else if (old.min !== -1 || old.max !== 1 || old.default !== 0 || old.unit !== 'normalized') {
      throw new Error(id + ' 已存在，须使用归一化范围 [-1, 1] 并在 0 中立')
    }
  }

  const targetIds = new Set(morphs.map((m) => m.layerId))
  const pending = new Map(morphs.filter(m => !m.autoHead).map(m => [m.layerId, m]))
  const rolls = new Map(morphs.filter(m => m.autoHead === 'roll').map(m => [m.layerId, m]))
  const combined = []
  for (const old of rig.morphs ?? []) {
    if (old.autoHead === 'roll') continue
    const axes = old.axes.map((a) => a.parameter)
    if (targetIds.has(old.layerId) && axes.includes(yaw) && axes.includes(pitch)) {
      const replacement = pending.get(old.layerId)
      if (replacement) {
        if (rolls.has(old.layerId)) combined.push(rolls.get(old.layerId))
        combined.push(replacement)
      }
      pending.delete(old.layerId)
    } else {
      combined.push(old)
    }
  }
  for (const [id, grid] of pending) {
    if (rolls.has(id)) combined.push(rolls.get(id))
    combined.push(grid)
  }
  if (!isDeepStrictEqual(rig.morphs ?? [], combined)) {
    edits.push({ op: 'set-morphs', morphs: combined })
  }
  if (!isDeepStrictEqual(rig.headCalibration, calibration)) {
    edits.push({ op: 'set-head-calibration', headCalibration: calibration })
  }

  const options = { targetIds, yaw, pitch, roll, faceId: faceLayer, anchor: neckAnchor, pinNeck }
  let checks, shellMetrics
  async function checkCandidate(m, doc, model) {
    checks = validateHeadMorphs(m, doc, model, options)
    if (shellDome?.sampleRows) shellMetrics = await measureShell(m, model, dir, shellDome, yaw, pitch)
  }
  const apply = !values['dry-run'] && edits.length > 0
  if (apply) {
    const base = rawRig && digest(rawRig)
    const manifestHash = digest(rawManifest)
    await workspace('edit-save', dir, edits, (m, doc, model, revision) => {
      if (revision.base !== base || revision.manifestHash !== manifestHash) {
        throw new Error('骨架或切片在生成期间已更改，请重新运行')
      }
      if (!rawRig && (rawSetup ? !rawSetup.equals(readFileSync(setupPath)) : existsSync(setupPath))) {
        throw new Error('setup.json 在生成期间已更改，请重新运行')
      }
      return checkCandidate(m, doc, model)
    })
  } else {
    const candidate = edits.length ? editRig(manifest, original, edits) : rig
    await checkCandidate(manifest, candidate, createRig(manifest, candidate))
  }

  return {
    rigDir: dir,
    configPath,
    targets: targetIds.size,
    ...(roll ? { rollGrids: rolls.size } : {}),
    ...(shellMetrics ? { shellMetrics } : {}),
    changed: edits.length > 0,
    applied: apply,
    ...diagnostics,
    ...checks,
  }
}
