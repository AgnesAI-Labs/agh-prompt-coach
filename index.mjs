import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { resolve, dirname, isAbsolute, sep } from 'node:path'

import { CATEGORIES, MAX_DRAFT, DECISIONS } from './lib/method-limits.mjs'
import { searchCatalog } from './lib/catalog-search.mjs'
import { intentOf } from './lib/intent.mjs'
import { localSuggestions, methodStatus } from './lib/method-policy.mjs'
import { preflightDecision } from './lib/policy.mjs'
import { guidanceFor, RULES_HASH, guidanceSources } from './lib/guidance.mjs'
import { protectedFragments, rewriteIssues } from './lib/rewrite-contract.mjs'
import { contractConflicts, missingRequirements } from './lib/prompt-contract.mjs'
import { textDifference } from './lib/text-diff.mjs'
import { bundlePreview } from './lib/bundles.mjs'
import { MAX_REWRITE } from './lib/rewrite-contract.mjs'
import { emptyLibrary, validateLibrary, mutateLibrary, exportLibrary } from './lib/library.mjs'

// Prompt Coach — prompt method library, deterministic draft analysis, rewrite
// fidelity checks and a revision-guarded personal snippet library.
//
// Upstream this product is a browser panel plus a host fetch service. The
// host-independent half is what is ported here: the 90-card method catalog and
// its search, the intent/coverage projection, the local preflight decision, the
// source-preserving contract checks used before a rewritten prompt is adopted,
// the bundle preview, and the personal library with optimistic revision locking.
// Model calls and the browser panel are not reimplemented; the bundled skill
// tells the calling agent how to use the same method cards and validate its own
// rewrite through prompt_coach_rewrite_check.

const Kind = Symbol.for('TypeBox.Kind')
const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const int = (options = {}) => ({ [Kind]: 'Integer', type: 'integer', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const arr = (items, options = {}) => ({ [Kind]: 'Array', type: 'array', items, ...options })
const obj = (properties, required = [], options = {}) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
  ...options,
})

const METHOD_ID = str({ pattern: '^[-a-z0-9]+$', maxLength: 80 })
const CHOICE = obj(
  {
    id: METHOD_ID,
    variant: str({ maxLength: 60 }),
    text: str({ maxLength: 1000 }),
    label: str({ maxLength: 120 }),
  },
  ['id', 'variant', 'text'],
)

const ok = (text) => ({ content: [{ type: 'text', text }] })
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true })
const asJson = (value) => JSON.stringify(value, null, 2)

const readJson = (name) => JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'))
const methodsDoc = readJson('methods.json')
const methods = methodsDoc.methods
const bundles = readJson('bundles.json').bundles
const sources = readJson('sources.json').sources

if (!Array.isArray(methods) || methods.length === 0) throw new Error('methods.json contains no method cards')

function methodView(method, skills = []) {
  return {
    id: method.id,
    label: method.label,
    technicalName: method.technical_name || method.label,
    category: method.category,
    domains: method.domains || [],
    domain: method.domain || '',
    explanation: method.plain_explanation || '',
    snippet: method.snippet,
    genericSnippet: method.generic_snippet || method.snippet,
    whenToSuggest: method.when_to_suggest,
    whenNotToSuggest: method.when_not_to_suggest,
    placementHint: method.placement_hint || '',
    effects: method.effects || [],
    relatedSkill: method.related_installed_skill || null,
    relatedSkillAvailable: method.related_installed_skill ? skills.includes(method.related_installed_skill) : null,
    variants: (method.variants || []).map((v) => ({ id: v.id, label: v.label, snippet: v.snippet })),
  }
}

function requestOf(args) {
  return {
    draft: args.draft,
    explicitRequirements: args.context ?? '',
    selectedMethods: (args.selectedMethods ?? []).map((x) => ({ ...x })),
    selectedEvidence: [],
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isInteger(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export const name = 'prompt-coach'
export const inject = ['tools', 'skills']

export function apply(ctx) {
  const skillBody = readFileSync(new URL('./skills/prompt-coach-workflow/SKILL.md', import.meta.url), 'utf8')
  ctx.skills.register({
    name: 'prompt-coach-workflow',
    description:
      'Use the Prompt Coach method catalog to analyze a draft, rewrite it conservatively, and verify the candidate against the original requirements before adoption.',
    body: skillBody,
  })

  ctx.tools.register({
    name: 'prompt_coach_status',
    description:
      'Describe the bundled prompt-method catalog: card count, categories, bundles, draft/rewrite limits, guidance hash and personal-library limits.',
    parameters: obj({}),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute() {
      return ok(
        asJson({
          name: 'Prompt Coach',
          version: '0.4.29',
          methodCount: methods.length,
          categories: CATEGORIES,
          bundles: bundles.map((b) => ({ id: b.id, label: b.label, explanation: b.explanation, methodIds: b.methodIds })),
          limits: { maxDraft: MAX_DRAFT, maxRewrite: MAX_REWRITE, maxSelectedMethods: 8, maxRequirements: 2000 },
          guidance: { hash: RULES_HASH, sourceCount: guidanceSources.length },
          personalLibrary: { maxItems: 200, maxBytes: 1048576, schemaVersion: 2 },
          notes: [
            'Method cards, search, intent projection, preflight, bundle preview and rewrite checks are local and deterministic.',
            'No model call is made by this plugin; the calling agent performs the rewrite and passes it to prompt_coach_rewrite_check.',
          ],
        }),
      )
    },
  })

  ctx.tools.register({
    name: 'prompt_coach_methods',
    description:
      'Search or list bundled prompt-engineering method cards. Match is literal across label, technical name, explanation, snippet, when-to-use text and search terms; title matches rank first. Returns full card fields for the selected cards.',
    parameters: obj({
      query: str({ maxLength: 200, description: 'Literal words to match; empty lists by category.' }),
      category: str({ maxLength: 20, description: `One of ${CATEGORIES.join('/')} or 全部.` }),
      id: str({ maxLength: 80, description: 'Return one exact method id instead of a search.' }),
      limit: int({ minimum: 1, maximum: 50, description: 'Maximum cards to return; defaults to 8.' }),
    }),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args) {
      const limit = clampInt(args.limit, 1, 50, 8)
      if (args.id) {
        const found = methods.find((m) => m.id === args.id)
        if (!found) return fail(`没有找到方法卡：${args.id}`)
        return ok(asJson({ count: 1, cards: [methodView(found)] }))
      }
      const category = args.category && args.category !== '全部' ? args.category : '全部'
      if (category !== '全部' && !CATEGORIES.includes(category)) {
        return fail(`未知分类：${category}；可用分类：${['全部', ...CATEGORIES].join('、')}`)
      }
      const matches = searchCatalog(methods, args.query ?? '', category, null, sources, '全部')
      const cards = matches.slice(0, limit).map((m) => methodView(m))
      return ok(asJson({ total: matches.length, returned: cards.length, query: args.query ?? '', category, cards }))
    },
  })

  ctx.tools.register({
    name: 'prompt_coach_analyze',
    description:
      'Analyze a prompt draft deterministically against the method catalog: intent constraints, coverage of already-expressed methods, local preflight decision, optional method suggestions, protected fragments and applicable guidance. Makes no model call.',
    parameters: obj(
      {
        draft: str({ maxLength: MAX_DRAFT, description: 'The prompt draft to analyze.' }),
        context: str({ maxLength: 2000, description: 'Optional explicit requirements supplied by the user.' }),
        selectedMethods: arr(CHOICE, { maxItems: 8, description: 'Methods the user explicitly selected.' }),
      },
      ['draft'],
    ),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args) {
      const request = requestOf(args)
      const intent = intentOf(request, methods)
      const preflight = preflightDecision(request, methods)
      const suggestions = localSuggestions(request, methods)
      const guidance = guidanceFor(request)
      const protectedList = protectedFragments(request)
      const coverage = methods
        .map((m) => ({ method: m, status: methodStatus(m, request, methods, intent) }))
        .filter((row) => row.status.coverage.state !== 'unknown')
        .map((row) => ({
          methodId: row.method.id,
          label: row.method.technical_name || row.method.label,
          state: row.status.coverage.state,
          evidence: row.status.coverage.evidence,
          missing: row.status.coverage.missing,
          restricted: row.status.restricted,
          reason: row.status.reason,
        }))
      return ok(
        asJson({
          constraints: {
            noQuestions: intent.noQuestions,
            readOnly: intent.readOnly,
            noWrite: intent.noWrite,
            noExecute: intent.noExecute,
            noRewrite: intent.noRewrite,
            noMvp: intent.noMvp,
            fixedScope: intent.fixedScope,
          },
          signals: intent.signals,
          preflight,
          suggestions: suggestions.map((s) => ({ ...s, decisionRequired: DECISIONS.has(s.methodId) || s.decisionRequired })),
          coverage,
          guidance,
          protectedFragments: protectedList,
          note: '局部预检与覆盖判断是有限字面检查，不代表语义正确或原稿已最优。',
        }),
      )
    },
  })

  ctx.tools.register({
    name: 'prompt_coach_rewrite_check',
    description:
      'Check a rewritten prompt against the original draft and explicit requirements before adoption: missing protected phrases, changed strength/conditions, new permissions, new limits or formats, reversed sequences, quote attribution and a bounded line diff. Reports issues; never rewrites or adopts text itself.',
    parameters: obj(
      {
        draft: str({ maxLength: MAX_DRAFT, description: 'The original prompt draft.' }),
        candidate: str({ maxLength: MAX_REWRITE, description: 'The rewritten prompt to check.' }),
        context: str({ maxLength: 2000, description: 'Optional explicit requirements from the user.' }),
        selectedMethods: arr(CHOICE, { maxItems: 8, description: 'Methods the user explicitly selected.' }),
      },
      ['draft', 'candidate'],
    ),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args) {
      const request = requestOf(args)
      const issues = rewriteIssues(request, args.candidate)
      const conflicts = contractConflicts(request, args.candidate)
      const missing = missingRequirements(request, args.candidate)
      const protectedList = protectedFragments(request)
      const diff = textDifference(args.draft, args.candidate)
      const pass = issues.length === 0
      return ok(
        asJson({
          pass,
          issues,
          missing,
          conflicts: {
            missing: conflicts.missing,
            addedActions: conflicts.added,
            permissionChanges: conflicts.permissions,
            constraintChanges: conflicts.constraints,
          },
          protectedFragments: protectedList,
          unchanged: args.candidate === args.draft,
          diff,
          note: pass
            ? '有限字面检查未发现受保护要求被删改、强度变化或新增权限；仍需人工核对语义与任务效果。'
            : '候选未通过有限字面检查；请按 issues 修正，不要直接采用。',
        }),
      )
    },
  })

  ctx.tools.register({
    name: 'prompt_coach_bundle_preview',
    description:
      'Preview a curated method bundle (build, debug, research, decision, ui, data, handoff, writing): keep only selected ids from the bundle, reject conflicts or already-covered methods, and return the exact snippet text for the remaining methods.',
    parameters: obj(
      {
        bundleId: str({ maxLength: 40, description: 'Bundle id from prompt_coach_status.' }),
        selectedIds: arr(METHOD_ID, { maxItems: 8, description: 'Method ids to keep from the bundle.' }),
        draft: str({ maxLength: MAX_DRAFT, description: 'The prompt draft the bundle will extend.' }),
        context: str({ maxLength: 2000, description: 'Optional explicit requirements.' }),
      },
      ['bundleId', 'selectedIds', 'draft'],
    ),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args) {
      const bundle = bundles.find((b) => b.id === args.bundleId)
      if (!bundle) return fail(`未知方法组合：${args.bundleId}；可用：${bundles.map((b) => b.id).join('、')}`)
      const request = requestOf(args)
      const preview = bundlePreview(bundle, args.selectedIds, methods, request, [])
      return ok(asJson({ bundleId: bundle.id, label: bundle.label, ...preview }))
    },
  })

  ctx.tools.register({
    name: 'prompt_coach_library',
    description:
      'Read or update the personal snippet library stored in a workspace JSON file (default .prompt-coach/library.json). Writes are optimistic: the current revision must be supplied, and a stale revision is rejected without touching the file. Supports read, export, save, remove, restore, favorite and import.',
    parameters: obj(
      {
        action: str({ enum: ['read', 'export', 'save', 'remove', 'restore', 'favorite', 'import'] }),
        path: str({ maxLength: 300, description: 'Workspace-relative library path; default .prompt-coach/library.json.' }),
        revision: int({ minimum: 0, description: 'Required for every write: the revision returned by read.' }),
        id: str({ maxLength: 120, description: 'Entry id for save (update), remove, restore or favorite.' }),
        label: str({ maxLength: 40, description: 'Short label when saving a snippet.' }),
        snippet: str({ maxLength: 800, description: 'Snippet text when saving.' }),
        enabled: bool({ description: 'Favorite on/off.' }),
        raw: str({ maxLength: 1048576, description: 'Imported library JSON text (schemaVersion 2, legacy version 1 or exported format).' }),
        conflicts: str({ enum: ['keep-both', 'replace'], description: 'Import conflict policy; defaults to keep-both.' }),
      },
      ['action'],
    ),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    async execute(args, exec) {
      try {
        const root = workspaceRoot(ctx, exec)
        const rel = args.path || '.prompt-coach/library.json'
        if (isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return fail('个人库路径必须是工作区内的相对路径，且不能包含 ..。')
        const file = resolve(root, rel)
        if (file !== root && !file.startsWith(root + sep)) return fail('个人库路径超出工作区。')
        const current = loadLibrary(file)
        if (args.action === 'read') {
          return ok(asJson({ ok: true, path: file, revision: current.revision, items: current.items, favorites: current.favorites }))
        }
        if (args.action === 'export') {
          return ok(exportLibrary(current))
        }
        if (!Number.isInteger(args.revision)) return fail(`写入前请先读取个人库并提供 revision（当前 revision=${current.revision}）。`)
        if (args.revision !== current.revision) {
          return fail(`个人库已被其他操作更新（期望 revision=${args.revision}，当前=${current.revision}）；未写入，请重新读取后再试。`)
        }
        let op
        if (args.action === 'save') op = { kind: 'save', id: args.id, label: args.label, snippet: args.snippet }
        else if (args.action === 'remove' || args.action === 'restore') op = { kind: args.action === 'remove' ? 'remove' : 'restore-item', id: args.id }
        else if (args.action === 'favorite') op = { kind: 'favorite', id: args.id, enabled: args.enabled === true }
        else op = { kind: 'import', raw: args.raw, conflicts: args.conflicts || 'keep-both' }
        const next = mutateLibrary(current, op)
        mkdirSync(dirname(file), { recursive: true })
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
        writeFileSync(tmp, JSON.stringify(next), 'utf8')
        renameSync(tmp, file)
        return ok(asJson({ ok: true, path: file, revision: next.revision, itemCount: next.items.length, favoriteCount: next.favorites.length }))
      } catch (error) {
        return fail(`个人库操作未完成：${error?.message || error}。原文件未改动。`)
      }
    },
  })
}

export const main = { name, inject, apply }

/** Workspace root: session cwd first, then exec cwd, sandbox root, process cwd. */
function workspaceRoot(ctx, exec) {
  const candidates = [
    exec?.agent?.session?.header?.cwd,
    exec?.cwd,
    ctx?.get?.('sandboxPolicy')?.workspaceRoot,
    process.cwd(),
  ]
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return resolve(c)
  return process.cwd()
}

function loadLibrary(file) {
  if (!existsSync(file)) return emptyLibrary()
  const raw = readFileSync(file, 'utf8')
  try {
    return validateLibrary(JSON.parse(raw))
  } catch (error) {
    throw new Error(`现有个人库文件无法校验（${error?.message || error}），未覆盖`)
  }
}
